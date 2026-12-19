// @ts-nocheck
import { Op } from 'sequelize';
import { ApiErrors } from '../utils/ApiError';
import { parsePagination, buildPagination } from '../utils/pagination';
import { maskPhone } from '../utils/masking';
import { toAbsoluteMediaUrl } from '../utils/mediaUrl';
import auditService from './auditService';
import notificationService from './notificationService';
import realtimeService from './realtimeService';
import { generateReferenceCode } from '../utils/referenceCode';
import { SupportTicket, SupportTicketMessage, User, Booking, Message } from '../Models';
import { TICKET_STATUS, TICKET_PRIORITY } from '../config/constants';

const STAFF_ROLES = ['admin', 'support', 'moderator'];

function isStaff(user) {
  return user && STAFF_ROLES.includes(user.role);
}

function serializeTicket(ticket, options = {}) {
  const base = {
    id: ticket.id,
    reference_code: ticket.referenceCode,
    user_id: ticket.userId,
    user_name: ticket.user ? ticket.user.fullName : null,
    user_role: ticket.user ? ticket.user.role : null,
    user_phone: ticket.user ? maskPhone(ticket.user.phone) : null,
    // Dashboard chat header avatar for the ticket owner.
    user_avatar: ticket.user ? toAbsoluteMediaUrl(ticket.user.avatarUrl) : null,
    user: ticket.user
      ? {
          id: ticket.user.id,
          full_name: ticket.user.fullName,
          role: ticket.user.role,
          avatar_url: toAbsoluteMediaUrl(ticket.user.avatarUrl),
        }
      : null,
    category: ticket.category,
    subject: ticket.subject,
    description: ticket.description,
    priority: ticket.priority,
    status: ticket.status,
    assigned_to: ticket.assignedTo || null,
    booking_id: ticket.bookingId || null,
    trip_id: ticket.tripId || null,
    resolution_notes: ticket.resolutionNotes || null,
    created_at: ticket.createdat || ticket.createdAt,
    updated_at: ticket.updatedat || ticket.updatedAt,
  };
  if (options.includeMessages) {
    base.messages = (ticket.messages || []).map(serializeMessage);
  }
  return base;
}

function serializeMessage(message) {
  return {
    id: message.id,
    ticket_id: message.ticketId,
    sender_id: message.senderId,
    sender_name: message.sender ? message.sender.fullName : null,
    sender_role: message.sender ? message.sender.role : null,
    message: message.message,
    created_at: message.createdat || message.createdAt,
  };
}

async function uniqueTicketCode() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferenceCode('TKT');
    const existing = await SupportTicket.findOne({ where: { referenceCode: code } });
    if (!existing) return code;
  }
  throw ApiErrors.serverError('COULD_NOT_GENERATE_A_UNIQUE_REFERENCE_CODE');
}

async function notifyStaff(ticket) {
  const staff = await User.findAll({
    where: { role: { [Op.in]: STAFF_ROLES }, status: 'active' },
    attributes: ['id', 'fullName'],
  });
  await Promise.allSettled(
    staff.map((member) =>
      notificationService.sendToUser(member, 'SUPPORT_TICKET_NEW', {
        channels: ['in_app'],
        vars: {
          reference_code: ticket.referenceCode,
          subject: ticket.subject,
        },
      })
    )
  );
}

async function createTicket(user, payload) {
  const referenceCode = await uniqueTicketCode();

  if (payload.booking_id) {
    const booking = await Booking.findByPk(payload.booking_id);
    if (!booking) throw ApiErrors.notFound('REFERENCED_BOOKING_NOT_FOUND');
  }

  const ticket = await SupportTicket.create({
    userId: user.id,
    category: payload.category,
    subject: payload.subject,
    description: payload.description,
    priority: payload.priority || TICKET_PRIORITY.MEDIUM,
    status: TICKET_STATUS.OPEN,
    referenceCode,
    bookingId: payload.booking_id || null,
    tripId: payload.trip_id || null,
  });

  auditService.track({
    action: 'support_ticket.created',
    resourceType: 'support_ticket',
    resourceId: ticket.id,
    actorId: user.id,
    actorType: user.role,
    payload: { reference_code: referenceCode, category: ticket.category },
  });

  // The dashboard learns about new tickets without polling.
  realtimeService.emitToRole('admin', 'admin:ticket_created', serializeTicket(ticket));

  setImmediate(() => {
    notifyStaff(ticket).catch((err) => {
      console.warn('[supportTicketService] staff notification failed:', err.message);
    });
  });

  return serializeTicket(ticket);
}

