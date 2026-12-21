// @ts-nocheck
import { Op } from 'sequelize';
import { User, DriverProfile, Vehicle } from '../Models';
import ApiError from '../utils/ApiError';
import { VERIFICATION_STATUS } from '../config/constants';
import { loadDriverUser, ensureReadable, ensureOperational } from '../utils/userAccess';
import { canEdit } from './driverVerificationService';
import auditService from './auditService';
const { ApiErrors } = ApiError;

// Fields editable regardless of verification state (research D7)
const EDITABLE_ANYTIME = ['display_name', 'phone', 'age', 'avatar_url'];

// Identity + vehicle fields that freeze once verification is in review/approved
const LOCKED_WHEN_VERIFIED = [
    'full_name',
    'email',
    'national_id',
    'vehicle.manufacturer',
    'vehicle.model',
    'vehicle.model_year',
    'vehicle.color',
    'vehicle.plate_number',
    'vehicle.total_seats',
];

function genderLabel(gender) {
    if (gender === 'male') return 'Ø°ÙƒØ±';
    if (gender === 'female') return 'Ø£Ù†Ø«Ù‰';
    return null;
}

function serializePersonalData(user) {
    return {
        full_name: user.fullName ?? null,
        display_name: user.displayName ?? null,
        country_code: user.countryCode ?? '+962',
        phone: user.phone ?? null,
        email: user.email ?? null,
        email_verified: false,
        age: user.age != null ? Number(user.age) : null,
        gender: user.gender ?? null,
        gender_label: genderLabel(user.gender),
        avatar_url: user.avatarUrl ?? null,
        // Avatar review state: a newly uploaded avatar sits in pending review
        // until an admin approves it (like the identity documents).
        avatar_status: user.avatarStatus ?? 'none',
        pending_avatar_url: user.pendingAvatarUrl ?? null,
        avatar_rejection_reason: user.avatarRejectionReason ?? null,
        national_id: user.driverProfile?.nationalID ?? null,
    };
}

function serializeVehicle(vehicle) {
    if (!vehicle) return null;
    return {
        id: vehicle.id,
        manufacturer: vehicle.manufacturer ?? null,
        model: vehicle.model ?? null,
        model_year: vehicle.modelYear ?? null,
        color: vehicle.color ?? null,
        plate_number: vehicle.plateNumber ?? null,
        total_seats: vehicle.seats ?? null,
    };
}

async function buildPersonalDataView(userId) {
    const user = await loadDriverUser(userId);
    await ensureReadable(user);

    const [driverProfile, vehicle] = await Promise.all([
        DriverProfile.findOne({ where: { driverId: userId } }),
        Vehicle.findOne({ where: { driverId: userId } }),
    ]);
    user.driverProfile = driverProfile;

    let lockedFields = [];
    let rejectedFields = [];
    if (user.verificationStatus === VERIFICATION_STATUS.PENDING
        || user.verificationStatus === VERIFICATION_STATUS.APPROVED) {
        lockedFields = LOCKED_WHEN_VERIFIED;
    } else if (user.verificationStatus === VERIFICATION_STATUS.REJECTED) {
        rejectedFields = Array.isArray(user.verificationRejectionFields)
            ? user.verificationRejectionFields
            : [];
    }

    return {
        personal_data: serializePersonalData(user),
        vehicle: serializeVehicle(vehicle),
        editable_now: EDITABLE_ANYTIME,
        locked_fields: lockedFields,
        rejected_fields: rejectedFields,
    };
}

function extractLockedAttempts(payload) {
    const attempts = [];
    if (payload.full_name !== undefined) attempts.push('full_name');
    if (payload.email !== undefined) attempts.push('email');
    if (payload.national_id !== undefined) attempts.push('national_id');
    if (payload.vehicle && typeof payload.vehicle === 'object') {
        Object.keys(payload.vehicle).forEach((key) => {
            if (payload.vehicle[key] !== undefined) {
                attempts.push(`vehicle.${key === 'model_year' ? 'model_year' : key}`);
            }
        });
    }
    return attempts;
}

async function assertUniqueness(userId, payload) {
    if (payload.email) {
        const clash = await User.findOne({
            where: { email: payload.email, id: { [Op.ne]: userId } },
        });
        if (clash) {
            throw ApiErrors.custom('EMAIL_ALREADY_IN_USE', 409, 'EMAIL_ALREADY_IN_USE');
        }
    }
    if (payload.phone) {
        const clash = await User.findOne({
            where: { phone: payload.phone, id: { [Op.ne]: userId } },
        });
        if (clash) {
            throw ApiErrors.custom('PHONE_ALREADY_IN_USE', 409, 'PHONE_ALREADY_IN_USE');
        }
    }
    if (payload.vehicle && payload.vehicle.plate_number) {
        const clash = await Vehicle.findOne({
            where: { plateNumber: payload.vehicle.plate_number, driverId: { [Op.ne]: userId } },
        });
        if (clash) {
            throw ApiErrors.custom('PLATE_NUMBER_ALREADY_IN_USE', 409, 'PLATE_ALREADY_IN_USE');
        }
    }
}

/**
 * Apply an edit from the personal-data screen. Identity/vehicle edits are
 * allowed only while unverified/rejected and push the account back into
 * `pending` review (research D7).
 */
