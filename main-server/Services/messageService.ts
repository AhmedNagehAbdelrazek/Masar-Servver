// @ts-nocheck
import { Op } from 'sequelize';
import { Message, User, SupportTicket, SupportTicketMessage, Booking, Trip } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import { parsePagination, buildPagination } from '../utils/pagination';
import { sanitizeMessage } from '../utils/sanitize';
import { BOOKING_STATUS, TRIP_STATUS, ROLES, TICKET_STATUS } from '../config/constants';
import realtimeService from './realtimeService';
import realtimeMetrics from './realtimeMetrics';
import notificationService from './notificationService';

/**
 * Booking chat (driver <-> passenger) + support ticket chat persistence and
 * realtime broadcast. Messages are persisted BEFORE broadcast so nothing is
 * lost for offline clients (persistence-before-broadcast, R5).
 *
 * Chat concepts:
 * - Booking chat: room `booking:{bookingId}`. Exists only while the passenger
 *   has a booking on the trip. Live participation requires a CONFIRMED
 *   booking AND a trip that is not completed/cancelled; history stays
 *   readable afterwards (read-only).
 * - Support chat: room `support:{supportTicketId}` between a user and the
 *   support team over the lifetime of the app (passengers and drivers alike).
 */

function serialize(row) {
  return {
    id: row.id,
    sender_id: row.senderId,
    sender_name: row.sender ? row.sender.fullName : null,
    message: row.message,
    message_type: row.messageType,
    booking_id: row.bookingId || null,
    support_ticket_id: row.supportTicketId || null,
    is_read: row.isRead,
    read_at: row.readAt ? row.readAt.toISOString() : null,
    created_at: row.createdat ? row.createdat.toISOString() : null,
  };
}

async function findMessageWithSender(id) {
  return Message.findByPk(id, {
    include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
  });
}

async function notifyChatRecipient(recipientId, senderName, data = {}) {
  if (!recipientId) return;
  const recipient = await User.findByPk(recipientId, {
    attributes: ['id', 'phone', 'fcmToken', 'locale'],
  });
  if (!recipient) return;
  try {
    await notificationService.sendToUser(recipient, 'NEW_MESSAGE', {
      channels: ['in_app', 'push'],
      vars: { sender: senderName || 'Masar' },
      data,
    });
  } catch (err) {
    console.warn('[messageService] chat notification failed:', err.message);
  }
}

/**
 * Loads the booking chat parties and enforces that the chat is open:
 * the booking must be CONFIRMED and its trip must not be completed or
 * cancelled. Returns { booking, trip }; throws ApiErrors otherwise.
 */
async function assertBookingChatOpen(user, bookingId) {
  const { member, booking, trip } = await realtimeService.getBookingChatContext(user, bookingId);
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_BOOKING_CHAT');
  if (booking.status !== BOOKING_STATUS.CONFIRMED) {
    throw ApiErrors.forbidden('BOOKING_CHAT_REQUIRES_A_CONFIRMED_BOOKING');
  }
  if (!trip || [TRIP_STATUS.COMPLETED, TRIP_STATUS.CANCELLED].includes(trip.status)) {
    throw ApiErrors.forbidden('BOOKING_CHAT_IS_CLOSED_BECAUSE_THE_TRIP_IS_COMPLETED_OR');
  }
  return { booking, trip };
}

/**
 * chat:send for a booking room. Sender must be the booking's passenger or
 * the booking trip's driver, with a CONFIRMED booking on an active trip.
 */
