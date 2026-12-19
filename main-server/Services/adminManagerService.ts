// @ts-nocheck
import { Op } from 'sequelize';
import bcrypt from 'bcrypt';
import { User } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import { maskPhone } from '../utils/masking';
import {
  USER_STATUS,
  STAFF_ROLES,
  PERMISSION_RESOURCES,
  PERMISSION_ACTIONS,
  PERMISSION_RESOURCE_LABELS,
  PERMISSION_ACTION_LABELS,
} from '../config/constants';
import { codes } from '../config/phoneCodes';
import { findByCountryCode, validatePhone } from '../utils/phoneValidator';
import { redis } from '../config/redis';
import { revokeUserSessions } from './authService';
import * as auditService from './auditService';
import * as adminAuditService from './adminAuditService';
import * as notificationService from './notificationService';
import { hasPermission, permissionKeys } from '../middlewares/permissionGuard';

const SALT_ROUNDS = parseInt(process.env.SALT_ROUNDS || '12', 10) || 12;
// Mirrors the self-registration password rule (authValidator).
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;

const STAFF_ROLE_LIST = Object.values(STAFF_ROLES);
const RESOURCE_KEYS = Object.values(PERMISSION_RESOURCES);
const ACTION_KEYS = Object.values(PERMISSION_ACTIONS);

function dateValue(user) {
  return user.createdAt ?? user.createdat ?? null;
}

function resolvePhoneCountry(phone, fallbackCountryCode) {
  const clean = String(phone).replace(/[\s\-\.]/g, '');
  if (clean.startsWith('+')) {
    for (let length = 4; length >= 1; length -= 1) {
      const prefix = clean.slice(0, length + 1);
      const country = codes.find((entry) =>
        Array.isArray(entry.phone)
        && entry.phone.some((dial) => dial.replace(/\s/g, '') === prefix)
      );
      if (country) return country;
    }
    return null;
  }
  return findByCountryCode(fallbackCountryCode);
}

function normalizePhone(phone, fallbackCountryCode) {
  const country = resolvePhoneCountry(phone, fallbackCountryCode);
  if (!country) {
    throw ApiErrors.validation('PHONE_NUMBER_MUST_BE_A_VALID_INTERNATIONAL_NUMBER');
  }
  const result = validatePhone(country.iso['alpha-2'], String(phone));
  if (!result.valid) {
    throw ApiErrors.validation('PHONE_NUMBER_MUST_BE_A_VALID_INTERNATIONAL_NUMBER');
  }
  return {
    phone: result.fullPhone,
    countryCode: result.countryCode,
  };
}

async function revokeRefreshTokens(userId) {
  try {
    const keys = await redis.keys(`refresh:${userId}:*`);
    if (keys.length > 0) await redis.del(...keys);
  } catch (err) {
    console.warn('[adminManagerService] could not revoke refresh tokens:', err.message);
  }
}

function summarizePermissions(permissions) {
  const rows = Array.isArray(permissions) ? permissions : [];
  return rows
    .filter((row) => row && row.resource && Array.isArray(row.actions) && row.actions.length > 0)
    .map((row) => ({ resource: row.resource, actions: [...row.actions] }));
}

function shapeManager(user) {
  const perms = summarizePermissions(user.permissions);
  return {
    id: user.id,
    full_name: user.fullName ?? null,
    phone: user.phone,
    phone_masked: maskPhone(user.phone),
    email: user.email ?? null,
    role: user.role,
    status: user.status,
    permissions: perms,
    permission_count: permissionKeys(user.permissions).size,
    is_suspended: user.status === USER_STATUS.SUSPENDED || user.status === USER_STATUS.BANNED,
    created_at: dateValue(user),
    last_login_at: user.lastLoginAt ?? null,
  };
}

/** The permission matrix the dashboard renders (resource x action labels). */
function getMatrix() {
  return {
    resources: RESOURCE_KEYS.map((key) => ({
      key,
      label: PERMISSION_RESOURCE_LABELS[key]?.ar ?? key,
      label_en: PERMISSION_RESOURCE_LABELS[key]?.en ?? key,
    })),
    actions: ACTION_KEYS.map((key) => ({
      key,
      label: PERMISSION_ACTION_LABELS[key]?.ar ?? key,
      label_en: PERMISSION_ACTION_LABELS[key]?.en ?? key,
    })),
  };
}

/**
 * Validate + normalize a permission payload into the canonical
 * [{ resource, actions }] shape. Unknown resources/actions and duplicates
 * are rejected so the stored matrix always matches the served one.
 */
