const { getAgent } = require('../setup/setup');
const { User, Vehicle, Trip, TripSeat, TripStop, SubscriptionPlan, DriverSubscription, Booking } = require('../../Models');
const { TRIP_STATUS, SEAT_TYPE, GENDER_PREFERENCE, SUBSCRIPTION_STATUS } = require('../../config/constants');
const { generateAccessToken } = require('../setup/helpers');

const DRIVER_PHONE = '+962791111111';
const PASSENGER_PHONE = '+962792222222';
const DRIVER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PASSENGER_ID = '550e8400-e29b-41d4-a716-446655440002';
const VEHICLE_ID = '550e8400-e29b-41d4-a716-446655440010';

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

beforeEach(async () => {
  await TripStop.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await Vehicle.destroy({ where: { id: VEHICLE_ID }, force: true });
  await User.destroy({ where: { phone: [DRIVER_PHONE, PASSENGER_PHONE] }, force: true });

  await User.create({
    id: DRIVER_ID,
    fullName: 'Test Driver',
    phone: DRIVER_PHONE,
    countryCode: 'JO',
    role: 'driver',
    passwordHash: 'hashed',
    isVerified: true,
  });

  await User.create({
    id: PASSENGER_ID,
    fullName: 'Test Passenger',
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
    plateNumber: 'TEST-123',
    color: 'White',
    seats: 4,
    isVerified: true,
  });

  await seedActiveSubscription();

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });
});

const VALID_TRIP_BODY = {
  origin_city: 'Amman',
  origin_area: 'Abdoun',
  origin_lat: '31.9500',
  origin_lng: '35.9100',
  destination_city: 'Irbid',
  destination_area: 'Downtown',
  destination_lat: '32.5500',
  destination_lng: '35.8500',
  departure_time: `${(() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().split('T')[0]; })()}T14:00:00+03:00`,
  type_of_trip: 'once',
  fare_per_seat: '15.50',
  seats: [
    { seat_number: 1, type: 'driver' },
    { seat_number: 2, type: 'available' },
    { seat_number: 3, type: 'available' },
    { seat_number: 4, type: 'unavailable' },
  ],
  instructions: ['No smoking please', 'Be ready 10 mins early'],
  additional_instructions: 'Bring water',
  waypoints: [
    { stop_name: 'Khalda', stop_lat: '31.9600', stop_lng: '35.9000' },
  ],
};