async function listTickets(user, filters = {}) {
  const { status, priority, user_id, search } = filters;
  const { page, limit, offset } = parsePagination(filters);

  const where = {};
  if (!isStaff(user)) {
    // Non-staff are always scoped to their own tickets.
    where.userId = user.id;
  } else if (user_id) {
    // Staff may scope the list to one user (dossier view).
    where.userId = user_id;
  }
  if (status) where.status = status;
  if (priority) where.priority = priority;
  if (isStaff(user) && search && String(search).trim()) {
    // Dashboard inbox search: reference code, subject, text or requester name.
    const term = `%${String(search).trim()}%`;
    where[Op.or] = [
      { referenceCode: { [Op.iLike]: term } },
      { subject: { [Op.iLike]: term } },
      { description: { [Op.iLike]: term } },
      { '$user.full_name$': { [Op.iLike]: term } },
    ];
  }

  const { rows, count } = await SupportTicket.findAndCountAll({
    where,
    include: [{ model: User, as: 'user', attributes: ['id', 'fullName', 'phone', 'role'] }],
    subQuery: false,
    order: [['createdat', 'DESC']],
    offset,
    limit,
  });

  return {
    data: rows.map((t) => serializeTicket(t)),
    pagination: buildPagination(count, page, limit),
  };
}

async function getTicket(user, ticketId) {
  const ticket = await SupportTicket.findByPk(ticketId, {
    include: [
      { model: User, as: 'user', attributes: ['id', 'fullName', 'avatarUrl', 'phone', 'role'] },
      {
        model: SupportTicketMessage,
        as: 'messages',
        include: [{ model: User, as: 'sender', attributes: ['id', 'fullName', 'role'] }],
      },
      {
        // Live-chat messages written through the socket flow (chat:send) live
        // in the messages table; merge both stores so the dashboard sees the
        // whole conversation regardless of which transport wrote each row.
        model: Message,
        as: 'chatMessages',
        include: [{ model: User, as: 'sender', attributes: ['id', 'fullName', 'role'] }],
      },
    ],
  });
  if (!ticket) throw ApiErrors.notFound('SUPPORT_TICKET_NOT_FOUND');
  if (!isStaff(user) && ticket.userId !== user.id) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_YOUR_OWN_SUPPORT_TICKETS');
  }

  const restMessages = (ticket.messages || []).map((m) => ({
    ...serializeMessage(m),
    source: 'reply',
  }));
  const chatMessages = (ticket.chatMessages || []).map((m) => ({
    id: m.id,
    ticket_id: ticket.id,
    sender_id: m.senderId,
    sender_name: m.sender ? m.sender.fullName : null,
    sender_role: m.sender ? m.sender.role : null,
    message: m.message,
    message_type: m.messageType || 'text',
    created_at: m.createdat || m.createdAt,
    source: 'chat',
  }));
  const merged = [...restMessages, ...chatMessages].sort(
    (a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0)
  );

  const serialized = serializeTicket(ticket);
  serialized.messages = merged;
  return { support_ticket: serialized };
}

async function assertTicketExists(ticketId) {
  const ticket = await SupportTicket.findByPk(ticketId);
  if (!ticket) throw ApiErrors.notFound('SUPPORT_TICKET_NOT_FOUND');
  return ticket;
}

/**
 * Realtime fan-out for ticket changes: the dashboard (role:admin room), the
 * ticket chat room, and the owner's user room all hear about it.
 */
function emitTicketUpdate(ticket, extra = {}) {
  const payload = {
    ticket_id: ticket.id,
    reference_code: ticket.referenceCode,
    status: ticket.status,
    priority: ticket.priority,
    assigned_to: ticket.assignedTo || null,
    resolution_notes: ticket.resolutionNotes || null,
    updated_at: ticket.updatedat || ticket.updatedAt,
    ...extra,
  };
  realtimeService.emitToRole('admin', 'admin:ticket_updated', payload);
  realtimeService.emitToRoom(`support:${ticket.id}`, 'support:updated', payload);
  realtimeService.emitToUser(ticket.userId, 'support:updated', payload);
  return payload;
}

async function notifyTicketOwner(ticket, type) {
  try {
    const owner = await User.findByPk(ticket.userId, {
      attributes: ['id', 'phone', 'fcmToken', 'locale'],
    });
    if (!owner) return;
    await notificationService.sendToUser(owner, type, {
      channels: ['in_app', 'push'],
      vars: {
        ticket: ticket.referenceCode,
        subject: ticket.subject,
        status: ticket.status,
      },
      data: { support_ticket_id: ticket.id, status: ticket.status },
    });
  } catch (err) {
    console.warn('[supportTicketService] owner notification failed:', err.message);
  }
}

async function updateTicket(actorId, ticketId, payload) {
  const ticket = await assertTicketExists(ticketId);

  const updates = {};
  if (payload.assigned_to !== undefined) updates.assignedTo = payload.assigned_to;
  if (payload.priority !== undefined) updates.priority = payload.priority;
  if (payload.category !== undefined) updates.category = payload.category;
  if (payload.resolution_notes !== undefined) updates.resolutionNotes = payload.resolution_notes;

  await ticket.update(updates);

  auditService.track({
    action: 'support_ticket.updated',
    resourceType: 'support_ticket',
    resourceId: ticket.id,
    actorId,
    actorType: 'staff',
    payload: { fields: Object.keys(updates) },
  });

  emitTicketUpdate(ticket);
  return serializeTicket(ticket);
}

