// @ts-nocheck
import { Op } from 'sequelize';
import bcrypt from 'bcrypt';
import {
  DeletionRequest,
  DocumentReview,
  DriverProfile,
  PassengerProfile,
  Penalty,
  UploadedImage,
  User,
  Vehicle,
  VerificationStatusChange,
} from '../Models';
import { ApiErrors } from '../utils/ApiError';
import {
  DEV_PHONES,
  USER_STATUS,
  VERIFICATION_STATUS,
  PENALTY_TYPES,
  VEHICLE_TYPES,
} from '../config/constants';
import { codes } from '../config/phoneCodes';
import { findByCountryCode, validatePhone } from '../utils/phoneValidator';
import { redis } from '../config/redis';
import { revokeUserSessions } from './authService';
import * as auditService from './auditService';
import * as adminAuditService from './adminAuditService';
import * as notificationService from './notificationService';
import * as devAccountService from './devAccountService';
import { blockAccountInventory } from './accountBlockingService';
import { revoke } from './enforcementService';

const SALT_ROUNDS = parseInt(process.env.SALT_ROUNDS || '12', 10) || 12;
const DELETION_STATUSES = ['pending', 'approved'];
const EDITABLE_ROLES = ['passenger', 'driver'];
// Mirrors the self-registration password rule (authValidator).
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;

function dateValue(user) {
  return user.createdAt ?? user.createdat ?? null;
}

function canChangeRole(user) {
  return user.isVerified !== true && user.verificationStatus !== VERIFICATION_STATUS.APPROVED;
}

function roleLockedReason(user) {
  return canChangeRole(user) ? null : 'ROLE_CHANGE_NOT_ALLOWED_AFTER_VERIFICATION';
}

function shapeUser(user, extras = {}) {
  return {
    id: user.id,
    full_name: user.fullName ?? null,
    phone: user.phone,
    email: user.email ?? null,
    age: user.age == null ? null : Number(user.age),
    gender: user.gender ?? null,
    role: user.role,
    status: user.status,
    verification_status: user.verificationStatus ?? null,
    is_verified: user.isVerified === true,
    can_change_role: canChangeRole(user),
    role_locked_reason: roleLockedReason(user),
    is_dev_account: DEV_PHONES.includes(user.phone),
    // Verified accounts are deletable too (soft delete); only staff roles,
    // self-deletion and dev-account handling have their own paths.
    can_delete: DEV_PHONES.includes(user.phone) || EDITABLE_ROLES.includes(user.role),
    created_at: dateValue(user),
    last_login_at: user.lastLoginAt ?? null,
    ...extras,
  };
}

async function profileFlags(userId) {
  const [driverProfile, passengerProfile, vehicle] = await Promise.all([
    DriverProfile.findOne({ where: { driverId: userId }, attributes: ['driverId'] }),
    PassengerProfile.findOne({ where: { passengerId: userId }, attributes: ['passengerId'] }),
    Vehicle.findOne({ where: { driverId: userId }, attributes: ['driverId'] }),
  ]);
  return {
    has_driver_profile: Boolean(driverProfile),
    has_passenger_profile: Boolean(passengerProfile),
    has_vehicle: Boolean(vehicle),
  };
}

async function hasActiveDeletion(userId) {
  const row = await DeletionRequest.findOne({
    where: { userId, status: { [Op.in]: DELETION_STATUSES } },
    attributes: ['id'],
  });
  return Boolean(row);
}

