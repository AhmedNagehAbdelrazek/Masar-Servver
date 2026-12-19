// @ts-nocheck
import { Trip, TripLocation, Booking, User } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import realtimeService from './realtimeService';
import realtimeMetrics from './realtimeMetrics';
import notificationService from './notificationService';
import { TRIP_STATUS, BOOKING_STATUS, PICKUP_STATUS } from '../config/constants';
import mapsConfig from '../config/maps';
import { getKey, setKey } from '../config/redis';
import { REDIS_KEYS } from '../utils/redisKeys';
import { haversineM, haversineKm } from './geo';

// spec 013 (O6): tracking-eligible = in_progress ONLY. ongoing no longer opens rooms.
const ACTIVE_TRIP_STATUSES = [TRIP_STATUS.IN_PROGRESS];

function serialize(point) {
  return {
    trip_id: point.tripId,
    driver_lat: Number(point.lat),
    driver_lng: Number(point.lng),
    speed: point.speed !== null && point.speed !== undefined ? Number(point.speed) : null,
    heading: point.heading !== null && point.heading !== undefined ? Number(point.heading) : null,
    status: 'en_route',
    eta_minutes: null,
    timestamp: point.createdat ? point.createdat.toISOString() : new Date().toISOString(),
  };
}

/* geo.haversineKm is used for the straight-line ETA estimate (O9). */

