const { getAgent } = require('../setup/setup');
const {
  User,
  Vehicle,
  Trip,
  TripSeat,
  Booking,
  RideRequest,
  RequestOffer,
  SubscriptionPlan,
  DriverSubscription,
} = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { SUBSCRIPTION_STATUS, TRIP_STATUS } = require('../../config/constants');

// Commission on a completed trip = total paid fare × plan percentage cut.
// `agreed_fare` is the PER-SEAT fare (validated against trip.farePerSeat at
// booking time), so a passenger who took N seats contributes
// agreed_fare × N to the commission base — the deduction must count every
// seat, not just one.
const DRIVER_ID = 'af000000-0000-4000-8000-000000000001';
const PASSENGER_A = 'af000000-0000-4000-8000-000000000002';
const PASSENGER_B = 'af000000-0000-4000-8000-000000000003';
const VEHICLE_ID = 'af000000-0000-4000-8000-000000000010';
const FARE_PER_SEAT = 10;
const CUT = 8; // percent

let driverToken;
let tokenA;
let tokenB;

beforeEach(async () => {
  await RequestOffer.destroy({ where: {}, force: true });
  await RideRequest.destroy({ where: {}, force: true });
  await Booking.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await SubscriptionPlan.destroy({ where: {}, force: true });
  await Vehicle.destroy({ where: { id: VEHICLE_ID }, force: true });
  await User.destroy({ where: { id: [DRIVER_ID, PASSENGER_A, PASSENGER_B] }, force: true });

  await User.bulkCreate([
    {
      id: DRIVER_ID, fullName: 'Commission Driver', phone: '+962706000101',
      role: 'driver', passwordHash: 'x', isVerified: true, verificationStatus: 'approved',
      totalBalance: 0, isInDebt: false,
    },
    {
      id: PASSENGER_A, fullName: 'Multi Seat Rider', phone: '+962706000102',
      role: 'passenger', passwordHash: 'x', isVerified: true,
    },
    {
      id: PASSENGER_B, fullName: 'Single Seat Rider', phone: '+962706000103',
      role: 'passenger', passwordHash: 'x', isVerified: true,
    },
  ]);
  await Vehicle.create({
    id: VEHICLE_ID, driverId: DRIVER_ID, manufacturer: 'Toyota', model: 'Corolla',
    vehicleType: 'sedan', modelYear: 2023, plateNumber: `MSC-${Date.now() % 100000}`,
    color: 'White', seats: 4, isVerified: true,
  });

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  tokenA = generateAccessToken({ id: PASSENGER_A, role: 'passenger' });
  tokenB = generateAccessToken({ id: PASSENGER_B, role: 'passenger' });
});

async function seedPlan({ name, cut, cost, balance, isFree = false }) {
  const plan = await SubscriptionPlan.create({
    name, periodDays: 30, percentageCut: cut, cost, features: [],
    isFree, isActive: true,
  });
  await DriverSubscription.create({
    driverId: DRIVER_ID,
    planId: plan.id,
    planName: plan.name,
    planPeriodDays: plan.periodDays,
    planPercentageCut: plan.percentageCut,
    planCost: plan.cost,
    balance,
    paymentMethod: { name: 'Cash', type: 'cash' },
    status: SUBSCRIPTION_STATUS.ACTIVE,
    approvedAt: new Date(),
    activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 86400000),
  });
  return plan;
}

async function seedBookableTrip() {
  // Departure 30 minutes out: bookable AND startable (start window ±1h).
  const trip = await Trip.create({
    driverId: DRIVER_ID,
    vehicleId: VEHICLE_ID,
    originCity: 'Amman',
    destinationCity: 'Irbid',
    departureTime: new Date(Date.now() + 30 * 60 * 1000),
    totalSeats: 4,
    availableSeats: 3,
    farePerSeat: FARE_PER_SEAT,
    isRecurring: false,
    genderPreference: 'all',
    status: TRIP_STATUS.PUBLISHED,
    isModerated: false,
  });
  // 1 driver seat + 3 bookable seats (2/3/4) so a 2-seat + 1-seat scenario fits.
  await TripSeat.bulkCreate([
    { tripId: trip.id, seatNumber: 1, seatType: 'driver' },
    { tripId: trip.id, seatNumber: 2, seatType: 'available' },
    { tripId: trip.id, seatNumber: 3, seatType: 'available' },
    { tripId: trip.id, seatNumber: 4, seatType: 'available' },
  ]);
  return trip;
}