function resolvePhoneCountry(phone, fallbackCountryCode) {
  const clean = String(phone).replace(/[\s\-\.]/g, '');
  if (clean.startsWith('+')) {
    // Dial codes are 1-4 digits after the plus. Try the longest first so
    // +962 wins over +96 when both could match a prefix. Some entries in the
    // phone-code table have no `phone` array, so guard it here.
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

function normalizeEmail(email) {
  if (email === null || email === undefined || String(email).trim() === '') return null;
  return String(email).trim().toLowerCase();
}

async function revokeRefreshTokens(userId) {
  try {
    const keys = await redis.keys(`refresh:${userId}:*`);
    if (keys.length > 0) await redis.del(...keys);
  } catch (err) {
    console.warn('[adminUserService] could not revoke refresh tokens:', err.message);
  }
}

async function getUser(userId) {
  const user = await User.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  const [extras, deleted] = await Promise.all([profileFlags(user.id), hasActiveDeletion(user.id)]);
  return {
    user: shapeUser(user, {
      ...extras,
      is_deleted: deleted,
      can_restore: deleted && EDITABLE_ROLES.includes(user.role),
      ...(deleted
        ? { can_change_role: false, can_delete: false, role_locked_reason: 'ACCOUNT_IS_DELETED' }
        : {}),
    }),
  };
}

async function updateUser(actorId, userId, payload = {}) {
  const user = await User.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  if (await hasActiveDeletion(user.id)) throw ApiErrors.notFound('USER_NOT_FOUND');

  const updates = {};
  const changes = {};
  let roleChanged = false;

  if (payload.full_name !== undefined) {
    const fullName = payload.full_name == null ? null : String(payload.full_name).trim();
    if (fullName !== (user.fullName ?? null)) {
      updates.fullName = fullName;
      changes.full_name = { from: user.fullName ?? null, to: fullName };
    }
  }

  if (payload.phone !== undefined) {
    const normalized = normalizePhone(payload.phone, user.countryCode || 'JO');
    if (normalized.phone !== user.phone) {
      const existing = await User.findOne({
        where: { phone: normalized.phone, id: { [Op.ne]: user.id } },
        attributes: ['id'],
      });
      if (existing) throw ApiErrors.conflict('PHONE_ALREADY_IN_USE');
      updates.phone = normalized.phone;
      updates.countryCode = normalized.countryCode;
      changes.phone = { from: user.phone, to: normalized.phone };
    }
  }

  if (payload.email !== undefined) {
    const email = normalizeEmail(payload.email);
    if (email !== (user.email ?? null)) {
      if (email) {
        const existing = await User.findOne({
          where: { email, id: { [Op.ne]: user.id } },
          attributes: ['id'],
        });
        if (existing) throw ApiErrors.conflict('EMAIL_ALREADY_IN_USE');
      }
      updates.email = email;
      changes.email = { from: user.email ?? null, to: email };
    }
  }

  if (payload.age !== undefined) {
    const age = payload.age == null || payload.age === '' ? null : Number(payload.age);
    if (age !== (user.age == null ? null : Number(user.age))) {
      updates.age = age;
      changes.age = { from: user.age == null ? null : Number(user.age), to: age };
    }
  }

  if (payload.gender !== undefined) {
    const gender = payload.gender == null || payload.gender === '' ? null : String(payload.gender);
    if (gender !== (user.gender ?? null)) {
      updates.gender = gender;
      changes.gender = { from: user.gender ?? null, to: gender };
    }
  }

  if (payload.status !== undefined) {
    if (!Object.values(USER_STATUS).includes(payload.status)) {
      throw ApiErrors.validation('STATUS_MUST_BE_ONE_OF_ACTIVE_WARNED_SUSPENDED_BANNED');
    }
    updates.status = payload.status;
    if (payload.status !== user.status) {
      changes.status = { from: user.status, to: payload.status };

      if ([USER_STATUS.SUSPENDED, USER_STATUS.BANNED].includes(payload.status)) {
        try {
          await blockAccountInventory(actorId, user, payload.reason || 'Account status updated by admin');
        } catch (err) {
          console.warn('[adminUserService] account inventory block failed:', err.message);
        }
        try {
          revoke(user.id, {
            action: payload.status === USER_STATUS.BANNED ? 'ban' : 'suspend',
            reason: payload.reason || 'Account status updated by admin',
            actorId,
          });
        } catch (err) {
          console.warn('[adminUserService] enforcement revoke failed:', err.message);
        }
      }
    }
  }

  if (payload.role !== undefined && payload.role !== user.role) {
    if (!EDITABLE_ROLES.includes(payload.role)) {
      throw ApiErrors.validation('ROLE_MUST_BE_PASSENGER_OR_DRIVER');
    }
    if (!EDITABLE_ROLES.includes(user.role)) {
      throw ApiErrors.forbidden('ONLY_PASSENGER_OR_DRIVER_ACCOUNTS_CAN_CHANGE_ROLE');
    }
    if (!canChangeRole(user)) {
      throw ApiErrors.forbidden('ROLE_CHANGE_NOT_ALLOWED_AFTER_VERIFICATION');
    }

    updates.role = payload.role;
    updates.isVerified = false;
    updates.verificationStatus = VERIFICATION_STATUS.UNVERIFIED;
    updates.verificationSubmittedAt = null;
    updates.verificationRejectedAt = null;
    updates.verificationRejectionReason = null;
    updates.verificationRejectionFields = [];
    roleChanged = true;
    changes.role = { from: user.role, to: payload.role };
    changes.verification_reset = true;
  }

  if (Object.keys(updates).length === 0) {
    throw ApiErrors.validation('NO_UPDATABLE_FIELDS_PROVIDED');
  }

  await user.update(updates);

  if (roleChanged || changes.status?.to === USER_STATUS.BANNED) {
    try {
      await revokeUserSessions(user.id);
    } catch (err) {
      console.warn('[adminUserService] session revocation failed:', err.message);
    }
  }

  if (roleChanged && payload.role === 'passenger') {
    try {
      await PassengerProfile.findOrCreate({
        where: { passengerId: user.id },
        defaults: { passengerId: user.id },
      });
    } catch (err) {
      console.warn('[adminUserService] passenger profile placeholder failed:', err.message);
    }
  }

  if (changes.status) {
    // Always tell the account owner that their status changed. Previously
    // this was sent only when the admin supplied a reason, leaving silent
    // suspensions/bans with no visible state in the app. Suspensions and
    // bans use the same localized templates as the penalty flow.
    try {
      if (changes.status.to === USER_STATUS.SUSPENDED || changes.status.to === USER_STATUS.BANNED) {
        await notificationService.sendToUser(
          user,
          changes.status.to === USER_STATUS.BANNED ? 'ACCOUNT_BANNED' : 'ACCOUNT_SUSPENDED',
          {
            channels: ['in_app', 'push', 'sms'],
            vars: {
              reason: payload.reason || 'Account status updated by admin',
              duration: 'غير محدد',
            },
            data: { status: changes.status.to, reason: payload.reason || null },
          }
        );
      } else {
        const body = payload.reason
          ? `تم تغيير حالة حسابك إلى ${changes.status.to}. السبب: ${payload.reason}`
          : `تم تغيير حالة حسابك إلى ${changes.status.to}.`;
        await notificationService.sendToUser(user, 'ADMIN_NOTICE', {
          channels: ['in_app'],
          vars: { title: 'تم تحديث حالة الحساب', body },
          data: { status: changes.status.to, reason: payload.reason || null },
        });
      }
    } catch (err) {
      console.warn('[adminUserService] status notification failed:', err.message);
    }
  }

  if (roleChanged) {
    try {
      await notificationService.sendToUser(user, 'ADMIN_NOTICE', {
        channels: ['in_app'],
        vars: {
          title: 'تم تحديث دور الحساب',
          body: `تم تغيير دور حسابك إلى ${payload.role === 'driver' ? 'سائق' : 'راكب'}. يرجى إكمال بيانات الحساب من جديد.`,
        },
        data: { role: payload.role, verification_reset: true },
      });
    } catch (err) {
      console.warn('[adminUserService] role notification failed:', err.message);
    }
  }

  auditService.track({
    action: roleChanged ? 'user.role_changed' : 'user.updated',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: {
      changes,
      reason: payload.reason || null,
    },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: roleChanged
      ? 'role_changed'
      : changes.status
        ? 'status_changed'
        : 'profile_updated',
    before: null,
    after: changes,
    reason: payload.reason || null,
    source: 'admin_user_update',
  });

  const extras = await profileFlags(user.id);
  return {
    user: shapeUser(user, extras),
    role_changed: roleChanged,
    updated_by: actorId,
  };
}

async function softDeleteUser(actorId, user, reason) {
  const deleteReason = reason || 'Account deleted by admin';

  try {
    await blockAccountInventory(actorId, user, deleteReason);
  } catch (err) {
    console.warn('[adminUserService] account inventory block failed:', err.message);
  }

  try {
    await notificationService.sendToUser(user, 'ACCOUNT_BANNED', {
      channels: ['in_app', 'push'],
      vars: { reason: deleteReason },
      data: { deleted: true, reason: deleteReason },
    });
  } catch (err) {
    console.warn('[adminUserService] deletion notification failed:', err.message);
  }

  await user.update({
    status: USER_STATUS.BANNED,
    fcmToken: null,
  });

  const existing = await DeletionRequest.findOne({
    where: {
      userId: user.id,
      status: { [Op.in]: DELETION_STATUSES },
    },
  });
  if (existing) {
    await existing.update({
      status: 'approved',
      reviewNotes: deleteReason,
      reviewedBy: actorId,
      estimatedCompletion: new Date(),
    });
  } else {
    await DeletionRequest.create({
      userId: user.id,
      reason: deleteReason,
      status: 'approved',
      reviewNotes: deleteReason,
      reviewedBy: actorId,
      estimatedCompletion: new Date(),
    });
  }

  try {
    revoke(user.id, { action: 'ban', reason: deleteReason, actorId });
  } catch (err) {
    console.warn('[adminUserService] enforcement revoke failed:', err.message);
  }
  await revokeRefreshTokens(user.id);
  try {
    await revokeUserSessions(user.id);
  } catch (err) {
    console.warn('[adminUserService] session revocation failed:', err.message);
  }

  auditService.track({
    action: 'user.deleted',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: { mode: 'soft', reason: deleteReason },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'account_deleted',
    before: { status: user.status },
    after: { status: USER_STATUS.BANNED },
    reason: deleteReason,
    source: 'admin_user_delete',
  });

  return {
    deleted: true,
    mode: 'soft',
    message: 'ACCOUNT_DELETED_SUCCESSFULLY',
    user: { id: user.id, status: user.status },
  };
}

async function deleteUser(actorId, userId, payload = {}) {
  const user = await User.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  if (user.id === actorId) throw ApiErrors.forbidden('CANNOT_DELETE_YOUR_OWN_ACCOUNT');
  if (await hasActiveDeletion(user.id)) {
    return {
      deleted: true,
      mode: 'soft',
      message: 'ACCOUNT_DELETED_SUCCESSFULLY',
      user: { id: user.id, status: user.status },
    };
  }
  if (!EDITABLE_ROLES.includes(user.role)) {
    throw ApiErrors.forbidden('ONLY_PASSENGER_OR_DRIVER_ACCOUNTS_CAN_BE_DELETED');
  }

  if (DEV_PHONES.includes(user.phone)) {
    const result = await devAccountService.permanentlyDeleteDevUser(userId, actorId);
    auditService.track({
      action: 'user.permanent_delete',
      resourceType: 'user',
      resourceId: user.id,
      resourceLabel: user.phone,
      actorId,
      actorType: 'admin',
      payload: { mode: 'developer_history_purge', reason: payload.reason || null },
    });
    return { ...result, mode: 'permanent' };
  }

  // Verified accounts are deletable as well — deletion is a soft delete
  // (status banned + approved DeletionRequest) and reversible via
  // restoreUser, so the previous VERIFIED_ACCOUNTS_CANNOT_BE_DELETED guard
  // is intentionally gone.

  return softDeleteUser(actorId, user, payload.reason);
}

/**
 * Dashboard: create a passenger or driver account. The dashboard user
 * supplies name, phone and an initial password; profiles get placeholder
 * rows exactly like self-registration does.
 */
// Driver-document columns on DriverProfile (mirrors the dashboard document
// registry keys in adminDashboardService).
const DRIVER_DOC_COLUMNS = {
  id_front: 'userIdentificationFront',
  id_back: 'userIdentificationBack',
  face_photo: 'personalImageWithId',
  license_front: 'linceseFront',
  license_back: 'linceseBack',
};

/** uploaded_images existence check for a referenced document/photo id. */
async function assertImageExists(imageId, label) {
  if (imageId == null || imageId === '') return null;
  const id = Number(imageId);
  if (!Number.isInteger(id) || id < 1) {
    throw ApiErrors.validation(`${label.toUpperCase()}_MUST_BE_A_VALID_UPLOADED_IMAGE_ID`);
  }
  const image = await UploadedImage.findByPk(id, { attributes: ['id'] });
  if (!image) throw ApiErrors.notFound('UPLOADED_IMAGE_NOT_FOUND');
  return id;
}

/**
 * Fills the DriverProfile identification block of an admin-created driver:
 * national ID number + the uploaded document image ids.
 */
async function applyDriverProfile(driverId, payload) {
  const driver = payload.driver || {};
  const [profile] = await DriverProfile.findOrCreate({
    where: { driverId },
    defaults: { driverId },
  });

  const updates = {};
  if (driver.national_id !== undefined && driver.national_id !== null && String(driver.national_id).trim() !== '') {
    updates.nationalID = String(driver.national_id).trim();
  }
  const pairs = [
    ['id_front_image_id', 'id_front'],
    ['id_back_image_id', 'id_back'],
    ['face_image_id', 'face_photo'],
    ['license_front_image_id', 'license_front'],
    ['license_back_image_id', 'license_back'],
  ];
  for (const [payloadKey, docKey] of pairs) {
    if (driver[payloadKey] == null || driver[payloadKey] === '') continue;
    const imageId = await assertImageExists(driver[payloadKey], payloadKey);
    updates[DRIVER_DOC_COLUMNS[docKey]] = imageId;
  }
  if (Object.keys(updates).length > 0) await profile.update(updates);
  return profile;
}

/** Creates the one-vehicle row for an admin-created driver. */
async function applyDriverVehicle(driverId, payload) {
  const vehicle = (payload.driver && payload.driver.vehicle) || null;
  if (!vehicle) return null;

  const manufacturer = String(vehicle.manufacturer || '').trim();
  const model = String(vehicle.model || '').trim();
  const plateNumber = String(vehicle.plate_number || '').trim();
  const vehicleType = String(vehicle.vehicle_type || 'sedan');
  if (!manufacturer || !model || !plateNumber) {
    throw ApiErrors.validation('VEHICLE_MAKE_MODEL_AND_PLATE_ARE_REQUIRED');
  }
  if (!Object.values(VEHICLE_TYPES).includes(vehicleType)) {
    throw ApiErrors.validation('VEHICLE_TYPE_MUST_BE_ONE_OF_SEDAN_SUV_VAN_BUS_HATCHBACK');
  }

  const seats = vehicle.seats == null ? 4 : Number(vehicle.seats);
  if (!Number.isInteger(seats) || seats < 1 || seats > 30) {
    throw ApiErrors.validation('SEATS_MUST_BE_AN_INTEGER_BETWEEN_1_AND_30');
  }
  const modelYear = vehicle.model_year == null || vehicle.model_year === ''
    ? null
    : Number(vehicle.model_year);
  if (modelYear != null && (!Number.isInteger(modelYear) || modelYear < 1990 || modelYear > 2100)) {
    throw ApiErrors.validation('MODEL_YEAR_MUST_BE_A_VALID_YEAR');
  }

  // Unique plate across drivers — surface a clean conflict instead of a raw
  // DB error.
  const plateOwner = await Vehicle.findOne({ where: { plateNumber }, attributes: ['id'] });
  if (plateOwner) throw ApiErrors.conflict('PLATE_NUMBER_ALREADY_IN_USE');

  const registrationFront = await assertImageExists(vehicle.registration_front_image_id, 'registration_front_image_id');
  const registrationBack = await assertImageExists(vehicle.registration_back_image_id, 'registration_back_image_id');
  const photoFront = await assertImageExists(vehicle.photo_front_image_id, 'photo_front_image_id');
  const photoBack = await assertImageExists(vehicle.photo_back_image_id, 'photo_back_image_id');

  return Vehicle.create({
    driverId,
    manufacturer,
    model,
    vehicleType,
    modelYear,
    plateNumber,
    color: vehicle.color ? String(vehicle.color).trim() : null,
    seats,
    registrationDocFront: registrationFront,
    registrationDocBack: registrationBack,
    vehiclePhotoFront: photoFront,
    vehiclePhotoBack: photoBack,
    isVerified: false,
  });
}

/** Approved document reviews for every uploaded doc of a created driver. */
async function recordDriverDocumentReviews(actorId, driverId, payload) {
  const driver = payload.driver || {};
  const entries = [
    ['id_front', driver.id_front_image_id],
    ['id_back', driver.id_back_image_id],
    ['face_photo', driver.face_image_id],
    ['license_front', driver.license_front_image_id],
    ['license_back', driver.license_back_image_id],
  ];
  const vehicle = driver.vehicle || {};
  entries.push(['registration_front', vehicle.registration_front_image_id]);
  entries.push(['registration_back', vehicle.registration_back_image_id]);

  for (const [documentKey, imageId] of entries) {
    if (imageId == null || imageId === '') continue;
    await DocumentReview.findOrCreate({
      where: { driverId, documentKey },
      defaults: { decision: 'approved', reason: null, decidedBy: actorId, decidedAt: new Date() },
    });
  }
}

/**
 * "تفعيل تلقائي": mirrors the dashboard approve-all flow — every uploaded
 * document review is approved, the profile/vehicle flip to verified and the
 * driver becomes fully verified with the standard notification.
 */
async function autoActivateDriver(actorId, user, profile) {
  const vehicle = await Vehicle.findOne({ where: { driverId: user.id } });
  const fromStatus = user.verificationStatus;
  if (profile) await profile.update({ idVerified: true });
  if (vehicle) {
    await vehicle.update({
      isVerified: true,
      verifiedBy: actorId,
      verifiedAt: new Date(),
      verificationRejectionReason: null,
      verificationNotes: null,
    });
  }
  await user.update({
    isVerified: true,
    verificationStatus: VERIFICATION_STATUS.APPROVED,
    verificationRejectedAt: null,
    verificationRejectionReason: null,
    verificationRejectionFields: [],
  });
  await VerificationStatusChange.create({
    driverId: user.id,
    fromStatus,
    toStatus: VERIFICATION_STATUS.APPROVED,
    changedBy: actorId,
  });
  try {
    await notificationService.sendToUser(user, 'VERIFICATION_APPROVED', {
      channels: ['in_app', 'push'],
      vars: { subject: 'identity documents' },
      data: { driver_id: user.id, auto_activated: true },
    });
  } catch (err) {
    console.warn('[adminUserService] auto-activation notification failed:', err.message);
  }
}

async function createUser(actorId, payload = {}) {
  const role = String(payload.role || '').trim();
  if (!EDITABLE_ROLES.includes(role)) {
    throw ApiErrors.validation('ROLE_MUST_BE_PASSENGER_OR_DRIVER');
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

  const email = normalizeEmail(payload.email);
  if (email) {
    const emailOwner = await User.findOne({ where: { email }, attributes: ['id'] });
    if (emailOwner) throw ApiErrors.conflict('EMAIL_ALREADY_IN_USE');
  }

  const age = payload.age == null || payload.age === '' ? null : Number(payload.age);
  if (age != null && (!Number.isFinite(age) || age < 10 || age > 120)) {
    throw ApiErrors.validation('AGE_MUST_BE_BETWEEN_10_AND_120');
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const user = await User.create({
    fullName,
    phone: normalized.phone,
    countryCode: normalized.countryCode,
    role,
    passwordHash,
    email,
    age,
    gender: payload.gender || null,
    locale: payload.locale || 'ar',
    status: USER_STATUS.ACTIVE,
  });

  try {
    const { initializeDefaults } = require('./notificationSettingService');
    await initializeDefaults(user.id);
  } catch (err) {
    console.warn('[adminUserService] notification settings init failed:', err.message);
  }

  if (role === 'passenger') {
    const [profile] = await PassengerProfile.findOrCreate({
      where: { passengerId: user.id },
      defaults: { passengerId: user.id },
    });
    // Dashboard passenger onboarding: national ID + home address.
    const passenger = payload.passenger || {};
    const updates = {};
    if (passenger.national_id != null && String(passenger.national_id).trim() !== '') {
      updates.nationalID = String(passenger.national_id).trim();
    }
    if (passenger.home_address != null && String(passenger.home_address).trim() !== '') {
      updates.homeAddress = String(passenger.home_address).trim();
    }
    if (Object.keys(updates).length > 0) await profile.update(updates);
  } else {
    if (payload.auto_activate === true) {
      // "تفعيل تلقائي" is the full package: identity docs + vehicle with its
      // registration documents must all be supplied.
      const driver = payload.driver || {};
      const requiredImages = [
        ['id_front_image_id', driver.id_front_image_id],
        ['id_back_image_id', driver.id_back_image_id],
        ['face_image_id', driver.face_image_id],
        ['license_front_image_id', driver.license_front_image_id],
        ['license_back_image_id', driver.license_back_image_id],
      ];
      const missingImage = requiredImages.find(([, value]) => value == null || value === '');
      const vehicle = driver.vehicle || {};
      const missingVehicleField = !vehicle.manufacturer || !vehicle.model || !vehicle.plate_number
        || vehicle.registration_front_image_id == null || vehicle.registration_back_image_id == null;
      if (missingImage || missingVehicleField) {
        throw ApiErrors.validation('AUTO_ACTIVATE_REQUIRES_IDENTITY_DOCUMENTS_AND_VEHICLE');
      }
    }
    const profile = await applyDriverProfile(user.id, payload);
    await applyDriverVehicle(user.id, payload);
    await recordDriverDocumentReviews(actorId, user.id, payload);
    if (payload.auto_activate === true) {
      await autoActivateDriver(actorId, user, profile);
    }
  }

  try {
    await notificationService.sendToUser(user, 'ADMIN_NOTICE', {
      channels: ['in_app'],
      vars: {
        title: 'تم إنشاء حسابك',
        body: `تم إنشاء حسابك على مسار من قبل الإدارة. يمكنك تسجيل الدخول برقمك ورمز المرور.`,
      },
      data: { created_by: actorId, role },
    });
  } catch (err) {
    console.warn('[adminUserService] welcome notification failed:', err.message);
  }

  auditService.track({
    action: 'user.created',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: {
      role,
      full_name: fullName,
      has_vehicle: Boolean(payload.driver && payload.driver.vehicle),
      auto_activated: payload.auto_activate === true,
    },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'account_created',
    before: null,
    after: { role, phone: normalized.phone },
    reason: payload.reason || null,
    source: 'admin_user_create',
  });

  const extras = await profileFlags(user.id);
  return {
    user: shapeUser(user, extras),
    created_by: actorId,
  };
}

/**
 * Dashboard: reset another user's password. Target must be a passenger or
 * driver (admins use their own change-password endpoint). All live sessions
 * of the target are revoked so old tokens stop working.
 */
async function adminResetPassword(actorId, userId, payload = {}) {
  const user = await User.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  if (await hasActiveDeletion(user.id)) throw ApiErrors.notFound('USER_NOT_FOUND');
  if (user.id === actorId) {
    throw ApiErrors.forbidden('USE_YOUR_OWN_CHANGE_PASSWORD_ENDPOINT_FOR_YOUR_ACCOUNT');
  }
  if (!EDITABLE_ROLES.includes(user.role)) {
    throw ApiErrors.forbidden('ONLY_PASSENGER_OR_DRIVER_PASSWORDS_CAN_BE_RESET');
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
    console.warn('[adminUserService] session revocation failed:', err.message);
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
    console.warn('[adminUserService] password notification failed:', err.message);
  }

  auditService.track({
    action: 'user.password_reset',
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
    action: 'password_reset',
    before: null,
    after: { password_reset: true },
    reason: payload.reason || null,
    source: 'admin_password_reset',
  });

  return {
    user: { id: user.id, role: user.role },
    message: 'PASSWORD_RESET_SUCCESSFULLY',
  };
}

/**
 * Dashboard: bring back a soft-deleted account. Cancels the approved
 * deletion request (which is what hides the account from listings), closes
 * the open suspension/ban penalties and reactivates the account.
 */
async function restoreUser(actorId, userId, payload = {}) {
  const user = await User.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');

  const request = await DeletionRequest.findOne({
    where: { userId: user.id, status: { [Op.in]: DELETION_STATUSES } },
  });
  if (!request) throw ApiErrors.conflict('ACCOUNT_IS_NOT_DELETED');
  if (!EDITABLE_ROLES.includes(user.role)) {
    throw ApiErrors.forbidden('ONLY_PASSENGER_OR_DRIVER_ACCOUNTS_CAN_BE_RESTORED');
  }

  const reason = payload.reason || 'Account restored by admin';

  await request.update({
    status: 'cancelled',
    reviewNotes: reason,
    reviewedBy: actorId,
  });

  await user.update({ status: USER_STATUS.ACTIVE });

  // Close any still-open suspension/ban penalties — open-ended and
  // future-dated — mirroring the reactivate flows.
  try {
    await Penalty.update(
      { endsAt: new Date() },
      {
        where: {
          userId: user.id,
          type: { [Op.in]: [PENALTY_TYPES.SUSPENSION, PENALTY_TYPES.BAN] },
          [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: new Date() } }],
        },
      }
    );
  } catch (err) {
    console.warn('[adminUserService] penalty cleanup failed:', err.message);
  }

  try {
    await notificationService.sendToUser(user, 'ACCOUNT_REACTIVATED', {
      channels: ['in_app', 'push'],
      vars: {},
      data: { restored_by: actorId },
    });
  } catch (err) {
    console.warn('[adminUserService] restore notification failed:', err.message);
  }

  auditService.track({
    action: 'user.restored',
    resourceType: 'user',
    resourceId: user.id,
    resourceLabel: user.phone,
    actorId,
    actorType: 'admin',
    payload: { reason },
  });

  await adminAuditService.record({
    actorId,
    userId: user.id,
    action: 'account_restored',
    before: { status: USER_STATUS.BANNED },
    after: { status: USER_STATUS.ACTIVE },
    reason,
    source: 'admin_user_restore',
  });

  const extras = await profileFlags(user.id);
  return {
    user: shapeUser(user, extras),
    message: 'ACCOUNT_RESTORED_SUCCESSFULLY',
  };
}

export {
  getUser,
  updateUser,
  deleteUser,
  createUser,
  adminResetPassword,
  restoreUser,
  softDeleteUser,
  canChangeRole,
  shapeUser,
};

export default {
  getUser,
  updateUser,
  deleteUser,
  createUser,
  adminResetPassword,
  restoreUser,
  softDeleteUser,
  canChangeRole,
  shapeUser,
};
module.exports = {
  getUser,
  updateUser,
  deleteUser,
  createUser,
  adminResetPassword,
  restoreUser,
  softDeleteUser,
  canChangeRole,
  shapeUser,
};