async function assertDriverOfActiveTrip(user, tripId) {
  if (!tripId) throw ApiErrors.validation('TRIP_ID_IS_REQUIRED');
  const trip = await Trip.findByPk(tripId, {
    attributes: ['id', 'driverId', 'status', 'destinationLat', 'destinationLng'],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== user.id) throw ApiErrors.forbidden('ONLY_THE_TRIP_DRIVER_CAN_SHARE_TRACKING');
  if (!ACTIVE_TRIP_STATUSES.includes(trip.status)) {
    throw ApiErrors.conflict('TRACKING_IS_ONLY_AVAILABLE_FOR_ACTIVE_TRIPS');
  }
  return trip;
}

async function updateLocation(user, payload) {
  // : batch and single share one ingester. Cap 60, skip stale/old
  // silently inside batches (offline replay), reject them on single sends.
  const batch = Array.isArray(payload && payload.points) ? payload.points.slice(0, mapsConfig.trackingBatchMaxPoints) : null;
  if (batch) {
    const kept = [];
    for (const p of batch) {
      try {
        kept.push(await ingestPoint(user, { tripId: payload.tripId || payload.trip_id, ...p }));
      } catch (_err) {
        // skip bad/stale points inside a batch
      }
    }
    return { trip_id: payload.tripId || payload.trip_id, received: batch.length, stored: kept.filter(Boolean).length };
  }
  return ingestPoint(user, payload);
}

function pointAgeMs(recordedAt) {
  if (!recordedAt) return 0;
  const t = new Date(recordedAt).getTime();
  if (Number.isNaN(t)) return 0;
  return Date.now() - t;
}

async function ingestPoint(user, payload) {
  const tripId = payload && (payload.tripId || payload.trip_id);
  const { lat, lng, speed, heading } = payload || {};
  if (lat === undefined || lng === undefined) {
    throw ApiErrors.validation('LAT_AND_LNG_ARE_REQUIRED');
  }
  if (Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
    throw ApiErrors.validation('LAT_AND_LNG_MUST_BE_NUMBERS');
  }
  const ageMs = pointAgeMs(payload && (payload.recorded_at || payload.recordedAt));
  if (ageMs > mapsConfig.trackingMaxPointAgeSeconds * 1000) {
    throw ApiErrors.custom('LOCATION_POINT_TOO_OLD', 422, 'LOCATION_POINT_TOO_OLD');
  }

  const trip = await assertDriverOfActiveTrip(user, tripId);

  // persist-before-broadcast (SSOT 8)
  const point = await TripLocation.create({
    tripId,
    driverId: user.id,
    lat,
    lng,
    speed: speed !== undefined ? speed : null,
    heading: heading !== undefined ? heading : null,
    occurrenceDate: (payload && (payload.occurrence_date || payload.occurrenceDate)) || null,
  });

  const speedNum = Number(speed);
  const out = {
    trip_id: tripId,
    driver_lat: Number(lat),
    driver_lng: Number(lng),
    eta_minutes: null,
    status: 'en_route',
    timestamp: point.createdat ? point.createdat.toISOString() : new Date().toISOString(),
  };

  // Next pickup: first confirmed booking still awaiting boarding, in route order.
  const upcoming = await Booking.findAll({
    where: { tripId, status: BOOKING_STATUS.CONFIRMED },
    // fcmToken/locale are required by notificationService.sendToUser so the
    // proximity prompts (driver near pickup / near drop-off) actually push
    // in the passenger's language.
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName', 'phone', 'fcmToken', 'locale'] }],
    order: [['pickupOrder', 'ASC']],
  });
  const pending = upcoming.filter((b) => ![PICKUP_STATUS.PICKED_UP, PICKUP_STATUS.DROPPED_OFF, PICKUP_STATUS.MISSED].includes(b.pickupStatus));
  const next = pending[0] || null;
  if (next && next.pickupLat != null && speedNum > 0) {
    const distKm = haversineKm(Number(lat), Number(lng), Number(next.pickupLat), Number(next.pickupLng));
    out.eta_minutes = Math.max(0, Math.round((distKm / speedNum) * 60));
  } else if (
    trip.destinationLat !== null &&
    trip.destinationLat !== undefined &&
    trip.destinationLng !== null &&
    trip.destinationLng !== undefined &&
    speedNum > 0
  ) {
    const distKm = haversineKm(
      Number(lat),
      Number(lng),
      Number(trip.destinationLat),
      Number(trip.destinationLng)
    );
    out.eta_minutes = Math.max(0, Math.round((distKm / speedNum) * 60));
  }

  realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:update', out);
  realtimeMetrics.recordEvent('tracking:update');
  realtimeMetrics.recordDelivery();

  // Driver guidance + per-passenger filtered ETA + once-per-booking proximity.
  try {
    await fanOut(user, trip, { lat: Number(lat), lng: Number(lng), speed: speedNum }, upcoming, next);
  } catch (err) {
    console.warn('[trackingService] fan-out failed:', err.message);
  }

  return out;
}

// : N small passenger rooms, not one payload per socket — the room
// fan-out stays O(passengers), and each passenger only ever sees their own ETA.
async function fanOut(driver, trip, pos, bookings, next) {
  const pending = (bookings || []).filter(
    (b) => ![PICKUP_STATUS.PICKED_UP, PICKUP_STATUS.DROPPED_OFF, PICKUP_STATUS.MISSED].includes(b.pickupStatus)
  );
  const onboard = (bookings || []).filter(
    (b) => b.pickupStatus === PICKUP_STATUS.PICKED_UP && !b.passengerEndedAt
  );
  const remaining = pending.length;
  if (next && next.passenger) {
    realtimeService.emitToUser(driver.id, 'tracking:next_pickup', {
      trip_id: trip.id,
      booking_id: next.id,
      label: next.pickupLabel || next.pickupPlace || null,
      distance_m: next.pickupLat != null ? Math.round(haversineM(pos.lat, pos.lng, Number(next.pickupLat), Number(next.pickupLng))) : null,
      eta_minutes: null,
      remaining_count: remaining,
    });
  }
  for (const b of pending) {
    if (b.pickupLat == null || b.pickupLng == null || !b.passenger) continue;
    const distM = haversineM(pos.lat, pos.lng, Number(b.pickupLat), Number(b.pickupLng));
    let eta = null;
    if (pos.speed > 0) eta = Math.max(0, Math.round(((distM / 1000) / pos.speed) * 60));
    realtimeService.emitToUser(b.passenger.id, 'tracking:update', {
      trip_id: trip.id,
      driver_lat: pos.lat,
      driver_lng: pos.lng,
      eta_minutes: eta,
      status: 'en_route',
      timestamp: new Date().toISOString(),
    });
    await proximityOnce(trip, b, { distM, etaMinutes: eta });
  }
  // Onboard passengers: watch their drop point (booking drop-off when set,
  // otherwise the trip destination) for the near-dropoff prompt.
  for (const b of onboard) {
    if (!b.passenger) continue;
    const dropLat = b.dropoffLat != null ? Number(b.dropoffLat) : (trip.destinationLat != null ? Number(trip.destinationLat) : null);
    const dropLng = b.dropoffLng != null ? Number(b.dropoffLng) : (trip.destinationLng != null ? Number(trip.destinationLng) : null);
    if (dropLat == null || dropLng == null) continue;
    const dropDistM = haversineM(pos.lat, pos.lng, dropLat, dropLng);
    let dropEta = null;
    if (pos.speed > 0) dropEta = Math.max(0, Math.round(((dropDistM / 1000) / pos.speed) * 60));
    await dropoffProximityOnce(trip, b, { distM: dropDistM, etaMinutes: dropEta });
  }
}

/** Fire at most once per booking per proximity kind, inside the threshold. */
async function fireOncePerBooking(booking, kind, threshold, distM, emit) {
  if (distM > threshold) return false;
  const key = REDIS_KEYS.PROXIMITY(booking.id, kind);
  let seen = null;
  try {
    seen = await getKey(key);
  } catch {
    // redis offline — still notify, just possibly twice
  }
  if (seen) return false;
  try {
    await setKey(key, '1');
  } catch {
    // ignore
  }
  emit();
  return true;
}

function tripRouteLabel(trip) {
  return `${trip.originCity} → ${trip.destinationCity}`;
}

/**
 * Pickup-side proximity for a pending passenger:
 * - existing one-time `tracking:proximity` states (`near` at 1km, `arrived`);
 * - new one-time `tracking:driver_near_pickup` at ~1km telling the passenger
 *   the driver is close and they can confirm that the ride started
 *   (skipped once the passenger already confirmed boarding).
 */
async function proximityOnce(trip, booking, { distM, etaMinutes = null } = {}) {
  const distance = Math.round(distM);

  const nearFired = await fireOncePerBooking(booking, 'near', mapsConfig.proximityNearMeters, distM, () => {
    realtimeService.emitToUser(booking.passenger.id, 'tracking:proximity', {
      trip_id: trip.id,
      booking_id: booking.id,
      state: 'near',
      distance_m: distance,
      eta_minutes: etaMinutes,
    });
  });
  if (nearFired) {
    try {
      await notificationService.sendToUser(booking.passenger, 'DRIVER_NEARBY', {
        channels: ['in_app', 'push'],
        vars: { distance_m: distance },
        data: { trip_id: trip.id, booking_id: booking.id },
      });
    } catch (err) {
      console.warn('[trackingService] proximity notification failed:', err.message);
    }
  }

  const arrivedFired = await fireOncePerBooking(booking, 'arrived', mapsConfig.proximityArrivedMeters, distM, () => {
    realtimeService.emitToUser(booking.passenger.id, 'tracking:proximity', {
      trip_id: trip.id,
      booking_id: booking.id,
      state: 'arrived',
      distance_m: distance,
      eta_minutes: etaMinutes,
    });
  });
  if (arrivedFired) {
    try {
      await notificationService.sendToUser(booking.passenger, 'DRIVER_ARRIVED', {
        channels: ['in_app', 'push'],
        vars: {},
        data: { trip_id: trip.id, booking_id: booking.id },
      });
    } catch (err) {
      console.warn('[trackingService] proximity notification failed:', err.message);
    }
  }

  // Driver within ~1km and the passenger has not confirmed boarding yet:
  // prompt them to confirm the ride start.
  if (booking.passengerStartedAt) return;
  const startFired = await fireOncePerBooking(booking, 'start_ready', mapsConfig.proximityNearMeters, distM, () => {
    realtimeService.emitToUser(booking.passenger.id, 'tracking:driver_near_pickup', {
      trip_id: trip.id,
      booking_id: booking.id,
      distance_m: distance,
      eta_minutes: etaMinutes,
      action: 'confirm_ride_start',
      screen: 'booking_details',
      timestamp: Date.now(),
    });
  });
  if (startFired) {
    try {
      await notificationService.sendToUser(booking.passenger, 'DRIVER_NEARBY_CONFIRM_START', {
        channels: ['in_app', 'push'],
        vars: { distance_m: distance, route: tripRouteLabel(trip) },
        data: {
          trip_id: trip.id,
          booking_id: booking.id,
          action: 'confirm_ride_start',
          screen: 'booking_details',
        },
      });
    } catch (err) {
      console.warn('[trackingService] proximity notification failed:', err.message);
    }
  }
}

/**
 * Drop-side proximity for an onboard passenger: one-time
 * `tracking:near_dropoff` when the driver is close to the passenger's drop
 * point, telling them they can confirm that the ride ended.
 */
async function dropoffProximityOnce(trip, booking, { distM, etaMinutes = null } = {}) {
  const distance = Math.round(distM);
  const fired = await fireOncePerBooking(booking, 'near_dropoff', mapsConfig.proximityDropoffMeters, distM, () => {
    realtimeService.emitToUser(booking.passenger.id, 'tracking:near_dropoff', {
      trip_id: trip.id,
      booking_id: booking.id,
      distance_m: distance,
      eta_minutes: etaMinutes,
      action: 'confirm_ride_end',
      screen: 'booking_details',
      timestamp: Date.now(),
    });
  });
  if (fired) {
    try {
      await notificationService.sendToUser(booking.passenger, 'NEAR_DROPOFF', {
        channels: ['in_app', 'push'],
        vars: { distance_m: distance, route: tripRouteLabel(trip) },
        data: {
          trip_id: trip.id,
          booking_id: booking.id,
          action: 'confirm_ride_end',
          screen: 'booking_details',
        },
      });
    } catch (err) {
      console.warn('[trackingService] proximity notification failed:', err.message);
    }
  }
}

async function startTracking(user, tripId) {
  await assertDriverOfActiveTrip(user, tripId);
  const out = {
    trip_id: tripId,
    driver_lat: null,
    driver_lng: null,
    eta_minutes: null,
    status: 'en_route',
    timestamp: new Date().toISOString(),
  };
  realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:update', out);
  realtimeMetrics.recordEvent('tracking:start');
  return out;
}

async function stopTracking(user, tripId) {
  await assertDriverOfActiveTrip(user, tripId);
  const out = {
    trip_id: tripId,
    driver_lat: null,
    driver_lng: null,
    eta_minutes: null,
    status: 'stopped',
    timestamp: new Date().toISOString(),
  };
  realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:update', out);
  realtimeMetrics.recordEvent('tracking:stop');
  return out;
}

async function assertTripMember(user, tripId) {
  const member = await realtimeService.isTripMember(user, tripId);
  if (!member) throw ApiErrors.forbidden('YOU_ARE_NOT_A_MEMBER_OF_THIS_TRIP');
}

async function getLatest(user, tripId) {
  if (!tripId) throw ApiErrors.validation('TRIP_ID_IS_REQUIRED');
  await assertTripMember(user, tripId);
  const point = await TripLocation.findOne({
    where: { tripId },
    order: [['createdat', 'DESC']],
  });
  return point ? serialize(point) : null;
}

async function getHistory(user, tripId, { limit = 50, occurrenceDate = null } = {}) {
  if (!tripId) throw ApiErrors.validation('TRIP_ID_IS_REQUIRED');
  await assertTripMember(user, tripId);
  const n = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
  const where = { tripId };
  if (occurrenceDate) where.occurrenceDate = occurrenceDate;
  const rows = await TripLocation.findAll({
    where,
    order: [['createdat', 'DESC']],
    limit: n,
  });
  return rows.map(serialize).reverse();
}

module.exports = {
  updateLocation,
  startTracking,
  stopTracking,
  getLatest,
  getHistory,
  ACTIVE_TRIP_STATUSES,
};
export { updateLocation, startTracking, stopTracking, getLatest, getHistory, ACTIVE_TRIP_STATUSES };
export default module.exports;