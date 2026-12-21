// @ts-nocheck
import { Op } from 'sequelize';
import { DriverProfile, Vehicle, Rating, Penalty, DriverSubscription } from '../Models';
import statsService from './statsService';
import balanceService from './balanceService';
import { USER_STATUS, PENALTY_TYPES, SUBSCRIPTION_STATUS } from '../config/constants';
import { loadDriverUser, ensureReadable } from '../utils/userAccess';
import deletionRequestService from './deletionRequestService';

// Arabic month names for the member_since label (spec 010)
const AR_MONTHS = [
    'ÙŠÙ†Ø§ÙŠØ±', 'ÙØ¨Ø±Ø§ÙŠØ±', 'Ù…Ø§Ø±Ø³', 'Ø£Ø¨Ø±ÙŠÙ„', 'Ù…Ø§ÙŠÙˆ', 'ÙŠÙˆÙ†ÙŠÙˆ',
    'ÙŠÙˆÙ„ÙŠÙˆ', 'Ø£ØºØ³Ø·Ø³', 'Ø³Ø¨ØªÙ…Ø¨Ø±', 'Ø£ÙƒØªÙˆØ¨Ø±', 'Ù†ÙˆÙÙ…Ø¨Ø±', 'Ø¯ÙŠØ³Ù…Ø¨Ø±',
];

// Static ordered navigation menu for the main profile screen (source doc Â§3.1)
const MENU_ITEMS = [
    { key: 'personal_data', label: 'Ø§Ù„Ø¨ÙŠØ§Ù†Ø§Øª Ø§Ù„Ø´Ø®ØµÙŠØ©', icon: 'user' },
    { key: 'subscriptions', label: 'Ø§Ù„Ø¨Ø§Ù‚Ø§Øª', icon: 'crown' },
    { key: 'ratings', label: 'Ø§Ù„ØªÙ‚ÙŠÙŠÙ…Ø§Øª ÙˆØ§Ù„Ø´Ø§Ø±Ø§Øª', icon: 'star' },
    { key: 'settings', label: 'Ø§Ù„Ø¥Ø¹Ø¯Ø§Ø¯Ø§Øª ÙˆØ§Ù„Ø£Ù…Ø§Ù†', icon: 'settings' },
    { key: 'support', label: 'Ø§Ù„Ø¯Ø¹Ù… Ø§Ù„ÙÙ†ÙŠ', icon: 'headset' },
    { key: 'account_status', label: 'Ø­Ø§Ù„Ø© Ø§Ù„Ø­Ø³Ø§Ø¨', icon: 'shield' },
    { key: 'terms', label: 'Ø§Ù„Ø´Ø±ÙˆØ· ÙˆØ³ÙŠØ§Ø³Ø© Ø§Ù„Ø®ØµÙˆØµÙŠØ©', icon: 'file-text' },
    { key: 'about', label: 'Ø¹Ù† ØªØ·Ø¨ÙŠÙ‚ Ù…Ø³Ø§Ø±', icon: 'info' },
    { key: 'delete_account', label: 'Ø­Ø°Ù Ø§Ù„Ø­Ø³Ø§Ø¨', icon: 'trash' },
];