describe('Trip - Create Trip', () => {
  describe('POST /api/trips', () => {
    it('should create a one-time trip with all fields', async () => {
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(VALID_TRIP_BODY);

      expect(res.status).toBe(201);
      expect(res.body.trip_id).toBeDefined();
      expect(res.body.status).toBe(TRIP_STATUS.PUBLISHED);
      expect(res.body.total_seats).toBe(4);
      expect(res.body.available_seats).toBe(2);
      expect(res.body.estimated_earnings).toBe(31);
      expect(res.body.message).toMatch(/successfully/i);

      const trip = await Trip.findByPk(res.body.trip_id);
      expect(trip.originCity).toBe('Amman');
      expect(trip.destinationCity).toBe('Irbid');
      expect(trip.isRecurring).toBe(false);
      expect(parseFloat(trip.farePerSeat)).toBe(15.5);

      const seats = await TripSeat.findAll({ where: { tripId: res.body.trip_id } });
      expect(seats.length).toBe(4);
      const driverSeat = seats.find(s => s.seatType === SEAT_TYPE.DRIVER);
      expect(driverSeat).toBeDefined();
      const availableSeats = seats.filter(s => s.seatType === SEAT_TYPE.AVAILABLE);
      expect(availableSeats.length).toBe(2);

      const stops = await TripStop.findAll({ where: { tripId: res.body.trip_id } });
      expect(stops.length).toBe(1);
      expect(stops[0].stopName).toBe('Khalda');
    });

    it('should create a recurring trip with days and end date', async () => {
      const body = {
        ...VALID_TRIP_BODY,
        type_of_trip: 'repeated',
        repeated_days: [1, 3, 5],
        repeated_end_date: (() => { const d = new Date(); d.setDate(d.getDate() + 30); return d.toISOString().split('T')[0]; })(),
      };

      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(201);

      const trip = await Trip.findByPk(res.body.trip_id);
      expect(trip.isRecurring).toBe(true);
      expect(trip.recurrenceDays).toEqual([1, 3, 5]);
      expect(trip.recurrenceEndDate).toBeDefined();
    });

    it('should reject without auth token', async () => {
      const res = await getAgent()
        .post('/api/trips')
        .send(VALID_TRIP_BODY);

      expect(res.status).toBe(401);
    });

    it('should reject if user is a passenger', async () => {
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${passengerToken}`)
        .send(VALID_TRIP_BODY);

      expect(res.status).toBe(403);
    });

    it('should reject if driver has no vehicle', async () => {
      const noVehicleDriver = await User.create({
        id: '550e8400-e29b-41d4-a716-446655440099',
        fullName: 'No Vehicle Driver',
        phone: '+962799999999',
        countryCode: 'JO',
        role: 'driver',
        passwordHash: 'hashed',
        isVerified: true,
      });
      const noVehicleToken = generateAccessToken({ id: noVehicleDriver.id, role: 'driver' });
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${noVehicleToken}`)
        .send(VALID_TRIP_BODY);

      expect(res.status).toBe(403);
    });

    it('should reject if origin_city is missing', async () => {
      const { origin_city: _origin_city, ...body } = VALID_TRIP_BODY;
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if destination_city is missing', async () => {
      const { destination_city: _destination_city, ...body } = VALID_TRIP_BODY;
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject naive departure_time without timezone', async () => {
      const body = { ...VALID_TRIP_BODY, departure_time: `${getFutureDate(1)}T14:00` };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if departure_time is missing', async () => {
      const { departure_time: _departure_time, ...body } = VALID_TRIP_BODY;
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if fare_per_seat is missing', async () => {
      const { fare_per_seat: _fare_per_seat, ...body } = VALID_TRIP_BODY;
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if seats config is missing', async () => {
      const { seats: _seats, ...body } = VALID_TRIP_BODY;
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if seat count does not match vehicle', async () => {
      const body = {
        ...VALID_TRIP_BODY,
        seats: [
          { seat_number: 1, type: 'driver' },
          { seat_number: 2, type: 'available' },
        ],
      };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if no driver seat', async () => {
      const body = {
        ...VALID_TRIP_BODY,
        seats: [
          { seat_number: 1, type: 'available' },
          { seat_number: 2, type: 'available' },
          { seat_number: 3, type: 'available' },
          { seat_number: 4, type: 'unavailable' },
        ],
      };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if no available seats', async () => {
      const body = {
        ...VALID_TRIP_BODY,
        seats: [
          { seat_number: 1, type: 'driver' },
          { seat_number: 2, type: 'unavailable' },
          { seat_number: 3, type: 'unavailable' },
          { seat_number: 4, type: 'unavailable' },
        ],
      };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject if driver vehicle is not verified', async () => {
      await Vehicle.update(
        { isVerified: false },
        { where: { id: VEHICLE_ID } }
      );

      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(VALID_TRIP_BODY);

      expect(res.status).toBe(403);
    });

    it('should reject if departure time is in the past', async () => {
      const pastDate = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return d.toISOString().split('T')[0]; })();
      const body = {
        ...VALID_TRIP_BODY,
        departure_time: `${pastDate}T14:00:00+03:00`,
      };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should create a trip whose departure crosses midnight (regression)', async () => {
      // A departure 30 minutes from now can fall on the next local day (e.g.
      // 23:40 + 30min = 00:10). Date and time must come from the same local
      // instant so the validator never pairs today's date with a time that
      // already passed, nor rejects a future departure.
      const dep = new Date(Date.now() + 30 * 60 * 1000);
      const localDate = `${dep.getFullYear()}-${String(dep.getMonth() + 1).padStart(2, '0')}-${String(dep.getDate()).padStart(2, '0')}`;
      const localTime = `${String(dep.getHours()).padStart(2, '0')}:${String(dep.getMinutes()).padStart(2, '0')}`;
      const body = { ...VALID_TRIP_BODY, departure_time: `${localDate}T${localTime}:00+03:00` };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.trip_id).toBeDefined();
    });

    it('should reject recurring trip without repeated_days', async () => {
      const body = {
        ...VALID_TRIP_BODY,
        type_of_trip: 'repeated',
        repeated_end_date: (() => { const d = new Date(); d.setDate(d.getDate() + 30); return d.toISOString().split('T')[0]; })(),
      };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject fare with invalid format', async () => {
      const body = { ...VALID_TRIP_BODY, fare_per_seat: 'abc' };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });

    it('should reject negative fare', async () => {
      const body = { ...VALID_TRIP_BODY, fare_per_seat: '-5.00' };
      const res = await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(body);

      expect(res.status).toBe(422);
    });
  });
});