async function sendBookingMessage(user, payload) {
  const { bookingId, message } = payload || {};
  if (!bookingId) throw ApiErrors.validation('BOOKING_ID_IS_REQUIRED_FOR_BOOKING_CHAT');
  if (!message || !String(message).trim()) throw ApiErrors.validation('MESSAGE_IS_REQUIRED');

  const { booking, trip } = await assertBookingChatOpen(user, bookingId);

  const clean = sanitizeMessage(message);
  if (!clean) throw ApiErrors.validation('MESSAGE_IS_EMPTY_AFTER_SANITIZATION');

  const created = await Message.create({
    senderId: user.id,
    bookingId,
    message: clean,
    messageType: (payload.messageType === 'system' ? 'system' : 'text'),
  });

  const row = await findMessageWithSender(created.id);
  const out = {
    id: row.id,
    sender_id: row.senderId,
    sender_name: row.sender ? row.sender.fullName : null,
    message: row.message,
    message_type: row.messageType,
    booking_id: row.bookingId,
    support_ticket_id: null,
    created_at: row.createdat ? row.createdat.toISOString() : null,
    timestamp: Date.now(),
  };

  realtimeService.emitToRoom(`booking:${bookingId}`, 'chat:receive', out);
  realtimeMetrics.recordEvent('chat:receive');
  realtimeMetrics.recordDelivery();

  // Chat-list realtime update: both parties' conversation lists re-order
  // (newest on top) and re-badge unread even when not joined to the room.
  try {
    const listUpdate = {
      conversation_type: 'booking',
      booking_id: bookingId,
      trip_id: trip.id,
      message: { ...out },
      last_message_at: out.created_at,
      created_at: out.created_at,
      timestamp: Date.now(),
    };
    realtimeService.emitToUser(booking.passengerId, 'chat:new_message', listUpdate);
    if (trip.driverId) realtimeService.emitToUser(trip.driverId, 'chat:new_message', listUpdate);
  } catch (err) {
    console.warn('[messageService] chat list update failed:', err.message);
  }

  const recipientId = user.id === booking.passengerId ? trip.driverId : booking.passengerId;
  await notifyChatRecipient(recipientId, out.sender_name, {
    conversation_type: 'booking',
    booking_id: bookingId,
    trip_id: trip.id,
    message_id: out.id,
    sender_id: out.sender_id,
    sender_name: out.sender_name,
    created_at: out.created_at,
  });

  return { id: row.id, created_at: out.created_at };
}

/**
 * chat:send for a support ticket room. Sender must be the ticket owner or a
 * support/admin/moderator agent. Available over the whole lifetime of the
 * app for both passengers and drivers.
 */
async function sendSupportMessage(user, payload) {
  const { supportTicketId, message } = payload || {};
  if (!supportTicketId) throw ApiErrors.validation('SUPPORT_TICKET_ID_IS_REQUIRED_FOR_SUPPORT_CHAT');
  if (!message || !String(message).trim()) throw ApiErrors.validation('MESSAGE_IS_REQUIRED');

  const member = await realtimeService.isTicketMember(user, supportTicketId);
  if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_SUPPORT_TICKET');

  const clean = sanitizeMessage(message);
  if (!clean) throw ApiErrors.validation('MESSAGE_IS_EMPTY_AFTER_SANITIZATION');

  const created = await Message.create({
    senderId: user.id,
    supportTicketId,
    message: clean,
    messageType: 'text',
  });

  const row = await findMessageWithSender(created.id);
  const out = {
    id: row.id,
    sender_id: row.senderId,
    sender_name: row.sender ? row.sender.fullName : null,
    message: row.message,
    message_type: row.messageType,
    booking_id: null,
    support_ticket_id: row.supportTicketId,
    created_at: row.createdat ? row.createdat.toISOString() : null,
    timestamp: Date.now(),
  };

  realtimeService.emitToRoom(`support:${supportTicketId}`, 'chat:receive', out);
  realtimeMetrics.recordEvent('chat:receive');
  realtimeMetrics.recordDelivery();
  const ticket = await SupportTicket.findByPk(supportTicketId, {
    attributes: ['id', 'userId', 'assignedTo', 'bookingId', 'tripId'],
  });
  if (ticket) {
    // Chat-list realtime update for owner and assigned agent.
    try {
      const listUpdate = {
        conversation_type: 'support',
        support_ticket_id: supportTicketId,
        booking_id: ticket.bookingId || null,
        message: { ...out },
        last_message_at: out.created_at,
        created_at: out.created_at,
        timestamp: Date.now(),
      };
      realtimeService.emitToUser(ticket.userId, 'chat:new_message', listUpdate);
      if (ticket.assignedTo) realtimeService.emitToUser(ticket.assignedTo, 'chat:new_message', listUpdate);
    } catch (err) {
      console.warn('[messageService] chat list update failed:', err.message);
    }

    const recipientId = user.id === ticket.userId ? ticket.assignedTo : ticket.userId;
    await notifyChatRecipient(recipientId, out.sender_name, {
      conversation_type: 'support',
      support_ticket_id: supportTicketId,
      message_id: out.id,
      sender_id: out.sender_id,
      sender_name: out.sender_name,
      created_at: out.created_at,
    });
  }

  return { id: row.id, created_at: out.created_at };
}

