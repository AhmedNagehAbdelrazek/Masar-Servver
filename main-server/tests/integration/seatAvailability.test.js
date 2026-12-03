const { getAgent } = require('../setup/setup');
const { User, Vehicle, Trip, TripSeat, SubscriptionPlan, DriverSubscription, Booking, SubscriptionTransaction } = require('../../Models');
const { TRIP_STATUS, SUBSCRIPTION_STATUS } = require('../../config/constants');
const { generateAccessToken } = require('../setup/helpers');
const { runSeatAvailability } = require('../../jobs/seatAvailabilityJob');

const DRIVER_ID = 'a5000000-0000-4000-8000-000000000001';
const PASSENGER_ID = 'a5000000-0000-4000-8000-000000000002';
const DRIVER_PHONE = '+962795555501';
const PASSENGER_PHONE = '+962795555502';
const VEHICLE_ID = 'a5000000-0000-4000-8000-000000000010';

let driverToken;
let passengerToken;
let tripId;

function getFutureDate(daysAhead = 1) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().split('T')[0];
}

async function clean() {
  await Booking.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await SubscriptionTransaction.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await Vehicle.destroy({ where: { id: VEHICLE_ID }, force: true });
  await User.destroy({ where: { phone: [DRIVER_PHONE, PASSENGER_PHONE] }, force: true });
}