function normalizePermissions(input) {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw ApiErrors.validation('PERMISSIONS_MUST_BE_AN_ARRAY');

  const seen = new Map();
  for (const row of input) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw ApiErrors.validation('INVALID_PERMISSION_ENTRY');
    }
    const resource = String(row.resource || '').trim();
    if (!RESOURCE_KEYS.includes(resource)) {
      throw ApiErrors.validation('INVALID_PERMISSION_RESOURCE', null, { resource });
    }
    if (!Array.isArray(row.actions) || row.actions.length === 0) {
      throw ApiErrors.validation('PERMISSION_ACTIONS_MUST_BE_A_NON_EMPTY_ARRAY', null, { resource });
    }
    const actions = [...new Set(row.actions.map((a) => String(a).trim()))];
    for (const action of actions) {
      if (!ACTION_KEYS.includes(action)) {
        throw ApiErrors.validation('INVALID_PERMISSION_ACTION', null, { resource, action });
      }
    }
    if (seen.has(resource)) {
      throw ApiErrors.validation('DUPLICATE_PERMISSION_RESOURCE', null, { resource });
    }
    seen.set(resource, { resource, actions });
  }
  return seen.size > 0 ? [...seen.values()] : [];
}

async function getStaffUserOrThrow(userId) {
  const user = await User.findByPk(userId);
  if (!user || !STAFF_ROLE_LIST.includes(user.role)) {
    throw ApiErrors.notFound('MANAGER_NOT_FOUND');
  }
  return user;
}

/** Dashboard: list managers (support/moderator staff) + their permission sets. */
async function listManagers(actorId, query = {}) {
  const where = { role: { [Op.in]: STAFF_ROLE_LIST } };
  if (query.status) where.status = query.status;
  else {
    // Removed managers (status banned) are hidden from the list.
    where.status = { [Op.in]: [USER_STATUS.ACTIVE, USER_STATUS.WARNED, USER_STATUS.SUSPENDED] };
  }
  if (query.search) {
    const term = `%${query.search}%`;
    where[Op.or] = [{ fullName: { [Op.iLike]: term } }, { phone: { [Op.iLike]: term } }];
  }

  const rows = await User.findAll({
    where,
    attributes: ['id', 'fullName', 'phone', 'email', 'role', 'status', 'permissions', 'createdat', 'lastLoginAt'],
    order: [['createdat', 'DESC']],
  });

  auditService.track({
    action: 'managers.listed',
    resourceType: 'user',
    resourceId: actorId,
    actorId,
    actorType: 'admin',
    payload: { count: rows.length },
  });

  return { data: rows.map(shapeManager) };
}

/** Dashboard: create a manager (support/moderator) with a permission set. */
async function createManager(actorId, payload = {}) {
  const role = String(payload.role || '').trim();
  if (!STAFF_ROLE_LIST.includes(role)) {
    throw ApiErrors.validation('ROLE_MUST_BE_SUPPORT_OR_MODERATOR');
  }

  const fullName = payload.full_name == null ? '' : String(payload.full_name).trim();
  if (!fullName) throw ApiErrors.validation('FULL_NAME_IS_REQUIRED');

  const password = String(payload.password || '');
  if (!PASSWORD_REGEX.test(password)) {
    throw ApiErrors.validation('PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND');
  }

  const normalized = normalizePhone(payload.phone, payload.country_code || 'JO');
  const existing = await User.findOne({ where: { phone: normalized.phone }, attributes: ['id'] });
  if (existing) throw ApiErrors.conflict('PHONE_NUMBER_IS_ALREADY_REGISTERED');

  const email = payload.email === undefined || payload.email === null || String(payload.email).trim() === ''
    ? null
    : String(payload.email).trim().toLowerCase();
  if (email) {
    const emailOwner = await User.findOne({ where: { email }, attributes: ['id'] });
    if (emailOwner) throw ApiErrors.conflict('EMAIL_ALREADY_IN_USE');
  }

  const permissions = normalizePermissions(payload.permissions) ?? [];

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const user = await User.create({
    fullName,
    phone: normalized.phone,
    countryCode: normalized.countryCode,
    role,
    passwordHash,
    email,
    isVerified: true,
    status: USER_STATUS.ACTIVE,
    permissions,
  });

  try {
    const { initializeDefaults } = require('./notificationSettingService');
    await initializeDefaults(user.id);
  } catch (err) {
    console.warn('[adminManagerService] notification settings init failed:', err.message);
  }

  auditService.track({
    action: 'manager.created',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: { role, permissions: summarizePermissions(permissions) },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'manager_created',
    before: null,
    after: { role, permissions: summarizePermissions(permissions) },
    reason: payload.reason || null,
    source: 'admin_manager_create',
  });

  return { manager: shapeManager(user), created_by: actorId };
}

