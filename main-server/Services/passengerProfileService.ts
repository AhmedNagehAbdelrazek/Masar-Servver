// @ts-nocheck
import { Op } from 'sequelize';
import { User, PassengerProfile, Penalty, Complaint } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import { PENALTY_TYPES, USER_STATUS, VERIFICATION_STATUS } from '../config/constants';
import auditService from './auditService';
import { hasPendingRequest } from './deletionRequestService';

function serializeProfile(profile) {
  return {
    id: profile.id,
    passenger_id: profile.passengerId,
    preferred_gender: profile.preferredGender,
    smoking_preference: profile.smokingPreference,
    saved_routes: profile.savedRoutes || [],
    national_id: profile.nationalID ?? null,
    home_address: profile.homeAddress ?? null,
    emergency_contacts: profile.emergencyContacts || [],
    created_at: profile.createdat || profile.createdAt,
    updated_at: profile.updatedat || profile.updatedAt,
  };
}

function serializePersonal(user) {
  return {
    full_name: user.fullName ?? null,
    age: user.age != null ? Number(user.age) : null,
    gender: user.gender ?? null,
    phone: user.phone ?? null,
    avatar_url: user.avatarUrl ?? null,
  };
}

async function getMyProfile(passengerId) {
  const [user, profile] = await Promise.all([
    User.findByPk(passengerId),
    PassengerProfile.findOrCreate({
      where: { passengerId },
      defaults: { passengerId },
    }),
  ]);

  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');

  return {
    passenger_profile: {
      ...serializePersonal(user),
      national_id: profile[0].nationalID ?? null,
      home_address: profile[0].homeAddress ?? null,
    },
  };
}

async function updateMyProfile(passengerId, payload) {
  const [[profile, created], user] = await Promise.all([
    PassengerProfile.findOrCreate({
      where: { passengerId },
      defaults: { passengerId },
    }),
    User.findByPk(passengerId),
  ]);

  const updates = {};
  if (payload.preferred_gender !== undefined) updates.preferredGender = payload.preferred_gender;
  if (payload.smoking_preference !== undefined) updates.smokingPreference = payload.smoking_preference;
  if (payload.saved_routes !== undefined) updates.savedRoutes = payload.saved_routes;
  if (payload.national_id !== undefined) updates.nationalID = payload.national_id;
  if (payload.home_address !== undefined) updates.homeAddress = payload.home_address;
  if (payload.emergency_contacts !== undefined) updates.emergencyContacts = payload.emergency_contacts;

  const avatarProvided = payload.avatar_url !== undefined;
  if (Object.keys(updates).length === 0 && !avatarProvided) {
    throw ApiErrors.validation('NO_UPDATABLE_FIELDS_PROVIDED');
  }

  const identityChanged =
    (payload.national_id !== undefined && payload.national_id !== profile.nationalID) ||
    (payload.home_address !== undefined && payload.home_address !== profile.homeAddress);

  if (Object.keys(updates).length > 0) {
    await profile.update(updates);
  }

  if (user) {
    const userUpdates = {};
    if (avatarProvided) userUpdates.avatarUrl = payload.avatar_url;

    // Avatar changes are cosmetic and never affect passenger verification.
    if (identityChanged && user.role === 'passenger') {
      Object.assign(userUpdates, {
        isVerified: false,
        verificationStatus: VERIFICATION_STATUS.PENDING,
        verificationSubmittedAt: new Date(),
        verificationRejectedAt: null,
        verificationRejectionReason: null,
        verificationRejectionFields: [],
      });
    }

    if (Object.keys(userUpdates).length > 0) {
      await user.update(userUpdates);
    }
  }

  auditService.track({
    action: 'passenger_profile.updated',
    resourceType: 'passenger_profile',
    resourceId: profile.id,
    actorId: passengerId,
    actorType: 'passenger',
    payload: {
      fields: [...Object.keys(updates), ...(avatarProvided ? ['avatar_url'] : [])],
      created,
    },
  });

  return {
    passenger_profile: {
      ...serializeProfile(profile),
      avatar_url: user?.avatarUrl ?? null,
    },
  };
}

/**
 * Account summary for the caller's profile: penalties on the user mapped to
 * alerts/violations/sanctions plus complaints the user filed. Counts only,
 * returned as a typed array.
 */
async function getAccountSummary(passengerId) {
  const [alerts, violations, sanctions, complaints] = await Promise.all([
    Penalty.count({ where: { userId: passengerId, type: PENALTY_TYPES.WARNING } }),
    Penalty.count({ where: { userId: passengerId, penaltyType: 'violation' } }),
    Penalty.count({
      where: {
        userId: passengerId,
        type: { [Op.in]: [PENALTY_TYPES.SUSPENSION, PENALTY_TYPES.BAN] },
      },
    }),
    Complaint.count({ where: { reporterId: passengerId } }),
  ]);

  const summary = [
    { type: 'alerts', count: alerts },
    { type: 'violations', count: violations },
    { type: 'sanctions', count: sanctions },
    { type: 'complaints', count: complaints },
  ];

  auditService.track({
    action: 'passenger_account.summary_viewed',
    resourceType: 'passenger_profile',
    resourceId: passengerId,
    actorId: passengerId,
    actorType: 'passenger',
  });

  return { account_summary: summary };
}

/**
 * Account standing overview for passengers — mirrors
 * driverProfileService.getAccountStatus so the mobile app can render the
 * same "alerts / account status" screen for both roles.
 */
async function getAccountStatus(passengerId) {
  const user = await User.findByPk(passengerId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');

  const now = new Date();
  const activePenalties = await Penalty.findAll({
    where: {
      userId: passengerId,
      startsAt: { [Op.lte]: now },
      [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now } }],
    },
    order: [['createdat', 'DESC']],
  });

  const hasDeletionRequest = await hasPendingRequest(passengerId);
  const suspension = activePenalties.find((p) => p.type === PENALTY_TYPES.SUSPENSION);

  return {
    status: user.status,
    verification_status: user.verificationStatus,
    is_verified: user.isVerified === true,
    is_suspended: user.status === USER_STATUS.SUSPENDED,
    is_banned: user.status === USER_STATUS.BANNED,
    suspension_details: suspension
      ? {
          reason: suspension.reason,
          starts_at: suspension.startsAt,
          ends_at: suspension.endsAt,
        }
      : null,
    active_penalties: activePenalties.map((p) => ({
      id: p.id,
      type: p.type,
      reason: p.reason,
      created_at: p.createdat || p.createdAt || null,
      expires_at: p.endsAt || null,
    })),
    is_deletion_requested: hasDeletionRequest,
    can_delete: user.status !== USER_STATUS.BANNED && !hasDeletionRequest,
    can_logout: true,
  };
}

module.exports = { getMyProfile, updateMyProfile, getAccountSummary, getAccountStatus };
export { getMyProfile, updateMyProfile, getAccountSummary, getAccountStatus };
export default module.exports;