function formatMemberSince(date) {
    if (!date) return null;
    const d = new Date(date);
    return `${AR_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/**
 * Percentage of visible ratings where the driver was NOT late (research D4).
 * Returns 0 when there are no ratings.
 */
async function computePunctualityRate(rateeId) {
    const total = await Rating.count({ where: { rateeId, isVisible: { [Op.ne]: false } } });
    if (!total) return 0;
    const onTime = await Rating.count({
        where: { rateeId, isVisible: { [Op.ne]: false }, wasLate: false },
    });
    return Math.round((onTime / total) * 100);
}

/** Deterministic badge derivation rules (research D5). */
function deriveBadges({ stats, punctualityRate, totalRatings, vehicle }) {
    const badges = [];
    const avg = Number(stats.avg_rating || 0);
    if (avg >= 4.5 && (stats.completed_trips || 0) >= 10) badges.push('Ø³Ø§Ø¦Ù‚ Ù…Ø­ØªØ±Ù');
    if (punctualityRate >= 90 && totalRatings >= 5) badges.push('Ù…Ù„ØªØ²Ù… Ø¨Ø§Ù„Ù…ÙˆØ§Ø¹ÙŠØ¯');
    if ((stats.no_show_rate || 0) < 5) badges.push('Ù‚ÙŠØ§Ø¯Ø© Ø¢Ù…Ù†Ø©');
    if (avg >= 4.8) badges.push('ØªØ¹Ø§Ù…Ù„ Ù…Ù…ØªØ§Ø²');
    if (vehicle && vehicle.isVerified === true) badges.push('Ù…Ø±ÙƒØ¨Ø© Ù†Ø¸ÙŠÙØ©');
    return badges;
}

function serializeVehicle(vehicle) {
    if (!vehicle) return null;
    return {
        vehicle_id: vehicle.id,
        make: vehicle.manufacturer,
        model: vehicle.model,
        year: vehicle.modelYear ?? null,
        color: vehicle.color ?? null,
        plate_number: vehicle.plateNumber,
        total_seats: vehicle.seats,
        verified: vehicle.isVerified === true,
        vehicle_type: vehicle.vehicleType ?? null,
    };
}

/** Subscription card for GET /api/driver/profile/full (contracts Â§1). */
function buildSubscriptionCard(subscription) {
    if (!subscription) return null;
    const plain = subscription instanceof DriverSubscription
        ? subscription.get({ plain: true })
        : subscription;

    // findCurrentSubscription already filters to status=active & not expired.
    const isActive = plain.status === SUBSCRIPTION_STATUS.ACTIVE
        && (!plain.expiresAt || new Date(plain.expiresAt) > new Date());
    if (!isActive) return null;

    const expiresAt = plain.expiresAt ? new Date(plain.expiresAt) : null;
    const planName = plain.planName ?? null;
    return {
        tier: planName && String(planName).toLowerCase().includes('pro') ? 'pro' : 'free',
        price: Number(plain.planCost || 0),
        currency: 'JOD',
        plan_name: planName,
        expires_at: plain.expiresAt || null,
        days_remaining: expiresAt
            ? Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86400000))
            : null,
        is_active: true,
    };
}

/** Aggregated payload powering GET /api/driver/profile/full (contracts Â§1). */
async function getFullProfile(driverId) {
    const user = await loadDriverUser(driverId);
    await ensureReadable(user);

    const [driverProfile, vehicle, lifetime] = await Promise.all([
        DriverProfile.findOne({ where: { driverId } }),
        Vehicle.findOne({ where: { driverId } }),
        statsService.lifetime(driverId),
    ]);

    let subscription = null;
    try {
        subscription = await balanceService.findCurrentSubscription(driverId);
    } catch (_err) {
        subscription = null;
    }

    const punctualityRate = await computePunctualityRate(driverId);
    const totalRatings = await Rating.count({ where: { rateeId: driverId, isVisible: { [Op.ne]: false } } });

    return {
        driver: {
            id: user.id,
            full_name: user.fullName ?? null,
            display_name: user.displayName ?? null,
            phone: user.phone,
            email: user.email ?? null,
            profile_picture_url: user.avatarUrl ?? null,
            national_id: driverProfile?.nationalID ?? null,
            age: user.age != null ? Number(user.age) : null,
            gender: user.gender ?? null,
            joined_at: user.createdat || user.createdAt || null,
            member_since: formatMemberSince(user.createdat || user.createdAt),
            is_verified: user.isVerified === true,
            verification_status: user.verificationStatus,
        },
        vehicle: serializeVehicle(vehicle),
        subscription: buildSubscriptionCard(
            subscription instanceof DriverSubscription
                ? subscription.get({ plain: true })
                : subscription
        ),
        stats: (() => {
            const s = lifetime.stats || {};
            return {
                total_trips_completed: s.completed_trips ?? 0,
                average_rating: Number(s.avg_rating ?? user.avgRating ?? 0),
                total_ratings: totalRatings,
                punctuality_rate: punctualityRate,
                no_show_rate: s.no_show_rate ?? 0,
                response_rate: s.response_rate ?? null,
                badges: deriveBadges({
                    stats: s,
                    punctualityRate,
                    totalRatings,
                    vehicle,
                }),
            };
        })(),
        menu_items: MENU_ITEMS,
    };
}

/** Account standing overview powering GET /api/driver/account-status. */
async function getAccountStatus(driverId) {
    const user = await loadDriverUser(driverId);
    await ensureReadable(user);

    const now = new Date();
    const activePenalties = await Penalty.findAll({
        where: {
            userId: driverId,
            startsAt: { [Op.lte]: now },
            [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now } }],
        },
        order: [['createdat', 'DESC']],
    });

    const hasDeletionRequest = await deletionRequestService.hasPendingRequest(driverId);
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

module.exports = {
    MENU_ITEMS,
    formatMemberSince,
    computePunctualityRate,
    deriveBadges,
    serializeVehicle,
    buildSubscriptionCard,
    getFullProfile,
    getAccountStatus,
};
export { MENU_ITEMS, formatMemberSince, computePunctualityRate, deriveBadges, serializeVehicle, buildSubscriptionCard, getFullProfile, getAccountStatus };
export default module.exports;