beforeEach(async () => {
  await clean();

  await User.create({
    id: DRIVER_ID,
    fullName: 'Seat Job Driver',
    phone: DRIVER_PHONE,
    countryCode: 'JO',
    role: 'driver',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await User.create({
    id: PASSENGER_ID,
    fullName: 'Seat Job Passenger',
    phone: PASSENGER_PHONE,
    countryCode: 'JO',
    role: 'passenger',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await Vehicle.create({
    id: VEHICLE_ID,
    driverId: DRIVER_ID,
    manufacturer: 'Toyota',
    model: 'Camry',
    vehicleType: 'sedan',
    modelYear: 2023,
    plateNumber: 'SEAT-J1',
    color: 'White',
    seats: 4,
    isVerified: true,
  });
  const plan = await SubscriptionPlan.create({
    name: 'Basic',
    periodDays: 30,
    percentageCut: 8,
    cost: 100,
    features: [],
    isFree: false,
    isActive: true,
  });
  await DriverSubscription.create({
    driverId: DRIVER_ID,
    planId: plan.id,
    planName: plan.name,
    planPeriodDays: plan.periodDays,
    planPercentageCut: plan.percentageCut,
    planCost: plan.cost,
    balance: 100,
    paymentMethod: { name: 'Bank', account_number: 'JO00', type: 'bank_account' },
    status: SUBSCRIPTION_STATUS.ACTIVE,
    approvedAt: new Date(),
    activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 86400000),
  });
  await User.update({ totalBalance: 100, isInDebt: false }, { where: { id: DRIVER_ID } });

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });

  const create = await getAgent()
    .post('/api/trips')
    .set('Authorization', `Bearer ${driverToken}`)
    .send({
      origin_city: 'Amman',
      origin_area: 'Abdoun',
      origin_lat: '31.95',
      origin_lng: '35.91',
      destination_city: 'Irbid',
      destination_area: 'Downtown',
      destination_lat: '32.55',
      destination_lng: '35.85',
      departure_time: `${getFutureDate(1)}T14:00:00+03:00`,
      type_of_trip: 'once',
      fare_per_seat: '10.00',
      seats: [
        { seat_number: 1, type: 'driver' },
        { seat_number: 2, type: 'available' },
        { seat_number: 3, type: 'available' },
        { seat_number: 4, type: 'available' },
      ],
    });
  expect(create.status).toBe(201);
  tripId = create.body.trip_id;
});

describe('Seat availability reconciliation job', () => {
  it('empties a seat left taken by an out-of-band cancelled booking', async () => {
    const lock = await getAgent()
      .post(`/api/trips/${tripId}/seats/lock`)
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ seat_number: 2 });
    expect(lock.status).toBe(200);
    const booking = await getAgent()
      .post('/api/bookings')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ trip_id: tripId, seat_numbers: [2], agreed_fare: '10.00' });
    expect(booking.status).toBe(201);

    // Out-of-band cancellation: the booking row flips directly to cancelled
    // without going through cancelBooking, leaving the seat marked taken.
    const row = await Booking.findByPk(booking.body.booking.id);
    await row.update({ status: 'cancelled', cancelledAt: new Date() });

    const seatBefore = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    expect(seatBefore.seatType).toBe('unavailable');

    const result = await runSeatAvailability();
    expect(result.seats_released).toBeGreaterThanOrEqual(1);
    expect(result.repaired_trips).toContain(tripId);

    const seat = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    expect(seat.seatType).toBe('available');

    const trip = await Trip.findByPk(tripId);
    expect(Number(trip.availableSeats)).toBe(3);
  });

  it('marks a held seat that was never marked unavailable', async () => {
    // A booking row appears without the seat rows being updated (drift).
    await Booking.create({
      tripId,
      passengerId: PASSENGER_ID,
      seatNumber: 3,
      seatNumbers: [3],
      seatsBooked: 1,
      agreedFare: 10,
      referenceCode: 'SEATJOB01',
      status: 'confirmed',
      paymentStatus: 'pending',
    });

    const result = await runSeatAvailability();
    expect(result.seats_marked).toBeGreaterThanOrEqual(1);

    const seat = await TripSeat.findOne({ where: { tripId, seatNumber: 3 } });
    expect(seat.seatType).toBe('unavailable');

    const trip = await Trip.findByPk(tripId);
    expect(Number(trip.availableSeats)).toBe(2);
  });

  it('never releases a seat held by an active booking', async () => {
    const lock = await getAgent()
      .post(`/api/trips/${tripId}/seats/lock`)
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ seat_number: 2 });
    expect(lock.status).toBe(200);
    await getAgent()
      .post('/api/bookings')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ trip_id: tripId, seat_numbers: [2], agreed_fare: '10.00' });

    await runSeatAvailability();

    const seat = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    expect(seat.seatType).toBe('unavailable');
  });

  it('repure counter drift without touching seat rows', async () => {
    const trip = await Trip.findByPk(tripId);
    await trip.update({ availableSeats: 99 });

    const result = await runSeatAvailability();
    expect(result.counters_fixed).toBeGreaterThanOrEqual(1);

    const fresh = await Trip.findByPk(tripId);
    expect(Number(fresh.availableSeats)).toBe(3);
  });

  it('keeps driver-designated seats unavailable after a stale hold', async () => {
    // A driver-designated unavailable seat (was_available = false) with a
    // stale hold keeps its designation instead of resurrecting as bookable.
    await Booking.create({
      tripId,
      passengerId: PASSENGER_ID,
      seatNumber: 2,
      seatNumbers: [2],
      seatsBooked: 1,
      agreedFare: 10,
      referenceCode: 'SEATJOB02',
      status: 'confirmed',
      paymentStatus: 'pending',
    });
    await runSeatAvailability(); // marks seat 2 unavailable
    const seat2 = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    await seat2.update({ wasAvailable: false, seatType: 'unavailable' });
    // The booking "disappears" out-of-band:
    const row = await Booking.findOne({ where: { referenceCode: 'SEATJOB02' } });
    await row.update({ status: 'cancelled' });

    await runSeatAvailability();

    const seat = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    // Stays unavailable (driver designation), not resurrected as available.
    expect(seat.seatType).toBe('unavailable');
  });

  it('releases ghost seats on a cancelled trip too', async () => {
    const lock = await getAgent()
      .post(`/api/trips/${tripId}/seats/lock`)
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ seat_number: 2 });
    expect(lock.status).toBe(200);
    const booking = await getAgent()
      .post('/api/bookings')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ trip_id: tripId, seat_numbers: [2], agreed_fare: '10.00' });
    expect(booking.status).toBe(201);

    // Trip gets cancelled, then the booking disappears out-of-band — the
    // ghost seat must still be released even though the trip is terminal.
    await Trip.findByPk(tripId).then((t) => t.update({ status: 'cancelled' }));
    const row = await Booking.findByPk(booking.body.booking.id);
    await row.update({ status: 'cancelled' });

    const result = await runSeatAvailability();
    expect(result.seats_released).toBeGreaterThanOrEqual(1);

    const seat = await TripSeat.findOne({ where: { tripId, seatNumber: 2 } });
    expect(seat.seatType).toBe('available');
    const trip = await Trip.findByPk(tripId);
    expect(Number(trip.availableSeats)).toBe(3);
  });
});
