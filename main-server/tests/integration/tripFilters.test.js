const { getAgent } = require('../setup/setup');
const { User, Vehicle, Trip, TripSeat, Booking, SubscriptionPlan, DriverSubscription, RideRequest, RequestOffer } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { SUBSCRIPTION_STATUS, BOOKING_STATUS } = require('../../config/constants');
const { jordanStartOfToday, jordanWeekday } = require('../../utils/time');

const DRIVER_ID = '1c9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4d81';
const PASSENGER_ID = '1c9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4d82';
const VEHICLE_ID = '1c9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4d80';
const DAY_MS = 24 * 60 * 60 * 1000;

let driverToken;
let passengerToken;

function getFutureDate(daysAhead = 1) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().split('T')[0];
}

async function seedActiveSubscription() {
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
    paymentMethod: { name: 'Bank of Jordan', account_number: 'JO94BOJX0000000000', type: 'bank_account' },
    status: SUBSCRIPTION_STATUS.ACTIVE,
    approvedAt: new Date(),
    activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  await User.update({ totalBalance: 100, isInDebt: false }, { where: { id: DRIVER_ID } });
}

async function seedTrip(overrides = {}) {
  const trip = await Trip.create({
    driverId: DRIVER_ID,
    vehicleId: VEHICLE_ID,
    originCity: 'Amman',
    destinationCity: 'Irbid',
    departureTime: new Date(jordanStartOfToday().getTime() + DAY_MS + 15 * 60 * 60 * 1000),
    totalSeats: 4,
    availableSeats: 3,
    farePerSeat: 10,
    isRecurring: false,
    genderPreference: 'all',
    status: 'published',
    isModerated: false,
    ...overrides,
  });
  await TripSeat.bulkCreate([
    { tripId: trip.id, seatNumber: 1, seatType: 'driver' },
    { tripId: trip.id, seatNumber: 2, seatType: 'available' },
    { tripId: trip.id, seatNumber: 3, seatType: 'available' },
    { tripId: trip.id, seatNumber: 4, seatType: 'unavailable' },
  ]);
  return trip;
}

beforeEach(async () => {
  await RequestOffer.destroy({ where: {}, force: true });
  await RideRequest.destroy({ where: {}, force: true });
  await Booking.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await Vehicle.destroy({ where: { id: VEHICLE_ID }, force: true });
  await User.destroy({ where: { id: [DRIVER_ID, PASSENGER_ID] }, force: true });

  await User.create({
    id: DRIVER_ID,
    fullName: 'Filter Driver',
    phone: '+962797777771',
    countryCode: 'JO',
    role: 'driver',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await User.create({
    id: PASSENGER_ID,
    fullName: 'Filter Passenger',
    phone: '+962797777772',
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
    plateNumber: 'FLT-123',
    color: 'White',
    seats: 4,
    isVerified: true,
  });
  await seedActiveSubscription();

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });
});