/** Dashboard: update a manager (name/phone/status/permission set). */
async function updateManager(actorId, userId, payload = {}) {
  const user = await getStaffUserOrThrow(userId);

  const updates = {};
  if (payload.full_name !== undefined) {
    const fullName = String(payload.full_name || '').trim();
    if (!fullName) throw ApiErrors.validation('FULL_NAME_IS_REQUIRED');
    updates.fullName = fullName;
  }
  if (payload.email !== undefined) {
    const email = payload.email === null || String(payload.email).trim() === ''
      ? null
      : String(payload.email).trim().toLowerCase();
    if (email) {
      const clash = await User.findOne({ where: { email, id: { [Op.ne]: user.id } }, attributes: ['id'] });
      if (clash) throw ApiErrors.conflict('EMAIL_ALREADY_IN_USE');
    }
    updates.email = email;
  }
  if (payload.phone !== undefined) {
    const normalized = normalizePhone(payload.phone, payload.country_code || 'JO');
    const clash = await User.findOne({ where: { phone: normalized.phone, id: { [Op.ne]: user.id } }, attributes: ['id'] });
    if (clash) throw ApiErrors.conflict('PHONE_NUMBER_IS_ALREADY_REGISTERED');
    updates.phone = normalized.phone;
    updates.countryCode = normalized.countryCode;
  }
  if (payload.status !== undefined) {
    if (![USER_STATUS.ACTIVE, USER_STATUS.SUSPENDED].includes(payload.status)) {
      throw ApiErrors.validation('STATUS_MUST_BE_ACTIVE_OR_SUSPENDED');
    }
    updates.status = payload.status;
  }

  const before = summarizePermissions(user.permissions);
  let permissionsChanged = false;
  const normalizedPermissions = normalizePermissions(payload.permissions);
  if (normalizedPermissions !== undefined) {
    updates.permissions = normalizedPermissions;
    permissionsChanged = JSON.stringify(before) !== JSON.stringify(normalizedPermissions);
  }

  await user.update(updates);

  // Suspending a manager must end their live sessions immediately.
  if (updates.status === USER_STATUS.SUSPENDED) {
    await revokeRefreshTokens(user.id);
    try {
      await revokeUserSessions(user.id);
    } catch (err) {
      console.warn('[adminManagerService] session revocation failed:', err.message);
    }
  }

  auditService.track({
    action: 'manager.updated',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: {
      fields: Object.keys(updates),
      ...(permissionsChanged ? { permissions: summarizePermissions(updates.permissions) } : {}),
    },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: permissionsChanged ? 'manager_permissions_updated' : 'manager_updated',
    before: { permissions: before },
    after: { permissions: summarizePermissions(user.permissions) },
    reason: payload.reason || null,
    source: 'admin_manager_update',
  });

  return { manager: shapeManager(user) };
}

/** Dashboard: reset a manager's password (revokes their sessions). */
async function resetManagerPassword(actorId, userId, payload = {}) {
  const user = await getStaffUserOrThrow(userId);
  if (user.id === actorId) {
    throw ApiErrors.forbidden('USE_YOUR_OWN_CHANGE_PASSWORD_ENDPOINT_FOR_YOUR_ACCOUNT');
  }

  const newPassword = String(payload.new_password || '');
  if (!PASSWORD_REGEX.test(newPassword)) {
    throw ApiErrors.validation('PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND');
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await user.update({ passwordHash });

  await revokeRefreshTokens(user.id);
  try {
    await revokeUserSessions(user.id);
  } catch (err) {
    console.warn('[adminManagerService] session revocation failed:', err.message);
  }

  try {
    await notificationService.sendToUser(user, 'ADMIN_NOTICE', {
      channels: ['in_app'],
      vars: {
        title: 'تم تغيير رمز المرور',
        body: 'تم تغيير رمز المرور الخاص بحسابك من قبل الإدارة.',
      },
      data: { reset_by: actorId },
    });
  } catch (err) {
    console.warn('[adminManagerService] password notification failed:', err.message);
  }

  auditService.track({
    action: 'manager.password_reset',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: { reason: payload.reason || null },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'manager_password_reset',
    before: null,
    after: { password_reset: true },
    reason: payload.reason || null,
    source: 'admin_manager_password_reset',
  });

  return {
    manager: { id: user.id, role: user.role },
    message: 'PASSWORD_RESET_SUCCESSFULLY',
  };
}

/** Dashboard: soft-delete a manager (hide from listings, revoke sessions). */
async function deleteManager(actorId, userId, payload = {}) {
  const user = await getStaffUserOrThrow(userId);
  if (user.id === actorId) {
    throw ApiErrors.forbidden('YOU_CANNOT_DELETE_YOUR_OWN_ACCOUNT');
  }

  await user.update({ status: USER_STATUS.BANNED });

  // Managers are removed by revoking access entirely (soft delete): their
  // sessions die now and the account is excluded from the managers list.
  await revokeRefreshTokens(user.id);
  try {
    await revokeUserSessions(user.id);
  } catch (err) {
    console.warn('[adminManagerService] session revocation failed:', err.message);
  }

  auditService.track({
    action: 'manager.deleted',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: { reason: payload.reason || null },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'manager_deleted',
    before: { role: user.role, status: USER_STATUS.ACTIVE },
    after: { status: USER_STATUS.BANNED },
    reason: payload.reason || null,
    source: 'admin_manager_delete',
  });

  return { manager: { id: user.id, status: USER_STATUS.BANNED }, message: 'MANAGER_REMOVED' };
}

module.exports = {
  getMatrix,
  listManagers,
  createManager,
  updateManager,
  resetManagerPassword,
  deleteManager,
  hasPermission,
};
export { getMatrix, listManagers, createManager, updateManager, resetManagerPassword, deleteManager, hasPermission };
export default module.exports;