/**
 * chat:read — mark one message or the whole chat read, then broadcast
 * chat:read_ack to the room. Booking-chat reads follow the open-chat rules
 * (CONFIRMED booking + active trip).
 */
async function markRead(user, payload) {
  const { messageId, bookingId, supportTicketId } = payload || {};
  const readAt = new Date();

  if (messageId) {
    const message = await Message.findByPk(messageId);
    if (!message) throw ApiErrors.notFound('MESSAGE_NOT_FOUND');
    if (message.senderId === user.id) {
      throw ApiErrors.forbidden('YOU_CANNOT_MARK_YOUR_OWN_MESSAGE_AS_READ');
    }

    let room;
    if (message.bookingId) {
      await assertBookingChatOpen(user, message.bookingId);
      room = `booking:${message.bookingId}`;
    } else if (message.supportTicketId) {
      const member = await realtimeService.isTicketMember(user, message.supportTicketId);
      if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_CONVERSATION');
      room = `support:${message.supportTicketId}`;
    } else {
      throw ApiErrors.notFound('MESSAGE_NOT_FOUND');
    }

    await message.update({ isRead: true, readAt });
    const readAck = {
      message_id: message.id,
      booking_id: message.bookingId,
      support_ticket_id: message.supportTicketId,
      read_by: user.id,
      read_at: readAt.toISOString(),
      timestamp: Date.now(),
    };
    realtimeService.emitToRoom(room, 'chat:read_ack', readAck);
    // The reader's other devices / chat list re-badge this conversation.
    realtimeService.emitToUser(user.id, 'chat:read_ack', {
      ...readAck,
      conversation_type: message.bookingId ? 'booking' : 'support',
    });
    realtimeMetrics.recordEvent('chat:read_ack');
    return { message_id: message.id };
  }

  if (bookingId) {
    await assertBookingChatOpen(user, bookingId);
    await Message.update(
      { isRead: true, readAt },
      { where: { bookingId, senderId: { [Op.ne]: user.id }, isRead: false } }
    );
    const readAck = {
      message_id: null,
      booking_id: bookingId,
      support_ticket_id: null,
      read_by: user.id,
      read_at: readAt.toISOString(),
      timestamp: Date.now(),
    };
    realtimeService.emitToRoom(`booking:${bookingId}`, 'chat:read_ack', readAck);
    realtimeService.emitToUser(user.id, 'chat:read_ack', { ...readAck, conversation_type: 'booking' });
    realtimeMetrics.recordEvent('chat:read_ack');
    return { booking_id: bookingId };
  }

  if (supportTicketId) {
    const member = await realtimeService.isTicketMember(user, supportTicketId);
    if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_SUPPORT_TICKET');
    await Message.update(
      { isRead: true, readAt },
      { where: { supportTicketId, senderId: { [Op.ne]: user.id }, isRead: false } }
    );
    const readAck = {
      message_id: null,
      booking_id: null,
      support_ticket_id: supportTicketId,
      read_by: user.id,
      read_at: readAt.toISOString(),
      timestamp: Date.now(),
    };
    realtimeService.emitToRoom(`support:${supportTicketId}`, 'chat:read_ack', readAck);
    realtimeService.emitToUser(user.id, 'chat:read_ack', { ...readAck, conversation_type: 'support' });
    realtimeMetrics.recordEvent('chat:read_ack');
    return { support_ticket_id: supportTicketId };
  }

  throw ApiErrors.validation('PROVIDE_MESSAGE_ID_BOOKING_ID_OR_SUPPORT_TICKET_ID');
}

/**
 * Paginated booking chat history (REST + offline retrieval). Cursor via
 * before_id (orders on createdat). Membership-only — history stays readable
 * after the trip completes or is cancelled (read-only archive).
 */
