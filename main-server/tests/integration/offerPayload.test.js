const { getAgent } = require('../setup/setup');
const { User, Vehicle, Trip, TripSeat, RideRequest, RequestOffer, Booking, SubscriptionPlan, DriverSubscription } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { SUBSCRIPTION_STATUS, RIDE_REQUEST_STATUS, TRIP_STATUS } = require('../../config/constants');

const DRIVER_ID = 'ad000000-0000-4000-8000-000000000001';
const PASSENGER_ID = 'ad000000-0000-4000-8000-000000000002';
const VEHICLE_ID = 'ad000000-0000-4000-8000-000000000010';

let driverToken;
let passengerToken;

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
    fullName: 'Offer Driver',
    phone: '+962704000101',
    role: 'driver',
    passwordHash: 'x',
    isVerified: true,
    avgRating: 4.8,
    avatarUrl: '/uploads/driver.jpg',
  });
  await User.create({
    id: PASSENGER_ID,
    fullName: 'Offer Passenger',
    phone: '+962704000102',
    role: 'passenger',
    passwordHash: 'x',
    isVerified: true,
  });
  await Vehicle.create({
    id: VEHICLE_ID,
    driverId: DRIVER_ID,
    manufacturer: 'Toyota',
    model: 'Corolla',
    vehicleType: 'sedan',
    modelYear: 2023,
    plateNumber: `OFR-${Date.now() % 100000}`,
    color: 'White',
    seats: 4,
    isVerified: true,
  });

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });
});

async function seedTripAndRequest() {
  const trip = await Trip.create({
    driverId: DRIVER_ID,
    vehicleId: VEHICLE_ID,
    originCity: 'Amman',
    destinationCity: 'Irbid',
    departureTime: new Date(Date.now() + 2 * 86400000),
    totalSeats: 4,
    availableSeats: 3,
    farePerSeat: 10,
    isRecurring: false,
    genderPreference: 'all',
    status: TRIP_STATUS.PUBLISHED,
    isModerated: false,
  });
  await TripSeat.bulkCreate([
    { tripId: trip.id, seatNumber: 1, seatType: 'driver' },
    { tripId: trip.id, seatNumber: 2, seatType: 'available' },
    { tripId: trip.id, seatNumber: 3, seatType: 'available' },
    { tripId: trip.id, seatNumber: 4, seatType: 'unavailable' },
  ]);
  const request = await RideRequest.create({
    passengerId: PASSENGER_ID,
    originPlace: 'Abdoun',
    originCity: 'Amman',
    destinationPlace: 'University of Yarmouk',
    destinationCity: 'Irbid',
    seatsNeeded: 1,
    maxBudget: 12,
    currency: 'JOD',
    status: RIDE_REQUEST_STATUS.OPEN,
    expiresAt: new Date(Date.now() + 86400000),
  });
  return { trip, request };
}

describe('Offer payload carries driver + trip + booking + request data', () => {
  it('POST /ride-requests/:id/offers returns the filled offer (driver/trip/request)', async () => {
    const { trip, request } = await seedTripAndRequest();

    const res = await getAgent()
      .post(`/api/ride-requests/${request.id}/offers`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: trip.id, offered_fare: 9.5, message: 'Going that way' });
    expect(res.status).toBe(201);

    const offer = res.body.offer;
    expect(offer.driver).toMatchObject({
      id: DRIVER_ID,
      full_name: 'Offer Driver',
      rating: 4.8,
      avatar_url: expect.stringContaining('driver.jpg'),
    });
    expect(offer.trip).toMatchObject({
      trip_id: trip.id,
      origin_city: 'Amman',
      destination_city: 'Irbid',
      fare_per_seat: 10,
      available_seats: 3,
      status: 'published',
    });
    expect(offer.request).toMatchObject({
      id: request.id,
      origin_city: 'Amman',
      destination_city: 'Irbid',
      seats_needed: 1,
      max_budget: 12,
      status: 'offered',
    });
    expect(offer.booking).toBeNull();
    // Flat fields stay for backward compatibility.
    expect(offer).toMatchObject({ driver_id: DRIVER_ID, trip_id: trip.id, status: 'sent' });
  });

  it('GET /ride-requests/:id/offers lists offers with driver + trip filled', async () => {
    const { trip, request } = await seedTripAndRequest();
    await getAgent()
      .post(`/api/ride-requests/${request.id}/offers`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: trip.id, offered_fare: 9.5 });

    const res = await getAgent()
      .get(`/api/ride-requests/${request.id}/offers`)
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].driver).toMatchObject({ id: DRIVER_ID, full_name: 'Offer Driver' });
    expect(res.body.data[0].trip).toMatchObject({ trip_id: trip.id, destination_city: 'Irbid' });
    expect(res.body.data[0].request).toMatchObject({ id: request.id });
  });

  it('accepted offers expose the materialized booking + trip (GET /driver/offers)', async () => {
    const { trip, request } = await seedTripAndRequest();
    // Driver direct-accepts the request onto their trip -> booking + accepted offer.
    const accept = await getAgent()
      .post(`/api/ride-requests/${request.id}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ trip_id: trip.id, fare_per_seat: 10 });
    expect(accept.status).toBe(201);

    const res = await getAgent()
      .get('/api/driver/offers?status=accepted')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    const row = res.body.data[0];
    expect(row.trip).toMatchObject({ trip_id: trip.id, origin_city: 'Amman' });
    expect(row.request).toMatchObject({ id: request.id, status: 'accepted' });
    expect(row.booking).toMatchObject({
      status: 'confirmed',
      seats_booked: 1,
      trip_id: trip.id,
      passenger_id: PASSENGER_ID,
    });
    expect(row.booking.reference_code).toMatch(/^MSR-/);
  });

  it('GET /subscriptions rows carry balance + percentage_cut + full plan data', async () => {
    const plan = await SubscriptionPlan.create({
      name: 'Pro Monthly',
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
      balance: 77.5,
      paymentMethod: { name: 'Cash', type: 'cash' },
      status: SUBSCRIPTION_STATUS.ACTIVE,
      approvedAt: new Date(),
      activatedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 86400000),
    });

    const res = await getAgent()
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    const row = res.body.subscriptions.find((s) => s.status === 'active');
    expect(row).toBeDefined();
    expect(row.plan).toMatchObject({
      name: 'Pro Monthly',
      period_days: 30,
      percentage_cut: 8,
      cost: 100,
      is_free: false,
    });
    expect(row.balance).toBe(77.5);
  });

  it('GET /subscriptions/current includes percentage_cut, cost and balance', async () => {
    const plan = await SubscriptionPlan.create({
      name: 'Basic',
      periodDays: 30,
      percentageCut: 12,
      cost: 60,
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
      balance: 40,
      paymentMethod: { name: 'Cash', type: 'cash' },
      status: SUBSCRIPTION_STATUS.ACTIVE,
      approvedAt: new Date(),
      activatedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 86400000),
    });
    await User.update({ totalBalance: 40, isInDebt: false }, { where: { id: DRIVER_ID } });

    const res = await getAgent()
      .get('/api/subscriptions/current')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    expect(res.body.subscription.plan).toMatchObject({
      name: 'Basic',
      period_days: 30,
      percentage_cut: 12,
      cost: 60,
    });
    expect(res.body.subscription.balance).toBe(40);
  });
});