async function book(token, trip, seatNumbers) {
  for (const seat of seatNumbers) {
    const lock = await getAgent()
      .post(`/api/trips/${trip.id}/seats/lock`)
      .set('Authorization', `Bearer ${token}`)
      .send({ seat_number: seat });
    expect(lock.status).toBe(200);
  }
  const res = await getAgent()
    .post('/api/bookings')
    .set('Authorization', `Bearer ${token}`)
    .send({
      trip_id: trip.id,
      seat_numbers: seatNumbers,
      agreed_fare: FARE_PER_SEAT.toFixed(2),
    });
  expect(res.status).toBe(201);
  return res.body.booking;
}

async function startAndComplete(trip) {
  const start = await getAgent()
    .post(`/api/trips/${trip.id}/start`)
    .set('Authorization', `Bearer ${driverToken}`)
    .send({});
  expect(start.status).toBe(200);

  const res = await getAgent()
    .post(`/api/trips/${trip.id}/complete`)
    .set('Authorization', `Bearer ${driverToken}`)
    .send({});
  expect(res.status).toBe(200);
  return res.body;
}

describe('Commission over a completed trip counts every booked seat', () => {
  it('charges (2×fare + 1×fare) × cut when one passenger took two seats', async () => {
    await seedPlan({ name: 'Basic', cut: CUT, cost: 100, balance: 100 });
    await User.update({ totalBalance: 100, isInDebt: false }, { where: { id: DRIVER_ID } });

    const trip = await seedBookableTrip();
    // Passenger A takes TWO seats (pays 20), passenger B takes one (pays 10).
    await book(tokenA, trip, [2, 3]);
    await book(tokenB, trip, [4]);

    const result = await startAndComplete(trip);

    // Total paid fare = 2×10 + 1×10 = 30 → commission = 30 × 8% = 2.4
    // (the old per-row sum would have charged 20 × 8% = 1.6).
    expect(result.commission).toBe(2.4);
    expect(result.balance_after).toBe(97.6);
    expect(result.is_in_debt).toBe(false);

    const sub = await DriverSubscription.findOne({ where: { driverId: DRIVER_ID } });
    expect(Number(sub.balance)).toBe(97.6);
    const driver = await User.findByPk(DRIVER_ID);
    expect(Number(driver.totalBalance)).toBe(97.6);
  });

  it('FIFO deduction across stacked plans reflects the multi-seat fare', async () => {
    // Queue order: the free plan (cut 15, 5 JOD left) is deducted first, then
    // the paid plan (cut 8, 100 JOD).
    await seedPlan({ name: 'Free', cut: 15, cost: 0, balance: 5, isFree: true });
    await seedPlan({ name: 'Basic', cut: CUT, cost: 100, balance: 100 });
    await User.update({ totalBalance: 105, isInDebt: false }, { where: { id: DRIVER_ID } });

    const trip = await seedBookableTrip();
    await book(tokenA, trip, [2, 3]); // pays 20
    await book(tokenB, trip, [4]); // pays 10

    const result = await startAndComplete(trip);

    // The rate follows the CURRENT plan (queue-first = the free plan, 15%):
    // commission = 30 × 15% = 4.5, deducted FIFO from the free plan's 5 JOD
    // first (5 → 0.5), the paid plan keeps its full 100.
    expect(result.commission).toBe(4.5);
    expect(result.plan_name).toBe('Free');
    expect(result.balance_after).toBe(100.5);

    const free = await DriverSubscription.findOne({ where: { planName: 'Free' } });
    const paid = await DriverSubscription.findOne({ where: { planName: 'Basic' } });
    expect(Number(free.balance)).toBe(0.5);
    expect(Number(paid.balance)).toBe(100);
  });

  it('a 2-seat ride-request direct-accept is charged per seat too', async () => {
    await seedPlan({ name: 'Basic', cut: CUT, cost: 100, balance: 100 });
    await User.update({ totalBalance: 100, isInDebt: false }, { where: { id: DRIVER_ID } });

    const trip = await seedBookableTrip();
    const request = await RideRequest.create({
      passengerId: PASSENGER_A,
      originPlace: 'Abdoun',
      originCity: 'Amman',
      destinationPlace: 'Yarmouk University',
      destinationCity: 'Irbid',
      seatsNeeded: 2,
      currency: 'JOD',
      status: 'open',
      expiresAt: new Date(Date.now() + 86400000),
    });

    const accept = await getAgent()
      .post(`/api/ride-requests/${request.id}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: trip.id, fare_per_seat: FARE_PER_SEAT });
    expect(accept.status).toBe(201);

    const booking = await Booking.findOne({ where: { tripId: trip.id } });
    expect(booking.seatsBooked).toBe(2);
    expect(Number(booking.agreedFare)).toBe(FARE_PER_SEAT); // per-seat snapshot

    const result = await startAndComplete(trip);
    // 2 seats × 10 × 8% = 1.6 (a per-row sum would have charged 0.8).
    expect(result.commission).toBe(1.6);
    expect(result.balance_after).toBe(98.4);
  });
});