async function updatePersonalData(userId, payload) {
    await assertUniqueness(userId, payload);

    const user = await loadDriverUser(userId);
    await ensureOperational(user);

    const canEditIdentity = canEdit(user.verificationStatus);
    if (!canEditIdentity) {
        const attempts = extractLockedAttempts(payload);
        if (attempts.length > 0) {
            throw ApiErrors.custom(
                'LOCKED_FIELDS_CANNOT_BE_MODIFIED',
                403,
                'FIELD_LOCKED',
                null,
                { fields: attempts.join(', ') }
            );
        }
    }

    const userAttrs = {};
    if (payload.full_name !== undefined) userAttrs.fullName = payload.full_name;
    if (payload.display_name !== undefined) userAttrs.displayName = payload.display_name;
    if (payload.email !== undefined) userAttrs.email = payload.email || null;
    if (payload.phone !== undefined) userAttrs.phone = payload.phone;
    if (payload.age !== undefined) userAttrs.age = payload.age;

    // Driver avatars require an admin approval (like the identity documents):
    // the upload is parked in pending_avatar_url and only an admin decision
    // promotes it into avatar_url. Re-submitting overwrites the pending one.
    let avatarSubmitted = false;
    if (payload.avatar_url !== undefined) {
        const nextAvatar = payload.avatar_url == null || String(payload.avatar_url).trim() === ''
            ? null
            : String(payload.avatar_url).trim();
        if (nextAvatar === null) {
            // Clearing the avatar is also a reviewable change.
            userAttrs.pendingAvatarUrl = null;
            userAttrs.avatarStatus = 'pending';
            userAttrs.avatarRejectionReason = null;
            avatarSubmitted = true;
        } else if (nextAvatar === user.avatarUrl) {
            // Same image as the current one â€” nothing to review.
        } else {
            userAttrs.pendingAvatarUrl = nextAvatar;
            userAttrs.avatarStatus = 'pending';
            userAttrs.avatarRejectionReason = null;
            avatarSubmitted = true;
        }
    }

    const identityChanged = Boolean(
        payload.full_name !== undefined
            || payload.national_id !== undefined
            || (payload.vehicle && Object.keys(payload.vehicle).length > 0)
    );

    if (Object.keys(userAttrs).length > 0) {
        await user.update(userAttrs);
    }

    if (payload.national_id !== undefined) {
        const profile = await DriverProfile.findOne({ where: { driverId: userId } });
        if (profile) {
            await profile.update({ nationalID: payload.national_id });
        } else {
            await DriverProfile.create({ driverId: userId, nationalID: payload.national_id });
        }
    }

    if (payload.vehicle && typeof payload.vehicle === 'object') {
        const v = payload.vehicle;
        const vehicleAttrs = {};
        if (v.manufacturer !== undefined) vehicleAttrs.manufacturer = v.manufacturer;
        if (v.model !== undefined) vehicleAttrs.model = v.model;
        if (v.model_year !== undefined) vehicleAttrs.modelYear = v.model_year;
        if (v.color !== undefined) vehicleAttrs.color = v.color;
        if (v.plate_number !== undefined) vehicleAttrs.plateNumber = v.plate_number;
        if (v.total_seats !== undefined) vehicleAttrs.seats = v.total_seats;

        if (Object.keys(vehicleAttrs).length > 0) {
            const vehicle = await Vehicle.findOne({ where: { driverId: userId } });
            if (vehicle) {
                await vehicle.update(vehicleAttrs);
            } else {
                await Vehicle.create({ ...vehicleAttrs, driverId: userId });
            }
        }
    }

    // Identity edits from an unverified/rejected driver restart the review.
    let requiresVerification = false;
    if (identityChanged && canEditIdentity) {
        await user.update({
            verificationStatus: VERIFICATION_STATUS.PENDING,
            verificationSubmittedAt: new Date(),
        });
        requiresVerification = true;
    }

    auditService.track({
        eventType: 'domain.event',
        action: 'account.personal_data_updated',
        resourceType: 'user',
        resourceId: user.id,
        resourceLabel: user.phone,
        actorId: user.id,
        actorType: 'user',
        payload: {
            fields: Object.keys(payload),
            requires_verification: requiresVerification,
            avatar_submitted_for_review: avatarSubmitted,
        },
    });

    const view = await buildPersonalDataView(userId);
    return {
        ...view,
        verification_status: user.verificationStatus,
        requires_verification: requiresVerification,
        avatar_submitted_for_review: avatarSubmitted,
        message: requiresVerification
            ? 'ØªÙ… ØªØ­Ø¯ÙŠØ« Ø¨ÙŠØ§Ù†Ø§ØªÙƒ ÙˆØ¥Ø±Ø³Ø§Ù„Ù‡Ø§ Ù„Ù„Ù…Ø±Ø§Ø¬Ø¹Ø©'
            : avatarSubmitted
                ? 'ØªÙ… Ø§Ø³ØªÙ„Ø§Ù… ØµÙˆØ±ØªÙƒ Ø§Ù„Ø´Ø®ØµÙŠØ© ÙˆÙ‡ÙŠ Ø¨Ø§Ù†ØªØ¸Ø§Ø± Ù…Ø±Ø§Ø¬Ø¹Ø© Ø§Ù„Ø¥Ø¯Ø§Ø±Ø©'
                : 'ØªÙ… ØªØ­Ø¯ÙŠØ« Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø¨Ù†Ø¬Ø§Ø­',
    };
}

module.exports = {
    EDITABLE_ANYTIME,
    LOCKED_WHEN_VERIFIED,
    buildPersonalDataView,
    updatePersonalData,
};
export { EDITABLE_ANYTIME, LOCKED_WHEN_VERIFIED, buildPersonalDataView, updatePersonalData };
export default module.exports;