describe('Trip - Get Trip By ID', () => {
  let tripId;

  beforeEach(async () => {
    const res = await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);

    tripId = res.body.trip_id;
  });

  describe('GET /api/trips/:trip_id', () => {
    it('should return trip with seats and stops', async () => {
      const res = await getAgent()
        .get(`/api/trips/${tripId}`)
        .set('Authorization', `Bearer ${driverToken}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(tripId);
      expect(res.body.originCity).toBe('Amman');
      expect(res.body.destinationCity).toBe('Irbid');
      expect(res.body.seats).toBeDefined();
      expect(res.body.seats.length).toBe(4);
      expect(res.body.stops).toBeDefined();
      expect(res.body.stops.length).toBe(1);
    });

    it('should return 404 for non-existent trip', async () => {
      const fakeId = '550e8400-e29b-41d4-a716-446655440099';
      const res = await getAgent()
        .get(`/api/trips/${fakeId}`)
        .set('Authorization', `Bearer ${driverToken}`);

      expect(res.status).toBe(404);
    });

    it('should reject without auth token', async () => {
      const res = await getAgent().get(`/api/trips/${tripId}`);
      expect(res.status).toBe(401);
    });
  });
});

describe('Trip - Get Driver Trips', () => {
  beforeEach(async () => {
    await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);

    await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ ...VALID_TRIP_BODY, origin_city: 'Zarqa', destination_city: 'Aqaba' });
  });

  describe('GET /api/trips/driver/my-trips', () => {
    it('should return all driver trips', async () => {
      const res = await getAgent()
        .get('/api/trips/driver/my-trips')
        .set('Authorization', `Bearer ${driverToken}`);

      expect(res.status).toBe(200);
      expect(res.body.trips).toBeDefined();
      expect(res.body.trips.length).toBe(2);
    });

    it('should filter by status', async () => {
      const res = await getAgent()
        .get('/api/trips/driver/my-trips')
        .query({ status: TRIP_STATUS.PUBLISHED })
        .set('Authorization', `Bearer ${driverToken}`);

      expect(res.status).toBe(200);
      expect(res.body.trips.length).toBe(2);
      res.body.trips.forEach(t => expect(t.status).toBe(TRIP_STATUS.PUBLISHED));
    });

    it('should reject if not a driver', async () => {
      const res = await getAgent()
        .get('/api/trips/driver/my-trips')
        .set('Authorization', `Bearer ${passengerToken}`);

      expect(res.status).toBe(403);
    });
  });
});

describe('Trip - Search Available Trips', () => {
  beforeEach(async () => {
    await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);
  });

  describe('GET /api/trips/search/available', () => {
    it('should return published trips with available seats', async () => {
      const tomorrow = getFutureDate(1);
      const res = await getAgent()
        .get('/api/trips/search/available')
        .query({
          origin_city: 'Amman',
          destination_city: 'Irbid',
          date: tomorrow,
        })
        .set('Authorization', `Bearer ${passengerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.trips).toBeDefined();
      expect(res.body.trips.length).toBeGreaterThanOrEqual(1);
      expect(res.body.trips[0].seats).toBeDefined();
      expect(res.body.trips[0].seats.every(s => s.seatType === SEAT_TYPE.AVAILABLE)).toBe(true);
    });

    it('should filter by gender preference', async () => {
      await getAgent()
        .post('/api/trips')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({
          ...VALID_TRIP_BODY,
          allowed_type: GENDER_PREFERENCE.WOMEN_ONLY,
        });

      const tomorrow = getFutureDate(1);
      const res = await getAgent()
        .get('/api/trips/search/available')
        .query({
          date: tomorrow,
          gender_preference: GENDER_PREFERENCE.WOMEN_ONLY,
        })
        .set('Authorization', `Bearer ${passengerToken}`);

      expect(res.status).toBe(200);
    });

    it('should reject without auth token', async () => {
      const res = await getAgent()
        .get('/api/trips/search/available')
        .query({ origin_city: 'Amman', destination_city: 'Irbid', date: getFutureDate(1) });

      expect(res.status).toBe(401);
    });
  });
});