async function updateTicketStatus(actorId, ticketId, status) {
  const ticket = await assertTicketExists(ticketId);
  if (ticket.status === TICKET_STATUS.CLOSED && status !== TICKET_STATUS.CLOSED) {
    throw ApiErrors.conflict('CLOSED_TICKETS_CANNOT_BE_REOPENED');
  }

  await ticket.update({ status });

  auditService.track({
    action: `support_ticket.status.${status}`,
    resourceType: 'support_ticket',
    resourceId: ticket.id,
    actorId,
    actorType: 'staff',
  });

  emitTicketUpdate(ticket, { status });
  // The owner hears about every status change; resolution gets the dedicated
  // template (same one the socket path admin:ticket_resolve already sends).
  setImmediate(() => {
    notifyTicketOwner(
      ticket,
      status === TICKET_STATUS.RESOLVED ? 'TICKET_RESOLVED' : 'TICKET_STATUS_UPDATED'
    ).catch((err) => {
      console.warn('[supportTicketService] status notification failed:', err.message);
    });
  });

  return serializeTicket(ticket);
}

async function addMessage(user, ticketId, messageText) {
  const ticket = await assertTicketExists(ticketId);
  if (!isStaff(user) && ticket.userId !== user.id) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_REPLY_TO_YOUR_OWN_SUPPORT_TICKETS');
  }

  const message = await SupportTicketMessage.create({
    ticketId,
    senderId: user.id,
    message: messageText,
  });

  const sender = await User.findByPk(user.id, { attributes: ['id', 'fullName', 'role'] });
  message.sender = sender;

  auditService.track({
    action: 'support_ticket.message_added',
    resourceType: 'support_ticket_message',
    resourceId: message.id,
    actorId: user.id,
    actorType: user.role,
    payload: { ticket_id: ticketId },
  });

  // REST replies broadcast into the live ticket room with the same shape the
  // socket path (chat:send → messageService.sendSupportMessage) uses, so open
  // chat windows update no matter which transport sent the message.
  const serialized = serializeMessage(message);
  realtimeService.emitToRoom(`support:${ticketId}`, 'chat:receive', {
    ...serialized,
    message_type: 'text',
    booking_id: null,
    support_ticket_id: ticketId,
    timestamp: Date.now(),
  });

  // Chat-list realtime update: owner + assigned agent re-order/badge their
  // conversation lists even when not joined to the ticket room.
  try {
    const listUpdate = {
      conversation_type: 'support',
      support_ticket_id: ticketId,
      booking_id: ticket.bookingId || null,
      trip_id: ticket.tripId || null,
      message: {
        ...serialized,
        message_type: 'text',
        booking_id: null,
        support_ticket_id: ticketId,
      },
      last_message_at: serialized.created_at,
      created_at: serialized.created_at,
      timestamp: Date.now(),
    };
    realtimeService.emitToUser(ticket.userId, 'chat:new_message', listUpdate);
    if (ticket.assignedTo) realtimeService.emitToUser(ticket.assignedTo, 'chat:new_message', listUpdate);
  } catch (err) {
    console.warn('[supportTicketService] chat list update failed:', err.message);
  }

  // Notify the other party: owner hears from staff, assigned agent hears from
  // the owner (falls back to the owner when nobody is assigned).
  const recipientId = user.id === ticket.userId ? (ticket.assignedTo || null) : ticket.userId;
  if (recipientId) {
    setImmediate(async () => {
      try {
        const recipient = await User.findByPk(recipientId, {
          attributes: ['id', 'phone', 'fcmToken', 'locale'],
        });
        if (!recipient) return;
        await notificationService.sendToUser(recipient, 'NEW_MESSAGE', {
          channels: ['in_app', 'push'],
          vars: { sender: sender ? sender.fullName || 'Masar' : 'Masar' },
          data: {
            conversation_type: 'support',
            support_ticket_id: ticketId,
            message_id: message.id,
            sender_id: user.id,
            sender_name: sender ? sender.fullName : null,
            created_at: serialized.created_at,
          },
        });
      } catch (err) {
        console.warn('[supportTicketService] message notification failed:', err.message);
      }
    });
  }

  return serialized;
}

module.exports = {
  createTicket,
  listTickets,
  getTicket,
  updateTicket,
  updateTicketStatus,
  addMessage,
  isStaff,
};
export { createTicket, listTickets, getTicket, updateTicket, updateTicketStatus, addMessage, isStaff };
export default module.exports;