const { getAgent } = require('../setup/setup');
const {
  User,
  Vehicle,
  Trip,
  TripSeat,
  Booking,
  Message,
  SubscriptionPlan,
  DriverSubscription,
  SupportTicket,
  SupportTicketMessage,
} = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { SUBSCRIPTION_STATUS } = require('../../config/constants');

const DRIVER_PHONE = '+962795568001';
const PASSENGER_PHONE = '+962795568002';
const PASSENGER2_PHONE = '+962795568003';
const DRIVER_ID = 'b3000000-0000-4000-8000-000000000001';
const PASSENGER_ID = 'b3000000-0000-4000-8000-000000000002';
const PASSENGER2_ID = 'b3000000-0000-4000-8000-000000000003';
const VEHICLE_ID = 'b3000000-0000-4000-8000-000000000010';

let driverToken;
let passengerToken;
let passenger2Token;
let tripId;
let bookingId;

function getFutureDate(daysAhead = 1) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().split('T')[0];
}

beforeEach(async () => {
  await SupportTicketMessage.destroy({ where: {}, force: true });
  await SupportTicket.destroy({ where: {}, force: true });
  await Message.destroy({ where: {}, force: true });
  await Booking.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await Vehicle.destroy({ where: {}, force: true });
  await User.destroy({ where: { phone: [DRIVER_PHONE, PASSENGER_PHONE, PASSENGER2_PHONE] }, force: true });

  await User.create({
    id: DRIVER_ID,
    fullName: 'List Driver',
    phone: DRIVER_PHONE,
    countryCode: 'JO',
    role: 'driver',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await User.create({
    id: PASSENGER_ID,
    fullName: 'List Passenger',
    phone: PASSENGER_PHONE,
    countryCode: 'JO',
    role: 'passenger',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await User.create({
    id: PASSENGER2_ID,
    fullName: 'List Passenger 2',
    phone: PASSENGER2_PHONE,
    countryCode: 'JO',
    role: 'passenger',
    passwordHash: 'hashed',
    isVerified: true,
  });

  await Vehicle.create({
    id: VEHICLE_ID,
    driverId: DRIVER_ID,
    manufacturer: 'Toyota',
    model: 'Corolla',
    vehicleType: 'sedan',
    modelYear: 2022,
    plateNumber: 'CNV-201',
    color: 'White',
    seats: 4,
    isVerified: true,
  });

  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
  passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });
  passenger2Token = generateAccessToken({ id: PASSENGER2_ID, role: 'passenger' });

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

  const tripRes = await getAgent()
    .post('/api/trips')
    .set('Authorization', `Bearer ${driverToken}`)
    .send({
      origin_city: 'Amman',
      destination_city: 'Irbid',
      departure_time: `${getFutureDate(1)}T15:00:00+03:00`,
      type_of_trip: 'once',
      fare_per_seat: '20.00',
      seats: [
        { seat_number: 1, type: 'driver' },
        { seat_number: 2, type: 'available' },
        { seat_number: 3, type: 'available' },
        { seat_number: 4, type: 'unavailable' },
      ],
    });
  expect(tripRes.status).toBe(201);
  tripId = tripRes.body.trip_id;

  await getAgent()
    .post(`/api/trips/${tripId}/seats/lock`)
    .set('Authorization', `Bearer ${passengerToken}`)
    .send({ seat_number: 2 });

  const bookingRes = await getAgent()
    .post('/api/bookings')
    .set('Authorization', `Bearer ${passengerToken}`)
    .send({
      trip_id: tripId,
      seat_numbers: [2],
      agreed_fare: '20.00',
    });
  expect(bookingRes.status).toBe(201);
  bookingId = bookingRes.body.booking.id;
});

describe('GET /api/chat/conversations (chat list page)', () => {
  it('returns booking conversations for both parties with who/what-trip details', async () => {
    await Message.create({
      senderId: PASSENGER_ID,
      bookingId,
      message: 'hello driver',
      messageType: 'text',
    });

    for (const [token, viewerId, otherId, otherName] of [
      [passengerToken, PASSENGER_ID, DRIVER_ID, 'List Driver'],
      [driverToken, DRIVER_ID, PASSENGER_ID, 'List Passenger'],
    ]) {
      const res = await getAgent()
        .get('/api/chat/conversations')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);

      const bookingChats = res.body.data.filter((c) => c.conversation_type === 'booking');
      expect(bookingChats).toHaveLength(1);

      const chat = bookingChats[0];
      expect(chat.is_support).toBe(false);
      expect(chat.booking_id).toBe(bookingId);
      expect(chat.trip_id).toBe(tripId);
      expect(chat.chat_open).toBe(true);
      expect(chat.unread_count).toBe(viewerId === DRIVER_ID ? 1 : 0);
      expect(chat.other_participant).toMatchObject({ id: otherId, full_name: otherName });
      expect(chat.trip).toMatchObject({
        trip_id: tripId,
        origin_city: 'Amman',
        destination_city: 'Irbid',
      });
      expect(chat.last_message).toMatchObject({ message: 'hello driver', is_mine: viewerId === PASSENGER_ID });
    }
  });

  it('orders conversations by newest activity first (booking before older support chat)', async () => {
    // Older support chat created first...
    const ticketRes = await getAgent()
      .post('/api/support-tickets')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({
        category: 'general',
        subject: 'Older ticket',
        description: 'older',
      });
    expect(ticketRes.status).toBe(201);
    const ticketId = ticketRes.body.support_ticket.id || ticketRes.body.id || ticketRes.body.ticket?.id;

    await Message.create({
      senderId: PASSENGER_ID,
      supportTicketId: ticketId,
      message: 'old support message',
      messageType: 'text',
    });
    // ...then a newer booking message.
    await Message.create({
      senderId: PASSENGER_ID,
      bookingId,
      message: 'newer booking message',
      messageType: 'text',
    });

    const res = await getAgent()
      .get('/api/chat/conversations')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);

    const [first, second] = res.body.data;
    expect(first.conversation_type).toBe('booking');
    expect(first.last_message.message).toBe('newer booking message');
    expect(second.conversation_type).toBe('support');
    expect(second.is_support).toBe(true);
    expect(second.last_message.message).toBe('old support message');
  });

  it('flags support conversations and keeps booking-only filtering available', async () => {
    await getAgent()
      .post('/api/support-tickets')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({
        category: 'general',
        subject: 'Need help',
        description: 'help please',
      });

    const supportOnly = await getAgent()
      .get('/api/chat/conversations?type=support')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(supportOnly.status).toBe(200);
    expect(supportOnly.body.data).toHaveLength(1);
    expect(supportOnly.body.data[0].is_support).toBe(true);
    expect(supportOnly.body.data[0].conversation_type).toBe('support');
    expect(supportOnly.body.data[0].subject).toBe('Need help');
    expect(supportOnly.body.data[0].chat_open).toBe(true);

    const bookingOnly = await getAgent()
      .get('/api/chat/conversations?type=booking')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(bookingOnly.status).toBe(200);
    expect(bookingOnly.body.data).toHaveLength(1);
    expect(bookingOnly.body.data[0].is_support).toBe(false);
  });

  it('marks the booking chat closed once the trip completes (history stays)', async () => {
    await Message.create({
      senderId: PASSENGER_ID,
      bookingId,
      message: 'before completion',
      messageType: 'text',
    });

    const trip = await Trip.findByPk(tripId);
    await trip.update({ status: 'completed' });

    const res = await getAgent()
      .get('/api/chat/conversations')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(200);
    const chat = res.body.data.find((c) => c.conversation_type === 'booking');
    expect(chat.chat_open).toBe(false);
    expect(chat.last_message.message).toBe('before completion');
  });

  it('rejects an invalid type filter', async () => {
    const res = await getAgent()
      .get('/api/chat/conversations?type=whatever')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(res.status).toBe(422);
  });

  it('requires authentication', async () => {
    const res = await getAgent().get('/api/chat/conversations');
    expect(res.status).toBe(401);
  });
});