describe('Trip - Driver overlap guard (1h window)', () => {
  const OVERLAP_SEATS = [
    { seat_number: 1, type: 'driver' },
    { seat_number: 2, type: 'available' },
    { seat_number: 3, type: 'available' },
    { seat_number: 4, type: 'unavailable' },
  ];

  function overlapBody(date, time, extra = {}) {
    return {
      ...VALID_TRIP_BODY,
      departure_time: `${date}T${time}:00+03:00`,
      seats: OVERLAP_SEATS,
      ...extra,
    };
  }

  async function createTrip(date, time, extra = {}) {
    return getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(overlapBody(date, time, extra));
  }

  it('rejects a second trip inside the first trip window (05:00 blocks until 06:00)', async () => {
    const date = getFutureDate(5);
    const first = await createTrip(date, '05:00');
    expect(first.status).toBe(201);

    const second = await createTrip(date, '05:30');
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('TRIP_TIME_OVERLAP');
  });

  it('allows a trip starting exactly when the previous one ends (06:00)', async () => {
    const date = getFutureDate(5);
    const first = await createTrip(date, '05:00');
    expect(first.status).toBe(201);

    const second = await createTrip(date, '06:00');
    expect(second.status).toBe(201);
  });

  it('allows the same clock time on a different day', async () => {
    const first = await createTrip(getFutureDate(5), '05:00');
    expect(first.status).toBe(201);

    const second = await createTrip(getFutureDate(6), '06:00');
    expect(second.status).toBe(201);
  });

  it('frees the slot after the first trip is cancelled', async () => {
    const date = getFutureDate(5);
    const first = await createTrip(date, '05:00');
    expect(first.status).toBe(201);

    const cancelled = await getAgent()
      .delete(`/api/trips/${first.body.trip_id}`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(cancelled.status).toBe(200);

    const second = await createTrip(date, '06:00');
    expect(second.status).toBe(201);
  });

  it('rejects moving a trip into another trip window via update', async () => {
    const date = getFutureDate(5);
    const first = await createTrip(date, '05:00');
    expect(first.status).toBe(201);
    const second = await createTrip(date, '10:00');
    expect(second.status).toBe(201);
    const secondId = second.body.trip_id;

    const clash = await getAgent()
      .put(`/api/trips/${secondId}`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ departure_time: `${date}T05:30:00+03:00` });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('TRIP_TIME_OVERLAP');

    const moved = await getAgent()
      .put(`/api/trips/${secondId}`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ departure_time: `${date}T06:00:00+03:00` });
    expect(moved.status).toBe(200);
  });

  it('rejects a one-off trip overlapping a weekly series occurrence', async () => {
    const startDate = getFutureDate(5);
    const weekday = new Date(`${startDate}T00:00:00`).getDay();
    const series = await createTrip(startDate, '10:00', {
      type_of_trip: 'repeated',
      repeated_days: [weekday],
      repeated_end_date: getFutureDate(35),
    });
    expect(series.status).toBe(201);

    // Same weekday one week later, inside the series window (10:00-12:00)
    const sameWeekdayLater = getFutureDate(12);
    expect(new Date(`${sameWeekdayLater}T00:00:00`).getDay()).toBe(weekday);
    const clash = await createTrip(sameWeekdayLater, '11:00');
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('TRIP_TIME_OVERLAP');
  });
});