async function listBookingMessages(user, { bookingId, page, limit, beforeId } = {}) {
  if (!bookingId) throw ApiErrors.validation('BOOKING_ID_IS_REQUIRED');
  const { member, booking } = await realtimeService.getBookingChatContext(user, bookingId);
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_BOOKING_CHAT');

  const { page: p, limit: l, offset } = parsePagination({ page, limit });
  const where = { bookingId };
  if (beforeId) {
    const before = await Message.findByPk(beforeId, { attributes: ['id', 'bookingId', 'createdat'] });
    if (!before || before.bookingId !== bookingId) throw ApiErrors.badRequest('INVALID_BEFORE_ID');
    where.createdat = { [Op.lt]: before.createdat };
  }

  const { rows, count } = await Message.findAndCountAll({
    where,
    include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
    order: [['createdat', 'DESC']],
    offset,
    limit: l,
  });

  return { data: rows.map(serialize), pagination: buildPagination(count, p, l) };
}

/**
 * Paginated support ticket chat history.
 */
async function listSupportMessages(user, { supportTicketId, page, limit, beforeId } = {}) {
  if (!supportTicketId) throw ApiErrors.validation('SUPPORT_TICKET_ID_IS_REQUIRED');
  const member = await realtimeService.isTicketMember(user, supportTicketId);
  if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_SUPPORT_TICKET');

  const { page: p, limit: l, offset } = parsePagination({ page, limit });

  // Two transports write ticket messages: the socket chat flow persists in the
  // messages table, REST replies in support_ticket_messages. The history is
  // the union of both, newest first (support threads are short, so an
  // in-memory merge after loading both stores is safe).
  const cursorWhere = {};
  if (beforeId) {
    const [cursorChat, cursorRest] = await Promise.all([
      Message.findByPk(beforeId, { attributes: ['id', 'supportTicketId', 'createdat'] }),
      SupportTicketMessage.findByPk(beforeId, { attributes: ['id', 'ticketId', 'createdat'] }),
    ]);
    const cursor = cursorChat
      ? { at: cursorChat.createdat, ticketId: cursorChat.supportTicketId }
      : cursorRest
        ? { at: cursorRest.createdat, ticketId: cursorRest.ticketId }
        : null;
    if (!cursor || cursor.ticketId !== supportTicketId) {
      throw ApiErrors.badRequest('INVALID_BEFORE_ID');
    }
    cursorWhere.createdat = { [Op.lt]: cursor.at };
  }

  const [chatRows, restRows] = await Promise.all([
    Message.findAll({
      where: { supportTicketId, ...cursorWhere },
      include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
      order: [['createdat', 'DESC']],
    }),
    SupportTicketMessage.findAll({
      where: { ticketId: supportTicketId, ...cursorWhere },
      include: [{ model: User, as: 'sender', attributes: ['id', 'fullName', 'role'] }],
      order: [['createdat', 'DESC']],
    }),
  ]);

  const chatSerialized = chatRows.map((row) => ({ ...serialize(row), source: 'chat' }));
  const restSerialized = restRows.map((row) => ({
    id: row.id,
    sender_id: row.senderId,
    sender_name: row.sender ? row.sender.fullName : null,
    sender_role: row.sender ? row.sender.role : null,
    message: row.message,
    message_type: 'text',
    booking_id: null,
    support_ticket_id: supportTicketId,
    created_at: row.createdat ? row.createdat.toISOString() : null,
    timestamp: row.createdat ? new Date(row.createdat).getTime() : null,
    source: 'reply',
  }));

  const merged = [...chatSerialized, ...restSerialized].sort(
    (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
  );
  const total = merged.length;
  const data = merged.slice(offset, offset + l);

  return { data, pagination: buildPagination(total, p, l) };
}

/**
 * Chat list page (drivers + passengers): every booking chat the user takes
 * part in (as passenger or as the trip's driver) plus every support ticket
 * chat they own (or are assigned to, for staff). Each row carries who, which
 * trip, whether it is a support chat, chat state, unread count and the last
 * message so the client can render the list and keep it ordered
 * newest-first from the `chat:new_message` socket events.
 */
async function listConversations(user, { page, limit, type } = {}) {
  const { page: p, limit: l, offset } = parsePagination({ page, limit });
  const wantBooking = !type || type === 'booking';
  const wantSupport = !type || type === 'support';

  const conversations = [];
  if (wantBooking) conversations.push(...(await bookingConversations(user)));
  if (wantSupport) conversations.push(...(await supportConversations(user)));

  // Newest activity on top; conversations without messages fall back to
  // their creation time.
  conversations.sort(
    (a, b) =>
      new Date(b.last_message_at || b.created_at || 0) -
      new Date(a.last_message_at || a.created_at || 0)
  );

  const total = conversations.length;
  return { data: conversations.slice(offset, offset + l), pagination: buildPagination(total, p, l) };
}

function lastMessageBrief(row, viewerId) {
  if (!row) return null;
  return {
    id: row.id,
    sender_id: row.senderId,
    sender_name: row.sender ? row.sender.fullName : null,
    is_mine: row.senderId === viewerId,
    message: row.message,
    message_type: row.messageType || 'text',
    created_at: row.createdat ? row.createdat.toISOString() : null,
  };
}

/** Booking chats: bookings where the user is the passenger or the trip's driver. */
async function bookingConversations(user) {
  const [ownBookings, driverTripRows] = await Promise.all([
    Booking.findAll({ where: { passengerId: user.id } }),
    Trip.findAll({ where: { driverId: user.id }, attributes: ['id'], raw: true }),
  ]);
  const driverTripIds = driverTripRows.map((t) => t.id);
  const driverBookings = driverTripIds.length > 0
    ? await Booking.findAll({ where: { tripId: { [Op.in]: driverTripIds } } })
    : [];

  const byId = new Map();
  for (const booking of [...ownBookings, ...driverBookings]) byId.set(booking.id, booking);
  const bookings = [...byId.values()];
  if (bookings.length === 0) return [];

  const tripIds = [...new Set(bookings.map((b) => b.tripId).filter(Boolean))];
  const trips = tripIds.length > 0 ? await Trip.findAll({ where: { id: { [Op.in]: tripIds } } }) : [];
  const tripById = new Map(trips.map((t) => [t.id, t]));

  // Other chat party, batched (passengers of my bookings + drivers of my trips).
  const participantIds = [
    ...new Set([
      ...bookings.map((b) => b.passengerId).filter(Boolean),
      ...trips.map((t) => t.driverId).filter(Boolean),
    ]),
  ];
  const participants = participantIds.length > 0
    ? await User.findAll({ where: { id: { [Op.in]: participantIds } }, attributes: ['id', 'fullName', 'avatarUrl', 'role'] })
    : [];
  const userById = new Map(participants.map((u) => [u.id, u]));

  // Last message + unread count per conversation, aggregated in one pass.
  // Loads the user's own booking-chat history — fine at ride-chat volume and
  // avoids per-conversation queries.
  const bookingIds = bookings.map((b) => b.id);
  const messageRows = await Message.findAll({
    where: { bookingId: { [Op.in]: bookingIds } },
    include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
    order: [['createdat', 'DESC']],
  });
  const lastByBooking = new Map();
  const unreadByBooking = new Map();
  for (const row of messageRows) {
    if (!lastByBooking.has(row.bookingId)) lastByBooking.set(row.bookingId, row);
    if (!row.isRead && row.senderId !== user.id) {
      unreadByBooking.set(row.bookingId, (unreadByBooking.get(row.bookingId) || 0) + 1);
    }
  }

  return bookings.map((booking) => {
    const trip = booking.tripId ? tripById.get(booking.tripId) || null : null;
    const otherId = trip && trip.driverId === user.id ? booking.passengerId : (trip ? trip.driverId : null);
    const other = otherId ? userById.get(otherId) || null : null;
    const last = lastByBooking.get(booking.id) || null;
    const chatOpen = booking.status === BOOKING_STATUS.CONFIRMED
      && Boolean(trip)
      && ![TRIP_STATUS.COMPLETED, TRIP_STATUS.CANCELLED].includes(trip.status);
    return {
      conversation_type: 'booking',
      is_support: false,
      chat_id: booking.id,
      booking_id: booking.id,
      trip_id: trip ? trip.id : null,
      chat_open: chatOpen,
      booking_status: booking.status,
      reference_code: booking.referenceCode,
      seats_booked: booking.seatsBooked,
      other_participant: other
        ? {
            id: other.id,
            full_name: other.fullName,
            avatar_url: other.avatarUrl || null,
            role: other.role || null,
          }
        : null,
      trip: trip
        ? {
            trip_id: trip.id,
            origin_city: trip.originCity,
            origin_area: trip.originArea || null,
            destination_city: trip.destinationCity,
            destination_area: trip.destinationArea || null,
            departure_time: trip.departureTime,
            trip_status: trip.status,
          }
        : null,
      unread_count: unreadByBooking.get(booking.id) || 0,
      last_message: lastMessageBrief(last, user.id),
      last_message_at: last && last.createdat ? last.createdat.toISOString() : null,
      created_at: booking.createdat || booking.createdAt,
    };
  });
}

/** Support chats: tickets the user owns (or is assigned to, for staff). */
async function supportConversations(user) {
  const staff = [ROLES.ADMIN, ROLES.SUPPORT, ROLES.MODERATOR].includes(user.role);
  const tickets = await SupportTicket.findAll({
    where: staff ? { assignedTo: user.id } : { userId: user.id },
  });
  if (tickets.length === 0) return [];

  const ticketIds = tickets.map((t) => t.id);
  // Two transports write ticket messages (socket chat + REST replies); the
  // last message is the newest across both stores.
  const [chatRows, replyRows] = await Promise.all([
    Message.findAll({
      where: { supportTicketId: { [Op.in]: ticketIds } },
      include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
      order: [['createdat', 'DESC']],
    }),
    SupportTicketMessage.findAll({
      where: { ticketId: { [Op.in]: ticketIds } },
      include: [{ model: User, as: 'sender', attributes: ['id', 'fullName'] }],
      order: [['createdat', 'DESC']],
    }),
  ]);

  const lastByTicket = new Map();
  const unreadByTicket = new Map();
  for (const row of chatRows) {
    if (!lastByTicket.has(row.supportTicketId)) lastByTicket.set(row.supportTicketId, row);
    if (!row.isRead && row.senderId !== user.id) {
      unreadByTicket.set(row.supportTicketId, (unreadByTicket.get(row.supportTicketId) || 0) + 1);
    }
  }
  for (const row of replyRows) {
    const at = row.createdat ? new Date(row.createdat).getTime() : 0;
    const current = lastByTicket.get(row.ticketId);
    const currentAt = current && current.createdat ? new Date(current.createdat).getTime() : -1;
    if (at > currentAt) lastByTicket.set(row.ticketId, row);
  }

  // Staff see the ticket owner as the other party; owners talk to support.
  const ownerById = new Map();
  if (staff) {
    const ownerIds = [...new Set(tickets.map((t) => t.userId).filter(Boolean))];
    const owners = ownerIds.length > 0
      ? await User.findAll({ where: { id: { [Op.in]: ownerIds } }, attributes: ['id', 'fullName', 'avatarUrl', 'role'] })
      : [];
    for (const owner of owners) ownerById.set(owner.id, owner);
  }

  return tickets.map((ticket) => {
    const last = lastByTicket.get(ticket.id) || null;
    const open = ![TICKET_STATUS.RESOLVED, TICKET_STATUS.CLOSED].includes(ticket.status);
    const owner = staff && ticket.userId ? ownerById.get(ticket.userId) || null : null;
    return {
      conversation_type: 'support',
      is_support: true,
      chat_id: ticket.id,
      support_ticket_id: ticket.id,
      booking_id: ticket.bookingId || null,
      trip_id: ticket.tripId || null,
      chat_open: open,
      ticket_status: ticket.status,
      subject: ticket.subject,
      category: ticket.category,
      priority: ticket.priority,
      reference_code: ticket.referenceCode,
      other_participant: owner
        ? {
            id: owner.id,
            full_name: owner.fullName,
            avatar_url: owner.avatarUrl || null,
            role: owner.role || null,
          }
        : null,
      // Read state only exists for socket-store messages; REST replies are
      // surfaced via NEW_MESSAGE notifications instead.
      unread_count: unreadByTicket.get(ticket.id) || 0,
      last_message: lastMessageBrief(last, user.id),
      last_message_at: last && last.createdat ? last.createdat.toISOString() : null,
      created_at: ticket.createdat || ticket.createdAt,
    };
  });
}

module.exports = {
  sendBookingMessage,
  sendSupportMessage,
  markRead,
  listBookingMessages,
  listSupportMessages,
  listConversations,
  assertBookingChatOpen,
  serialize,
};
export { sendBookingMessage, sendSupportMessage, markRead, listBookingMessages, listSupportMessages, listConversations, assertBookingChatOpen, serialize };
export default module.exports;