describe('Trip filters: today + requested (spec fixes)', () => {
  let tripToday; // recurring series running on today's weekday
  let tripTomorrowSeries; // recurring series running on tomorrow's weekday
  let tripTomorrow; // one-off tomorrow (the requested trip)
  let tripManualTomorrow; // one-off tomorrow (manually booked, not requested)

  beforeEach(async () => {
    const todayStart = jordanStartOfToday();
    const todayWeekday = jordanWeekday(todayStart);
    const seriesDeparture = new Date(todayStart.getTime() - 7 * DAY_MS + 9 * 60 * 60 * 1000);

    tripToday = await seedTrip({
      isRecurring: true,
      recurrenceDays: [todayWeekday],
      departureTime: seriesDeparture,
    });
    tripTomorrowSeries = await seedTrip({
      isRecurring: true,
      recurrenceDays: [(todayWeekday + 1) % 7],
      departureTime: new Date(seriesDeparture.getTime() + 60 * 60 * 1000),
    });
    tripTomorrow = await seedTrip({
      departureTime: new Date(todayStart.getTime() + DAY_MS + 15 * 60 * 60 * 1000),
    });
    tripManualTomorrow = await seedTrip({
      departureTime: new Date(todayStart.getTime() + DAY_MS + 18 * 60 * 60 * 1000),
    });

    // Passenger booked the recurring today-series and the manual tomorrow trip.
    await Booking.create({
      tripId: tripToday.id,
      passengerId: PASSENGER_ID,
      seatNumbers: [2],
      seatsBooked: 1,
      agreedFare: 10,
      currency: 'JOD',
      status: BOOKING_STATUS.CONFIRMED,
      referenceCode: 'MSR-FLTODAY1',
    });
    await Booking.create({
      tripId: tripManualTomorrow.id,
      passengerId: PASSENGER_ID,
      seatNumbers: [2],
      seatsBooked: 1,
      agreedFare: 10,
      currency: 'JOD',
      status: BOOKING_STATUS.CONFIRMED,
      referenceCode: 'MSR-FLTOMRW1',
    });
  });

  it('GET /api/ride-requests/:id/accept materializes a requested trip (sanity for the filter fixtures)', async () => {
    const reqRes = await getAgent()
      .post('/api/ride-requests')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ origin_city: 'Amman', destination_city: 'Irbid', seats_needed: 1 });
    expect(reqRes.status).toBe(201);
    const requestId = reqRes.body.ride_request.id;

    const accept = await getAgent()
      .post(`/api/ride-requests/${requestId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: tripTomorrow.id, fare_per_seat: 10 });
    expect(accept.status).toBe(201);
    expect(accept.body.booking.trip_id).toBe(tripTomorrow.id);
  });

  it('driver my-trips?today=true returns only trips running today (recurrence-aware)', async () => {
    const res = await getAgent()
      .get('/api/trips/driver/my-trips?today=true')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.trips.map((t) => t.trip_id);
    expect(ids).toContain(tripToday.id);
    expect(ids).not.toContain(tripTomorrowSeries.id);
    expect(ids).not.toContain(tripTomorrow.id);
    expect(ids).not.toContain(tripManualTomorrow.id);
  });

  it('driver my-trips without the today filter still returns everything', async () => {
    const res = await getAgent()
      .get('/api/trips/driver/my-trips')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.trips.map((t) => t.trip_id);
    expect(ids).toEqual(expect.arrayContaining([tripToday.id, tripTomorrowSeries.id, tripTomorrow.id, tripManualTomorrow.id]));
  });

  it('driver my-trips?requested=true returns only trips from accepted ride requests', async () => {
    const reqRes = await getAgent()
      .post('/api/ride-requests')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ origin_city: 'Amman', destination_city: 'Irbid', seats_needed: 1 });
    const requestId = reqRes.body.ride_request.id;

    const accept = await getAgent()
      .post(`/api/ride-requests/${requestId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: tripTomorrow.id, fare_per_seat: 10 });
    expect(accept.status).toBe(201);

    const res = await getAgent()
      .get('/api/trips/driver/my-trips?requested=true')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.trips.map((t) => t.trip_id);
    expect(ids).toEqual([tripTomorrow.id]);
    expect(res.body.trips[0].is_requested_trip).toBe(true);
    expect(res.body.trips[0].ride_request_ids).toContain(requestId);
  });

  it('driver my-trips validates the boolean filters', async () => {
    const res = await getAgent()
      .get('/api/trips/driver/my-trips?today=maybe')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(422);
  });

  it('passenger bookings?today=true returns only bookings on trips running today', async () => {
    const res = await getAgent()
      .get('/api/bookings?today=true')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    const tripIds = res.body.data.map((b) => b.trip.trip_id);
    expect(tripIds).toContain(tripToday.id);
    expect(tripIds).not.toContain(tripManualTomorrow.id);
  });

  it('passenger bookings?requested=true returns only bookings materialized from their ride requests', async () => {
    const reqRes = await getAgent()
      .post('/api/ride-requests')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ origin_city: 'Amman', destination_city: 'Irbid', seats_needed: 1 });
    const requestId = reqRes.body.ride_request.id;

    const accept = await getAgent()
      .post(`/api/ride-requests/${requestId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: tripTomorrow.id, fare_per_seat: 10 });
    expect(accept.status).toBe(201);
    const requestedBookingId = accept.body.booking.id;

    const res = await getAgent()
      .get('/api/bookings?requested=true')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((b) => b.id);
    expect(ids).toEqual([requestedBookingId]);
  });

  it('passenger bookings?today=true&requested=true intersects both filters', async () => {
    const reqRes = await getAgent()
      .post('/api/ride-requests')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ origin_city: 'Amman', destination_city: 'Irbid', seats_needed: 1 });
    const requestId = reqRes.body.ride_request.id;

    // Materialize a request onto the TODAY recurring trip.
    const accept = await getAgent()
      .post(`/api/ride-requests/${requestId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: tripToday.id, fare_per_seat: 10 });
    expect(accept.status).toBe(201);
    const requestedBookingId = accept.body.booking.id;

    const res = await getAgent()
      .get('/api/bookings?today=true&requested=true')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((b) => b.id);
    expect(ids).toEqual([requestedBookingId]);
  });

  it('search available?today=true returns only trips running today', async () => {
    const res = await getAgent()
      .get('/api/trips/search/available?today=true&origin_city=Amman&destination_city=Irbid')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.trips.map((t) => t.id);
    expect(ids).toContain(tripToday.id);
    expect(ids).not.toContain(tripTomorrowSeries.id);
    expect(ids).not.toContain(tripTomorrow.id);
    expect(ids).not.toContain(tripManualTomorrow.id);
  });

  it('search available?today=true cannot be combined with date', async () => {
    const res = await getAgent()
      .get(`/api/trips/search/available?today=true&date=${getFutureDate(1)}`)
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(422);
  });
});