describe('Trip - Seat map enrichment (seat ownership)', () => {
  it('marks taken seats with the holding booking and passenger', async () => {
    const create = await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);
    expect(create.status).toBe(201);
    const tripId = create.body.trip_id;

    const lock = await getAgent()
      .post(`/api/trips/${tripId}/seats/lock`)
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ seat_number: 2 });
    expect(lock.status).toBe(200);

    const booking = await getAgent()
      .post('/api/bookings')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ trip_id: tripId, seat_numbers: [2], agreed_fare: '15.50' });
    expect(booking.status).toBe(201);

    const bookingRow = await Booking.findByPk(booking.body.booking.id);
    const heldSeats = bookingRow.seatNumbers && bookingRow.seatNumbers.length > 0
      ? bookingRow.seatNumbers
      : [bookingRow.seatNumber];

    const res = await getAgent()
      .get(`/api/trips/${tripId}/seats`)
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);

    // Driver identity ships with the map for the dashboard profile hover.
    expect(res.body.driver).toBeTruthy();
    expect(res.body.driver.id).toBe(DRIVER_ID);
    expect(res.body.driver.name).toBe('Test Driver');
    expect(res.body.driver.phone).not.toBe(DRIVER_PHONE);

    // Passenger-seat totals exclude the driver seat: 4 vehicle seats =
    // 1 driver + 3 passenger rows, of which seat 4 is driver-designated
    // unavailable and seat 2 is taken → exactly 1 bookable seat left.
    expect(res.body.total_passenger_seats).toBe(3);
    expect(res.body.available_passenger_seats).toBe(1);
    expect(res.body.available_passenger_seats).toBe(res.body.available_seats);

    for (const seat of res.body.seats) {
      if (heldSeats.includes(seat.seat_number)) {
        expect(seat.booked_by).toBeTruthy();
        expect(seat.booked_by.booking_id).toBe(bookingRow.id);
        expect(seat.booked_by.passenger_name).toBe('Test Passenger');
        expect(seat.booked_by.reference_code).toBe(bookingRow.referenceCode);
        expect(seat.booked_by.status).toBe('confirmed');
      } else {
        expect(seat.booked_by).toBeNull();
      }
    }

    // Exactly one seat should be marked as taken (the booked one).
    const taken = res.body.seats.filter((s) => s.booked_by);
    expect(taken).toHaveLength(heldSeats.length);
  });

  it('reports ghost seats as empty before the reconciliation job runs', async () => {
    const create = await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);
    const tripId = create.body.trip_id;

    const lock = await getAgent()
      .post(`/api/trips/${tripId}/seats/lock`)
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ seat_number: 2 });
    expect(lock.status).toBe(200);
    const booking = await getAgent()
      .post('/api/bookings')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ trip_id: tripId, seat_numbers: [2], agreed_fare: '15.50' });
    expect(booking.status).toBe(201);

    // The booking vanishes out-of-band (seat row stays marked unavailable).
    const row = await Booking.findByPk(booking.body.booking.id);
    await row.update({ status: 'cancelled' });

    const res = await getAgent()
      .get(`/api/trips/${tripId}/seats`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    const seat2 = res.body.seats.find((s) => s.seat_number === 2);
    // Ghost: read-time normalized to available, no holder attached.
    expect(seat2.seat_type).toBe('available');
    expect(seat2.is_available).toBe(true);
    expect(seat2.booked_by).toBeNull();
    expect(res.body.available_passenger_seats).toBe(2);
  });

  it('driver-designated unavailable seats stay anonymous', async () => {
    const create = await getAgent()
      .post('/api/trips')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(VALID_TRIP_BODY);
    const tripId = create.body.trip_id;

    const res = await getAgent()
      .get(`/api/trips/${tripId}/seats`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    const blockedByDesign = res.body.seats.find(
      (s) => s.seat_type === 'unavailable' && !s.was_available
    );
    expect(blockedByDesign).toBeTruthy();
    expect(blockedByDesign.booked_by).toBeNull();
  });
});
