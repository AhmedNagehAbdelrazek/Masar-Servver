// @ts-nocheck
import { Op } from 'sequelize';
import { ApiErrors } from '../utils/ApiError';
import { ensureOperational, loadOperationalUser } from '../utils/userAccess';
import { hasTripDeparted, canRateBooking, buildTodayTripsWhere, parseQueryBoolean } from '../utils/tripSchedule';
import { maskPhone } from '../utils/masking';
import { TRIP_STATUS, GENDER_PREFERENCE, BOOKING_STATUS, FREE_OFFER_TYPE, PENALTY_TYPES, PENALTY_CATEGORY, PENALTY_SEVERITY, CANCELLATION_ESCALATION, TRIP_DURATION_HOURS, SEAT_TYPE, REQUEST_OFFER_STATUS, PICKUP_STATUS } from '../config/constants';
import commissionService from './commissionService';
import notificationService from './notificationService';
import realtimeService from './realtimeService';
import routeService from './routeService';
import mapsConfig from '../config/maps';
import { releaseSeatLock, checkSeatLock } from '../utils/seatLock';
import homeService from './homeService';
import { seatNumbersFor } from '../utils/seatSerializer';
import auditService from './auditService';
import * as tripEventService from './tripEventService';
import {
  parseTimezoneAware,
  parseJordanDateOnly,
  parseJordanDateOrInstant,
  parseJordanDayStart,
  jordanDateOnly,
  jordanMinutesOfDay,
  jordanWeekday,
  jordanStartOfToday,
  jordanDateString,
} from '../utils/time';
import { hasFreeTripsOffer, freeTripsLimit } from '../utils/freeTrips';
import searchConfig from '../config/search';
import { matchTrip } from '../utils/tripSearchMatcher';
import { Trip, TripSeat, TripStop, TripAttribute, Vehicle, User, Booking, DriverSubscription, SubscriptionPlan, Penalty, RequestOffer } from '../Models';

function rideRouteLabel(trip) {
  return `${trip.originCity} â†’ ${trip.destinationCity}`;
}

function rideInfoForBooking(booking, tripStatus = null) {
  const boarded = Boolean(booking.passengerStartedAt)
    || [PICKUP_STATUS.PICKED_UP, PICKUP_STATUS.DROPPED_OFF].includes(booking.pickupStatus);
  const rideStatus = booking.passengerEndedAt
    ? 'completed'
    : booking.status === BOOKING_STATUS.NO_SHOW
      ? 'no_show'
      : boarded
        ? tripStatus === TRIP_STATUS.COMPLETED
          ? 'awaiting_end'
          : 'in_progress'
        : 'not_started';
  const rateable = canRateBooking(booking, tripStatus);
  return {
    ride_status: rideStatus,
    passenger_started_at: booking.passengerStartedAt || null,
    passenger_ended_at: booking.passengerEndedAt || null,
    driver_confirmed_at: booking.driverConfirmedAt || null,
    driver_confirmed_on_trip: booking.driverConfirmedOnTrip ?? null,
    // Rating unlocks for both sides once the trip starts (matches ratingService).
    passenger_can_rate: rateable,
    driver_can_rate: rateable,
  };
}

/** Ask passengers who have not self-confirmed boarding to tap â€œstart rideâ€. */
async function promptPassengersToStartRide(trip) {
  const bookings = await Booking.findAll({
    where: { tripId: trip.id, status: BOOKING_STATUS.CONFIRMED },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'phone', 'fcmToken', 'locale'] }],
  });
  let sent = 0;
  for (const booking of bookings) {
    if (!booking.passenger || booking.passengerStartedAt) continue;
    try {
      await notificationService.sendToUser(booking.passenger, 'PASSENGER_RIDE_START_PROMPT', {
        channels: ['push', 'in_app'],
        vars: { route: rideRouteLabel(trip) },
        data: {
          trip_id: trip.id,
          booking_id: booking.id,
          action: 'confirm_ride_start',
          screen: 'booking_details',
        },
      });
      sent += 1;
    } catch (err) {
      console.warn('[tripService] ride-start prompt failed:', err.message);
    }
  }
  return sent;
}

/** Ask a boarded passenger who has not self-confirmed the end to tap â€œend rideâ€. */
async function promptPassengerToEndRide(booking, trip) {
  if (!booking.passenger || !booking.passengerStartedAt || booking.passengerEndedAt) return false;
  try {
    await notificationService.sendToUser(booking.passenger, 'PASSENGER_RIDE_END_PROMPT', {
      channels: ['push', 'in_app'],
      vars: { route: rideRouteLabel(trip) },
      data: {
        trip_id: trip.id,
        booking_id: booking.id,
        action: 'confirm_ride_end',
        screen: 'booking_details',
      },
    });
    return true;
  } catch (err) {
    console.warn('[tripService] ride-end prompt failed:', err.message);
    return false;
  }
}

/** Ask the driver to confirm which passengers were actually on the trip. */
async function promptDriverToConfirmPassengers(trip) {
  try {
    const driver = await User.findByPk(trip.driverId, {
      attributes: ['id', 'phone', 'fcmToken', 'locale'],
    });
    if (!driver) return false;
    await notificationService.sendToUser(driver, 'DRIVER_CONFIRM_PASSENGERS', {
      channels: ['push', 'in_app'],
      vars: { route: rideRouteLabel(trip) },
      data: {
        trip_id: trip.id,
        action: 'confirm_passengers',
        screen: 'trip_details',
      },
    });
    return true;
  } catch (err) {
    console.warn('[tripService] driver passenger-confirmation prompt failed:', err.message);
    return false;
  }
}

/**
 * Map trip id -> ride request ids whose ride materialized a booking on it.
 * The RequestOffer row is the link between a ride request and a trip/booking;
 * a trip is considered "requested" when at least one accepted offer on it has
 * a booking (direct accept and attach-offer flow both satisfy this).
 */
async function rideRequestIdsByTrip(tripIds) {
  const ids = [...new Set((tripIds || []).filter(Boolean))];
  if (ids.length === 0) return new Map();

  const offers = await RequestOffer.findAll({
    where: {
      tripId: { [Op.in]: ids },
      status: REQUEST_OFFER_STATUS.ACCEPTED,
      bookingId: { [Op.ne]: null },
    },
    attributes: ['tripId', 'requestId'],
    raw: true,
  });

  const byTrip = new Map();
  for (const offer of offers) {
    if (!offer.tripId || !offer.requestId) continue;
    const requestIds = byTrip.get(offer.tripId) || [];
    if (!requestIds.includes(offer.requestId)) requestIds.push(offer.requestId);
    byTrip.set(offer.tripId, requestIds);
  }
  return byTrip;
}

function withRideRequestOrigin(trip, requestIds = []) {
  const json = typeof trip.toJSON === 'function' ? trip.toJSON() : trip;
  return {
    ...json,
    is_requested_trip: requestIds.length > 0,
    ride_request_ids: requestIds,
  };
}

function parseSearchPoint(lat, lng, field) {
  const missing = (value) => value === null || value === undefined || value === '';
  if (missing(lat) && missing(lng)) return null;
  if (missing(lat) || missing(lng)) {
    throw ApiErrors.validation('LAT_AND_LNG_ARE_REQUIRED', [
      { field: `${field}_lat`, message: 'LAT_AND_LNG_ARE_REQUIRED', value: lat },
      { field: `${field}_lng`, message: 'LAT_AND_LNG_ARE_REQUIRED', value: lng },
    ]);
  }
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw ApiErrors.validation('INVALID_COORDINATES', [
      { field: `${field}_lat`, message: 'INVALID_COORDINATES', value: lat },
      { field: `${field}_lng`, message: 'INVALID_COORDINATES', value: lng },
    ]);
  }
  return { lat: a, lng: b };
}

function clampRadius(value, fallback, max) {
  const n = value === null || value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(100, Math.min(Math.round(n), max));
}

function resolveBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase());
}

function anchorToJson(anchor) {
  return {
    kind: anchor.kind,
    distance_m: anchor.distanceM !== null ? Math.round(anchor.distanceM) : null,
    along_route_m: anchor.alongM !== null ? Math.round(anchor.alongM) : null,
    lat: anchor.lat,
    lng: anchor.lng,
    ...(anchor.stopId ? { stop_id: anchor.stopId } : {}),
    ...(anchor.stopName ? { stop_name: anchor.stopName } : {}),
  };
}

function matchToJson(match) {
  return {
    origin: anchorToJson(match.origin),
    destination: anchorToJson(match.destination),
    score: match.score,
  };
}

/**
 * Trip ids whose stop city matches the text search. Kept as a separate query
 * so the main Trip.findAll does not duplicate rows through a joined hasMany.
 */
async function stopTripIdsForCity(city, role) {
  const stopTypes = role === 'pickup' ? ['pickup', 'both'] : ['dropoff', 'both'];
  const like = String(city).replace(/[\\%_]/g, '\\$&');
  const rows = await TripStop.findAll({
    where: {
      city: { [Op.iLike]: like },
      [Op.or]: [{ stopType: { [Op.in]: stopTypes } }, { stopType: { [Op.is]: null } }],
    },
    attributes: ['tripId'],
    raw: true,
  });
  return [...new Set(rows.map((row) => row.tripId))];
}

/**
 * US3 minimum-balance gate. Rejects with NO_ACTIVE_PLAN when the driver has
 * no active plan, or INSUFFICIENT_BALANCE when the total balance cannot
 * cover the commission for one seat.
 */
async function hasRemainingFreeTrips(driverId) {
  const now = new Date();
  const subscription = await DriverSubscription.findOne({
    where: {
      driverId,
      status: 'active',
      expiresAt: { [Op.gt]: now },
    },
    include: [{
      model: SubscriptionPlan,
      as: 'plan',
      attributes: ['id', 'isFree'],
    }],
  });
  if (!subscription || !hasFreeTripsOffer(subscription)) return false;
  if (!subscription.plan || !subscription.plan.isFree) return false;
  const used = Number(subscription.freeTripsUsed) || 0;
  return used < freeTripsLimit(subscription);
}

async function assertCanPublish(driverId, farePerSeat) {
  const { current, minimum, totalBalance } = await commissionService.getGatingSnapshot(
    driverId,
    farePerSeat
  );
  if (!current) {
    throw ApiErrors.custom('YOU_NEED_AN_ACTIVE_PLAN_TO_PUBLISH_TRIPS', 422, 'NO_ACTIVE_PLAN');
  }
  // Free-trip allowance covers publishing without needing a pre-funded balance.
  if (await hasRemainingFreeTrips(driverId)) {
    return { minimum, totalBalance, freeTrips: true };
  }
  if (totalBalance < minimum) {
    throw ApiErrors.custom(
      'INSUFFICIENT_BALANCE_TO_PUBLISH_TRIP',
      422,
      'INSUFFICIENT_BALANCE',
      null,
      { minimum: minimum.toFixed(2), balance: totalBalance.toFixed(2) }
    );
  }
  return { minimum, totalBalance };
}

/**
 * Free-trips gate. If the driver's current active subscription has a free
 * trips offer (snapshots from signup), check that the driver has not
 * exhausted the allowed count. When free trips are exhausted, the driver
 * is still allowed to publish if they have an active paid subscription.
 */
async function assertFreeTripsAvailable(driverId) {
  const now = new Date();

  // Find the driver's current active subscription (free plan has queue priority).
  const subscription = await DriverSubscription.findOne({
    where: {
      driverId,
      status: 'active',
      expiresAt: { [Op.gt]: now },
    },
    include: [{
      model: SubscriptionPlan,
      as: 'plan',
      attributes: ['id', 'isFree'],
    }],
  });

  // No active subscription â€” nothing to block here.
  if (!subscription) return;

  // Use the snapshot from the subscription, not the current plan.
  const freeOffer = subscription.freeOffer;
  if (!freeOffer) return;
  if (freeOffer.type !== FREE_OFFER_TYPE.TRIPS) return;

  // Only block if this is a free plan subscription.
  if (!subscription.plan || !subscription.plan.isFree) return;

  const limit = freeTripsLimit(subscription);
  const used = Number(subscription.freeTripsUsed) || 0;

  if (used < limit) return;

  // Free trips exhausted. Check if the driver has an active paid subscription.
  const paidSub = await DriverSubscription.findOne({
    where: {
      driverId,
      status: 'active',
      expiresAt: { [Op.gt]: now },
    },
    include: [{
      model: SubscriptionPlan,
      as: 'plan',
      where: { isFree: false },
      attributes: ['id'],
    }],
  });

  if (paidSub) return;

  throw ApiErrors.custom(
    'FREE_TRIPS_EXHAUSTED_PUBLISHING',
    422,
    'FREE_TRIPS_EXHAUSTED',
    null,
    { limit }
  );
}

/**
 * Driver overlap guard. A driver cannot have two active trips whose time
 * windows overlap. Each trip occupies [departure, departure + TRIP_DURATION_HOURS).
 * Windows are half-open, so a trip starting exactly when another ends is allowed
 * (e.g. 05:00 + 2h blocks until 07:00, and a 07:00 trip is fine).
 *
 * Covers one-off and recurring trips in both directions:
 * - one-off vs one-off: direct window overlap.
 * - one-off vs recurring series: the one-off date falls inside the series range,
 *   on a series weekday, with an overlapping time-of-day.
 * - recurring vs recurring: the series ranges intersect on a shared weekday
 *   with an overlapping time-of-day.
 */
const BLOCKING_TRIP_STATUSES = [
  TRIP_STATUS.PUBLISHED,
  TRIP_STATUS.FULL,
  TRIP_STATUS.IN_PROGRESS,
  TRIP_STATUS.ONGOING,
];

function tripWindowEnd(start) {
  return new Date(new Date(start).getTime() + TRIP_DURATION_HOURS * 60 * 60 * 1000);
}

function windowsOverlap(aStart, aEnd, bStart, bEnd) {
  return new Date(aStart).getTime() < new Date(bEnd).getTime()
    && new Date(bStart).getTime() < new Date(aEnd).getTime();
}

function dateOnly(d) {
  // Jordan calendar day (midnight Asia/Amman) â€” never server-local.
  return jordanDateOnly(d);
}

function minutesOfDay(d) {
  // Wall-clock minutes in Jordan for time-of-day comparisons.
  return jordanMinutesOfDay(d);
}

function timeWindowsOverlap(aStartMin, bStartMin) {
  const durationMin = TRIP_DURATION_HOURS * 60;
  return aStartMin < bStartMin + durationMin && bStartMin < aStartMin + durationMin;
}

// True when a shared weekday actually occurs inside [rangeStart, rangeEnd]
// (rangeEnd null = open-ended, always true). Exact for weekly recurrence.
function sharedWeekdayOccurs(rangeStart, rangeEnd, weekdays) {
  if (!weekdays || weekdays.length === 0) return false;
  if (!rangeEnd) return true;
  const start = dateOnly(rangeStart);
  const end = dateOnly(rangeEnd);
  if (start > end) return false;
  const spanDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
  if (spanDays >= 6) return true;
  const cursor = new Date(start);
  for (let i = 0; i <= spanDays; i++) {
    if (weekdays.includes(jordanWeekday(cursor))) return true;
    cursor.setDate(cursor.getDate() + 1);
  }
  return false;
}

function oneOffOverlapsSeries(oneOffStart, oneOffEnd, series) {
  const first = dateOnly(series.departureTime);
  const day = dateOnly(oneOffStart);
  if (day < first) return false;
  if (series.recurrenceEndDate && day > dateOnly(series.recurrenceEndDate)) return false;
  if (!sharedWeekdayOccurs(day, day, series.recurrenceDays || [])) return false;
  return timeWindowsOverlap(minutesOfDay(oneOffStart), minutesOfDay(series.departureTime));
}

function seriesOverlapSeries(a, b) {
  const aFirst = dateOnly(a.departureTime);
  const bFirst = dateOnly(b.departureTime);
  const rangeStart = aFirst > bFirst ? aFirst : bFirst;
  const aEnd = a.recurrenceEndDate ? dateOnly(a.recurrenceEndDate) : null;
  const bEnd = b.recurrenceEndDate ? dateOnly(b.recurrenceEndDate) : null;
  const rangeEnd = aEnd && bEnd ? (aEnd < bEnd ? aEnd : bEnd) : (aEnd || bEnd);
  const shared = (a.recurrenceDays || []).filter((d) => (b.recurrenceDays || []).includes(d));
  if (!sharedWeekdayOccurs(rangeStart, rangeEnd, shared)) return false;
  return timeWindowsOverlap(minutesOfDay(a.departureTime), minutesOfDay(b.departureTime));
}

async function assertNoOverlappingTrip(driverId, { departureTime, isRecurring, recurrenceDays, recurrenceEndDate, excludeTripId = null }) {
  const where = { driverId, status: BLOCKING_TRIP_STATUSES };
  if (excludeTripId) where.id = { [Op.ne]: excludeTripId };
  const existing = await Trip.findAll({
    where,
    attributes: ['id', 'departureTime', 'isRecurring', 'recurrenceDays', 'recurrenceEndDate', 'status'],
  });
  if (existing.length === 0) return;

  const newStart = new Date(departureTime);
  const newEnd = tripWindowEnd(newStart);
  const candidate = {
    departureTime: newStart,
    recurrenceDays: isRecurring ? (recurrenceDays || []) : null,
    recurrenceEndDate: isRecurring ? parseJordanDateOrInstant(recurrenceEndDate) : null,
  };

  for (const t of existing) {
    const curStart = new Date(t.departureTime);
    const curEnd = tripWindowEnd(curStart);
    let overlap = false;
    if (!t.isRecurring && !isRecurring) {
      overlap = windowsOverlap(newStart, newEnd, curStart, curEnd);
    } else if (t.isRecurring && !isRecurring) {
      overlap = oneOffOverlapsSeries(newStart, newEnd, t);
    } else if (!t.isRecurring && isRecurring) {
      overlap = oneOffOverlapsSeries(curStart, curEnd, candidate);
    } else {
      overlap = seriesOverlapSeries(candidate, t);
    }
    if (overlap) {
      throw ApiErrors.custom(
        'DRIVER_ALREADY_HAS_A_TRIP_IN_THIS_TIME_SLOT',
        409,
        'TRIP_TIME_OVERLAP',
        null,
        { conflicting_trip_id: t.id, conflicting_departure_time: t.departureTime }
      );
    }
  }
}

/**
 * Create a new trip with seats, waypoints, and recurrence
 */
const createTrip = async (driverId, data) => {
  // Verify driver exists and is verified
  const driver = await User.findByPk(driverId);
  if (!driver) throw ApiErrors.notFound('USER_NOT_FOUND');
  if (driver.role !== 'driver') throw ApiErrors.forbidden('ONLY_DRIVERS_CAN_CREATE_TRIPS');
  if (!driver.isVerified) throw ApiErrors.forbidden('DRIVER_NOT_VERIFIED');
  // Moderation gate: a suspended/banned driver cannot publish trips
  // (client report: a temp-stopped driver could still publish). Read
  // access stays available via ensureReadable-style endpoints.
  await ensureOperational(driver);

  // Fetch driver's vehicle (each driver has exactly one vehicle)
  const vehicle = await Vehicle.findOne({ where: { driverId } });
  if (!vehicle) throw ApiErrors.forbidden('DRIVER_HAS_NO_REGISTERED_VEHICLE');
  if (!vehicle.isVerified) throw ApiErrors.forbidden('DRIVER_VEHICLE_IS_NOT_VERIFIED');

  // Validate seat configuration matches vehicle
  if (data.seats.length !== vehicle.seats) {
    throw ApiErrors.validation('SEAT_COUNT_DOES_NOT_MATCH_VEHICLE_TOTAL_SEATS');
  }

  // Validate seat numbers are sequential 1 to N
  const seatNumbers = data.seats.map((s) => s.seat_number).sort((a, b) => a - b);
  const expectedNumbers = Array.from({ length: vehicle.seats }, (_, i) => i + 1);
  if (JSON.stringify(seatNumbers) !== JSON.stringify(expectedNumbers)) {
    throw ApiErrors.validation('SEAT_NUMBERS_MUST_BE_SEQUENTIAL_FROM_1_TO_TOTAL_SEATS');
  }

  // Validate at least one available seat
  const availableSeats = data.seats.filter((s) => s.type === 'available');
  if (availableSeats.length === 0) {
    throw ApiErrors.validation('AT_LEAST_ONE_SEAT_MUST_BE_AVAILABLE');
  }

  // Validate exactly one driver seat
  const driverSeats = data.seats.filter((s) => s.type === 'driver');
  if (driverSeats.length !== 1) {
    throw ApiErrors.validation('EXACTLY_ONE_SEAT_MUST_BE_MARKED_AS_DRIVER');
  }

  // Departure is a single timezone-aware ISO-8601 instant
  // (e.g. 2026-09-15T06:00:00+03:00). Naive datetimes are rejected.
  const departureDateTime = parseTimezoneAware(data.departure_time);
  if (departureDateTime <= new Date()) {
    throw ApiErrors.validation('DEPARTURE_TIME_MUST_BE_IN_THE_FUTURE');
  }

  // Validate recurrence
  const isRecurring = data.type_of_trip === 'repeated';
  if (isRecurring && (!data.repeated_days || data.repeated_days.length === 0)) {
    throw ApiErrors.validation('REPEATED_DAYS_ARE_REQUIRED_FOR_RECURRING_TRIPS');
  }
  if (isRecurring && !data.repeated_end_date) {
    throw ApiErrors.validation('END_DATE_IS_REQUIRED_FOR_RECURRING_TRIPS');
  }
  if (isRecurring) {
    const endDate = parseJordanDateOnly(data.repeated_end_date);
    if (endDate <= departureDateTime) {
      throw ApiErrors.validation('END_DATE_MUST_BE_AFTER_DEPARTURE_DATE');
    }
  }

  // Overlap guard: the driver cannot have another active trip in this window.
  await assertNoOverlappingTrip(driverId, {
    departureTime: departureDateTime,
    isRecurring,
    recurrenceDays: isRecurring ? data.repeated_days : null,
    recurrenceEndDate: isRecurring ? data.repeated_end_date : null,
  });

  // Free-trips gate: block if the driver exhausted their free trip allowance.
  await assertFreeTripsAvailable(driverId);

  // US3: minimum-balance gate before publishing.
  await assertCanPublish(driverId, data.fare_per_seat);

  // Create trip
  const trip = await Trip.create({
    driverId,
    vehicleId: vehicle.id,
    originCity: data.origin_city,
    originArea: data.origin_area || null,
    originLat: data.origin_lat || null,
    originLng: data.origin_lng || null,
    destinationCity: data.destination_city,
    destinationArea: data.destination_area || null,
    destinationLat: data.destination_lat || null,
    destinationLng: data.destination_lng || null,
    departureTime: departureDateTime,
    totalSeats: vehicle.seats,
    availableSeats: availableSeats.length,
    farePerSeat: data.fare_per_seat,
    totalProfit: Number(data.fare_per_seat) * availableSeats.length,
    isRecurring,
    recurrenceDays: isRecurring ? data.repeated_days : null,
    recurrenceEndDate: isRecurring ? parseJordanDateOnly(data.repeated_end_date) : null,
    genderPreference: data.allowed_type || GENDER_PREFERENCE.ALL,
    driverInstructions: data.instructions || null,
    additionalInstructions: data.additional_instructions || null,
    status: TRIP_STATUS.PUBLISHED,
  });

  // Create seat configurations. wasAvailable freezes the driver's
  // designation so a booked seat still reads back as originally available.
  const seatRecords = data.seats.map((s) => ({
    tripId: trip.id,
    seatNumber: s.seat_number,
    seatType: s.type,
    wasAvailable: s.type === SEAT_TYPE.AVAILABLE,
  }));
  await TripSeat.bulkCreate(seatRecords);

  // Create stops / waypoints including dedicated pickup and dropoff points (each with name + lat/lng)
  const buildStopRecord = (src, fallbackOrder, fallbackType) => {
    const name = src.stop_name || src.name || src.city || null;
    const city = src.city || src.stop_name || src.name || null;
    const address = src.address || null;
    const latRaw = src.lat ?? src.stop_lat ?? src.latitude ?? null;
    const lngRaw = src.lng ?? src.stop_lng ?? src.longitude ?? null;
    const stopOrder = src.stop_order != null ? Number(src.stop_order) : fallbackOrder;
    const stopType = src.stop_type || fallbackType || 'both';
    return {
      tripId: trip.id,
      stopOrder,
      stopName: name ? String(name).trim() : null,
      city: city ? String(city).trim() : null,
      address: address ? String(address).trim() : null,
      // legacy lat/lng columns (used by bookingService fallback)
      lat: latRaw != null ? String(latRaw) : null,
      lng: lngRaw != null ? String(lngRaw) : null,
      stopLat: latRaw != null ? String(latRaw) : null,
      stopLng: lngRaw != null ? String(lngRaw) : null,
      stopType,
    };
  };

  let stopRecords = [];
  // Prefer explicit stops array if provided (full control)
  if (data.stops && Array.isArray(data.stops) && data.stops.length > 0) {
    stopRecords = data.stops.map((s, idx) => buildStopRecord(s, idx + 1, s.stop_type || 'both'));
  } else {
    let order = 1;
    const pickupSrc = data.pickup_point || data.pickup || data.pickup_location || null;
    if (pickupSrc && typeof pickupSrc === 'object') {
      stopRecords.push(buildStopRecord(pickupSrc, order++, 'pickup'));
    }
    if (data.waypoints && Array.isArray(data.waypoints) && data.waypoints.length > 0) {
      for (const w of data.waypoints) {
        const hasAny = w.stop_name || w.name || w.stop_lat || w.lat || w.stop_lng || w.lng || w.city;
        if (!hasAny) continue;
        stopRecords.push(buildStopRecord(w, order++, w.stop_type || 'both'));
      }
    }
    const dropoffSrc = data.dropoff_point || data.dropoff || data.dropoff_location || data.drop_off_point || null;
    if (dropoffSrc && typeof dropoffSrc === 'object') {
      stopRecords.push(buildStopRecord(dropoffSrc, order++, 'dropoff'));
    }
  }

  if (stopRecords.length > 0) {
    // Ensure stopOrder is sequential and unique
    stopRecords.forEach((r, idx) => { if (!r.stopOrder) r.stopOrder = idx + 1; });
    stopRecords.sort((a, b) => a.stopOrder - b.stopOrder);
    stopRecords.forEach((r, idx) => { r.stopOrder = idx + 1; });
    await TripStop.bulkCreate(stopRecords);
  }

  // spec 013: best-effort route compute â€” failure marks route_status=failed and
  // never blocks publish (O8). computeTripRoute never throws for provider errors.
  try {
    await routeService.computeTripRoute(trip.id);
  } catch (err) {
    console.warn('[tripService] route compute failed:', err.message);
  }

  trackTripMutation({
    action: 'trip.created',
    driverId,
    tripId: trip.id,
    payload: {
      status: trip.status,
      origin_city: trip.originCity,
      destination_city: trip.destinationCity,
      departure_time: trip.departureTime,
      fare_per_seat: trip.farePerSeat,
      total_seats: trip.totalSeats,
      available_seats: trip.availableSeats,
    },
  });

  await tripEventService.record({
    tripId: trip.id,
    eventType: 'trip.created',
    toStatus: trip.status,
    actorId: driverId,
    actorRole: 'driver',
    details: {
      origin: trip.originCity,
      destination: trip.destinationCity,
      departure_time: trip.departureTime,
      total_seats: Number(trip.totalSeats),
      available_seats: Number(trip.availableSeats),
      seat_price: Number(trip.farePerSeat),
      driver_name: driver.fullName || null,
    },
  });

  return {
    trip_id: trip.id,
    status: trip.status,
    total_seats: trip.totalSeats,
    available_seats: trip.availableSeats,
    estimated_earnings: trip.availableSeats * trip.farePerSeat,
    total_profit: Number(trip.totalProfit),
    message: 'TRIP_PUBLISHED_SUCCESSFULLY',
  };
};

/**
 * Audit a driver trip mutation with the trip as the resource.
 */
function trackTripMutation({ action, driverId, tripId, payload = {} }) {
  auditService.track({
    action,
    resourceType: 'trip',
    resourceId: tripId,
    actorId: driverId,
    actorType: 'driver',
    payload,
  });
}

/**
 * Get trip by ID with full details: driver profile, vehicle, waypoints,
 * attributes, and confirmed passengers with their profiles and booking info.
 * `_participantIds` lets the controller gate access to driver + confirmed
 * passengers + admins.
 */
const getTripById = async (tripId) => {
  // Reads return the current state: close out the trip first when it already
  // aged past the lifecycle cutoff. Lazy-required to avoid a module cycle
  // (tripExpiryService -> tripService).
  try {
    const { refreshStaleTrips } = require('./tripExpiryService');
    await refreshStaleTrips([tripId]);
  } catch (err) {
    console.warn('[tripService] expiry sweep failed:', err.message);
  }
  const trip = await Trip.findByPk(tripId, {
    include: [
      {
        model: User,
        as: 'driver',
        attributes: ['id', 'fullName', 'phone', 'avgRating', 'avatarUrl'],
      },
      {
        model: Vehicle,
        as: 'vehicle',
        attributes: ['id', 'manufacturer', 'model', 'modelYear', 'plateNumber', 'color', 'seats'],
      },
      { model: TripSeat, as: 'seats' },
      { model: TripStop, as: 'stops' },
      { model: TripAttribute, as: 'attributes' },
      {
        model: Booking,
        as: 'bookings',
        required: false,
        include: [
          {
            model: User,
            as: 'passenger',
            attributes: ['id', 'fullName', 'phone', 'avgRating', 'avatarUrl'],
          },
        ],
      },
    ],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');

  const data = trip.toJSON();
  const confirmedBookings = data.bookings || [];

  data.trip = {
    trip_id: data.id,
    driver: data.driver
      ? {
          id: data.driver.id,
          full_name: data.driver.fullName,
          phone: data.driver.phone,
          rating: Number(data.driver.avgRating) || 0,
          profile_picture_url: data.driver.avatarUrl,
        }
      : null,
    vehicle: data.vehicle
      ? {
          vehicle_id: data.vehicle.id,
          make_model: `${data.vehicle.manufacturer} ${data.vehicle.model}`,
          year: data.vehicle.modelYear,
          plate_number: data.vehicle.plateNumber,
          color: data.vehicle.color,
          total_seats: data.vehicle.seats,
        }
      : null,
    origin: {
      city: data.originCity,
      area: data.originArea,
      address: data.originAddress,
      lat: data.originLat ? Number(data.originLat) : null,
      lng: data.originLng ? Number(data.originLng) : null,
    },
    destination: {
      city: data.destinationCity,
      area: data.destinationArea,
      address: data.destinationAddress,
      lat: data.destinationLat ? Number(data.destinationLat) : null,
      lng: data.destinationLng ? Number(data.destinationLng) : null,
    },
    departure_time: data.departureTime,
    fare_per_seat: Number(data.farePerSeat),
    total_profit: Number(data.totalProfit) || 0,
    currency: data.currency || 'JOD',
    total_seats: data.totalSeats,
    available_seats: data.availableSeats,
    status: data.status,
    abandoned_at: data.abandonedAt,
    abandon_reason: data.abandonReason,
    is_recurring: data.isRecurring,
    recurrence_days: data.recurrenceDays,
    recurrence_end_date: data.recurrenceEndDate,
    gender_preference: data.genderPreference,
    attributes: (data.attributes || []).map((a) => ({
      key: a.attrKey,
      value: a.attrValue === 'true',
    })),
    waypoints: (data.stops || []).map((s) => ({
      stop_name: s.stopName,
      stop_lat: s.stopLat ? Number(s.stopLat) : null,
      stop_lng: s.stopLng ? Number(s.stopLng) : null,
    })),
    stops: (data.stops || []).map((s) => ({
      id: s.id,
      stop_order: s.stopOrder,
      stop_name: s.stopName,
      city: s.city,
      address: s.address,
      stop_type: s.stopType,
      stop_lat: s.stopLat ? Number(s.stopLat) : null,
      stop_lng: s.stopLng ? Number(s.stopLng) : null,
    })),
    start_point: {
      city: data.originCity,
      area: data.originArea,
      address: data.originAddress,
      lat: data.originLat ? Number(data.originLat) : null,
      lng: data.originLng ? Number(data.originLng) : null,
    },
    end_point: {
      city: data.destinationCity,
      area: data.destinationArea,
      address: data.destinationAddress,
      lat: data.destinationLat ? Number(data.destinationLat) : null,
      lng: data.destinationLng ? Number(data.destinationLng) : null,
    },
    instructions: data.driverInstructions,
    additional_instructions: data.additionalInstructions,
    created_at: data.createdAt,
  };

  const requestIdsByTrip = await rideRequestIdsByTrip([data.id]);
  const rideRequestIds = requestIdsByTrip.get(data.id) || [];
  data.trip.is_requested_trip = rideRequestIds.length > 0;
  data.trip.ride_request_ids = rideRequestIds;

  data.passengers = confirmedBookings.map((b) => ({
    booking_id: b.id,
    passenger: b.passenger
      ? {
          id: b.passenger.id,
          full_name: b.passenger.fullName,
          phone: b.passenger.phone,
          rating: Number(b.passenger.avgRating) || 0,
          profile_picture_url: b.passenger.avatarUrl,
        }
      : null,
    seats_booked: b.seatsBooked,
    seat_numbers: seatNumbersFor(b),
    agreed_fare: Number(b.agreedFare),
    booking_status: b.status,
    ...rideInfoForBooking(b, data.status),
    pickup: {
      place: b.pickupPlace,
      label: b.pickupLabel,
      city: b.pickupCity,
      area: b.pickupArea,
      lat: b.pickupLat != null ? Number(b.pickupLat) : null,
      lng: b.pickupLng != null ? Number(b.pickupLng) : null,
      order: b.pickupOrder != null ? Number(b.pickupOrder) : null,
      type: b.pickupType,
      stop_id: b.pickupStopId,
      status: b.pickupStatus,
      arrived_at: b.arrivedAt,
      picked_up_at: b.pickedUpAt,
    },
    dropoff: {
      place: b.dropoffPlace,
      lat: b.dropoffLat != null ? Number(b.dropoffLat) : null,
      lng: b.dropoffLng != null ? Number(b.dropoffLng) : null,
      order: b.dropoffOrder != null ? Number(b.dropoffOrder) : null,
      deadline: b.dropoffDeadline,
      dropped_off_at: b.droppedOffAt,
    },
    dropoff_place: b.dropoffPlace,
    dropoff_deadline: b.dropoffDeadline,
    created_at: b.createdAt,
  }));

  data._participantIds = [data.driverId, ...confirmedBookings.map((b) => b.passengerId)];
  delete data.driver;
  delete data.vehicle;
  delete data.bookings;
  delete data.originCity;
  delete data.originArea;
  delete data.originAddress;
  delete data.originLat;
  delete data.originLng;
  delete data.destinationCity;
  delete data.destinationArea;
  delete data.destinationAddress;
  delete data.destinationLat;
  delete data.destinationLng;
  delete data.farePerSeat;
  delete data.totalProfit;
  delete data.totalSeats;
  delete data.availableSeats;
  delete data.genderPreference;
  delete data.driverInstructions;
  delete data.additionalInstructions;
  delete data.isRecurring;
  delete data.recurrenceDays;
  delete data.recurrenceEndDate;
  delete data.createdAt;
  delete data.updatedAt;
  delete data.isFeatured;
  delete data.featuredUntil;
  delete data.isBlockedByBalance;
  delete data.isModerated;
  delete data.moderationReason;
  delete data.moderatedBy;
  delete data.arrivalTime;

  return data;
};

/**
 * Get trip booking options (spec 012 US2): the current open-seat count and the
 * ordered drop-off points (the trip's stops). Refused for trips that have
 * already started or ended (not bookable).
 */
const getTripOptions = async (tripId) => {
  const trip = await Trip.findByPk(tripId, {
    attributes: ['id', 'status', 'availableSeats', 'departureTime', 'isRecurring', 'startedAt', 'completedAt'],
    include: [{ model: TripStop, as: 'stops' }],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(trip.status) || hasTripDeparted(trip)) {
    throw ApiErrors.conflict('TRIP_NOT_BOOKABLE');
  }

  const allPoints = (trip.stops || [])
    .slice()
    .sort((a, b) => a.stopOrder - b.stopOrder)
    .map((s) => ({
      stop_id: s.id,
      stop_order: s.stopOrder,
      stop_name: s.stopName,
      city: s.city,
      address: s.address || null,
      lat: s.lat != null ? Number(s.lat) : s.stopLat != null ? Number(s.stopLat) : null,
      lng: s.lng != null ? Number(s.lng) : s.stopLng != null ? Number(s.stopLng) : null,
      stop_type: s.stopType || 'both',
    }));

  const pickupPoints = allPoints.filter((p) => p.stop_type === 'pickup' || p.stop_type === 'both');
  const dropOffPoints = allPoints.filter((p) => p.stop_type === 'dropoff' || p.stop_type === 'both');

  return {
    trip_id: trip.id,
    available_seats: trip.availableSeats,
    // backward compat: drop_off_points historically contained all stops; now filtered to dropoff/both but keep alias `points` for all
    drop_off_points: dropOffPoints,
    pickup_points: pickupPoints,
    points: allPoints,
    stops: allPoints,
  };
};

/**
 * Get seats for a trip - returns all seats and empty (available) seats.
 * Any authenticated user may call it. Trip must exist; no status restriction
 * beyond existence so passengers can inspect layout even before booking.
 */
const getTripSeats = async (tripId) => {
  const trip = await Trip.findByPk(tripId, {
    attributes: ['id', 'status', 'totalSeats', 'availableSeats', 'driverId'],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');

  const driverUser = await User.findByPk(trip.driverId, {
    attributes: ['id', 'fullName', 'phone'],
  });

  const seatRows = await TripSeat.findAll({
    where: { tripId: trip.id },
    order: [['seat_number', 'ASC']],
  });

  // Seat ownership: bookings that hold seats (a confirmed booking takes the
  // seat for the ride; completed/no-show keep theirs so the map stays honest
  // after the trip ends). Each booking may hold several seat numbers.
  const holderBookings = await Booking.findAll({
    where: {
      tripId: trip.id,
      status: {
        [Op.in]: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.COMPLETED, BOOKING_STATUS.NO_SHOW],
      },
    },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName'] }],
    order: [['createdat', 'ASC']],
  });
  const holderBySeat = new Map();
  for (const booking of holderBookings) {
    const heldSeats = (booking.seatNumbers && booking.seatNumbers.length > 0)
      ? booking.seatNumbers
      : (booking.seatNumber != null ? [booking.seatNumber] : []);
    for (const seatNumber of heldSeats) {
      if (holderBySeat.has(seatNumber)) continue;
      holderBySeat.set(seatNumber, {
        booking_id: booking.id,
        reference_code: booking.referenceCode || null,
        status: booking.status,
        passenger_id: booking.passenger ? booking.passenger.id : null,
        passenger_name: booking.passenger ? booking.passenger.fullName : null,
      });
    }
  }

  // Enrich with lock info (best-effort, never throws)
  const seats = await Promise.all(
    seatRows.map(async (s) => {
      let locked = false;
      let lockedBy = null;
      let expiresAt = null;
      try {
        const lock = await checkSeatLock(tripId, s.seatNumber);
        locked = lock.locked;
        lockedBy = lock.passengerId;
        expiresAt = lock.expiresAt;
      } catch (_err) {
        // redis offline - treat as unlocked
      }
      const heldByBooking = holderBySeat.has(s.seatNumber);
      // Ghost-seat guard: an originally-bookable seat marked unavailable with
      // no holding booking and no lock is leftover drift (e.g. a booking that
      // vanished out-of-band). Report it as empty so the map stays truthful
      // even before the reconciliation job repairs the stored state.
      const isGhost =
        s.seatType === SEAT_TYPE.UNAVAILABLE &&
        Boolean(s.wasAvailable) &&
        !heldByBooking &&
        !locked;
      const effectiveType = isGhost ? SEAT_TYPE.AVAILABLE : s.seatType;
      return {
        seat_number: s.seatNumber,
        seat_type: effectiveType,
        was_available: Boolean(s.wasAvailable),
        is_available: effectiveType === 'available' && !locked,
        is_locked: locked,
        locked_by: lockedBy,
        locked_expires_at: expiresAt,
        booked_by: heldByBooking ? holderBySeat.get(s.seatNumber) : null,
      };
    })
  );

  const emptySeats = seats.filter((s) => s.seat_type === 'available' && !s.is_locked);
  const availableSeats = seats.filter((s) => s.seat_type === 'available');

  // Passenger-seat counts are computed from the actual rows: the driver seat
  // is never bookable and must never inflate the totals. Ghost-normalized
  // rows count as available so the numbers match what the map shows.
  const passengerRows = seats.filter((s) => s.seat_type !== 'driver');
  const availablePassengerRows = passengerRows.filter((s) => s.is_available);

  return {
    trip_id: trip.id,
    status: trip.status,
    total_seats: trip.totalSeats,
    available_seats: availablePassengerRows.length,
    total_passenger_seats: passengerRows.length,
    available_passenger_seats: availablePassengerRows.length,
    driver: driverUser
      ? {
          id: driverUser.id,
          name: driverUser.fullName || null,
          phone: maskPhone(driverUser.phone),
        }
      : null,
    seats_count: seats.length,
    seats,
    empty_seats: emptySeats,
    empty_seats_count: emptySeats.length,
    available_seats_detail: availableSeats,
  };
};

/**
 * Get trips for a driver (contract D-list). Each trip is serialized with its
 * current lifecycle `status` included.
 *
 * Filters (spec 013 fixes):
 * - `today=true` â€” only trips running on the Jordan calendar day (one-off
 *   departures inside today's window, or a recurring series active today).
 * - `requested=true` â€” only trips that materialized from accepted ride
 *   requests (at least one accepted offer with a booking on the trip).
 */
const getDriverTrips = async (driverId : string, status : string | null, filters : Record<string, unknown> = {} ) => {
  const today = parseQueryBoolean(filters.today) === true;
  const requested = parseQueryBoolean(filters.requested) === true;

  const where : Record<string, unknown> = { driverId };
  if (status) where.status = status;
  if (today) where[Op.and] = [buildTodayTripsWhere()];

  // Reads return the current state: close out anything already expired first.
  try {
    const liveIds = (
      await Trip.findAll({
        where: {
          driverId,
          isRecurring: false,
          status: { [Op.in]: [TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL, TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING] },
        },
        attributes: ['id'],
      })
    ).map((t) => t.id);
    const { refreshStaleTrips } = require('./tripExpiryService');
    await refreshStaleTrips(liveIds);
  } catch (err) {
    console.warn('[tripService] expiry sweep failed:', err.message);
  }

  const trips = await Trip.findAll({
    where,
    include: [
      { model: TripSeat, as: 'seats' },
      { model: TripStop, as: 'stops' },
    ],
    order: [['departure_time', 'ASC']],
  });

  const requestIdsByTrip = await rideRequestIdsByTrip(trips.map((trip) => trip.id));

  // Requested-trips filter keeps the is_requested_trip flag consistent with
  // what is actually returned (the flag is computed from the same offers).
  const visibleTrips = requested
    ? trips.filter((trip) => (requestIdsByTrip.get(trip.id) || []).length > 0)
    : trips;

  return visibleTrips.map((trip) => ({
    trip_id: trip.id,
    origin_city: trip.originCity,
    origin_area: trip.originArea,
    destination_city: trip.destinationCity,
    destination_area: trip.destinationArea,
    departure_time: trip.departureTime,
    arrival_time: trip.arrivalTime,
    fare_per_seat: Number(trip.farePerSeat),
    total_profit: Number(trip.totalProfit) || 0,
    currency: trip.currency || 'JOD',
    total_seats: trip.totalSeats,
    available_seats: trip.availableSeats,
    gender_preference: trip.genderPreference,
    is_recurring: trip.isRecurring,
    recurrence_days: trip.recurrenceDays,
    recurrence_end_date: trip.recurrenceEndDate,
    instructions: trip.driverInstructions,
    additional_instructions: trip.additionalInstructions,
    status: trip.status,
    abandoned_at: trip.abandonedAt,
    abandon_reason: trip.abandonReason,
    is_requested_trip: (requestIdsByTrip.get(trip.id) || []).length > 0,
    ride_request_ids: requestIdsByTrip.get(trip.id) || [],
    seats: (trip.seats || []).map((s) => ({
      seat_number: s.seatNumber,
      seat_type: s.seatType,
      was_available: Boolean(s.wasAvailable),
    })),
    waypoints: (trip.stops || []).map((s) => ({
      stop_name: s.stopName,
      stop_lat: s.stopLat ? Number(s.stopLat) : null,
      stop_lng: s.stopLng ? Number(s.stopLng) : null,
    })),
    created_at: trip.createdat || trip.createdAt,
  }));
};

/**
 * Get available trips for passengers (with recurrence expansion).
 * Additive filters (spec 012): time window, vehicle type, minimum seat count.
 * The output keeps the existing raw-trip shape for backward compatibility.
 */
/**
 * Helper to build a Trip query for a specific date/direction.
 * Includes driver details (name, rating, avatar) + vehicle.
 * NOTE: `targetDate` is the START of the range (inclusive) â€” the search
 * returns trips on that date AND all future ones, not just that single day.
 * Pass `dayOnly: true` to restrict results to that single Jordan day
 * (used by the "today trips" filter).
 */
async function fetchTripsForDate({ targetDate, dayOnly, originCity, destinationCity, originPoint, destinationPoint, originRadiusM, destinationRadiusM, includeEnroute, sort, genderPreference, timeFrom, timeTo, vehicleType, seats }) {
  const hasDate = !!targetDate;
  const now = new Date();

  let qd = null;
  let dayStart = null;
  let dayEnd = null;
  if (hasDate) {
    // Jordan calendar day: date-only input means Jordan midnight; a full
    // timezone-aware datetime is floored to its Jordan day.
    qd = parseJordanDayStart(targetDate);
    dayStart = jordanDateOnly(qd);
    // `dayOnly` ("today" filter) restricts the search to that single Jordan
    // day instead of the open-ended "this day and everything after" range.
    dayEnd = dayOnly ? new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) : null;
  }

  const where = {
    status: TRIP_STATUS.PUBLISHED,
    isModerated: false,
  };

  // Seat filter: if seats requested, require at least that many; otherwise require at least 1
  if (seats && Number(seats) > 0) {
    where.availableSeats = { [Op.gte]: Number(seats) };
  } else {
    where.availableSeats = { [Op.gt]: 0 };
  }

  if (genderPreference && genderPreference !== GENDER_PREFERENCE.ALL) {
    where.genderPreference = { [Op.in]: [genderPreference] };
  }

  const andConditions = [];

  // City text fallback: match the end city, the area label, or a stop city.
  // With coordinates present, the proximity matcher owns this side instead.
  if (originCity && !originPoint) {
    const stopTripIds = await stopTripIdsForCity(originCity, 'pickup');
    const like = String(originCity).replace(/[\\%_]/g, '\\$&');
    andConditions.push({
      [Op.or]: [
        { originCity: { [Op.iLike]: like } },
        { originArea: { [Op.iLike]: like } },
        ...(stopTripIds.length > 0 ? [{ id: { [Op.in]: stopTripIds } }] : []),
      ],
    });
  }
  if (destinationCity && !destinationPoint) {
    const stopTripIds = await stopTripIdsForCity(destinationCity, 'dropoff');
    const like = String(destinationCity).replace(/[\\%_]/g, '\\$&');
    andConditions.push({
      [Op.or]: [
        { destinationCity: { [Op.iLike]: like } },
        { destinationArea: { [Op.iLike]: like } },
        ...(stopTripIds.length > 0 ? [{ id: { [Op.in]: stopTripIds } }] : []),
      ],
    });
  }

  if (hasDate) {
    // Date is the start of the range (inclusive): one-off trips departing on
    // the date or any later day, plus recurring trips that are still active
    // AND either start on/after the date or actually run on the searched
    // weekday. The weekday check keeps stale series (first departure long
    // past, not running on the searched day) out of the results.
    // `dayOnly` ("today" filter) narrows the same branch to that one day:
    // one-off trips must depart inside the day; a recurring series must have
    // started by the end of the day and run on the day's weekday.
    const dateBranch = {
      [Op.or]: [
        {
          isRecurring: false,
          departureTime: dayEnd
            ? { [Op.gte]: dayStart, [Op.lt]: dayEnd }
            : { [Op.gte]: dayStart },
        },
        {
          isRecurring: true,
          [Op.and]: [
            {
              [Op.or]: [
                { recurrenceEndDate: { [Op.gte]: dayStart } },
                { recurrenceEndDate: { [Op.is]: null } },
              ],
            },
            {
              [Op.or]: [
                { departureTime: { [Op.gte]: dayStart } },
                { recurrenceDays: { [Op.contains]: [jordanWeekday(dayStart)] } },
              ],
            },
            ...(dayEnd
              ? [
                  { departureTime: { [Op.lt]: dayEnd } },
                  { recurrenceDays: { [Op.contains]: [jordanWeekday(dayStart)] } },
                ]
              : []),
          ],
        },
      ],
    };
    andConditions.push(dateBranch);

    // Time window is a time-of-day filter applied post-query below (it must
    // not be an absolute single-day datetime range, otherwise every future
    // trip outside the target day would be excluded).

    // Exclude trips whose departure time is already in the past (only for non-recurring)
    andConditions.push({
      [Op.or]: [
        { isRecurring: true },
        { departureTime: { [Op.gt]: now } },
      ],
    });
  } else {
    // No date filter: return all future trips (published + available), excluding past one-off trips
    andConditions.push({
      [Op.or]: [
        { isRecurring: false, departureTime: { [Op.gt]: now } },
        {
          isRecurring: true,
          [Op.or]: [
            { recurrenceEndDate: { [Op.gte]: now } },
            { recurrenceEndDate: { [Op.is]: null } },
          ],
        },
      ],
    });
    // Time window for no-date case is applied post-query (time-of-day filtering)
  }

  if (andConditions.length > 0) {
    where[Op.and] = andConditions;
  }

  const include = [
    { model: TripSeat, as: 'seats', where: { seatType: 'available' } },
    { model: TripStop, as: 'stops' },
    { model: Vehicle, as: 'vehicle' },
    { model: User, as: 'driver', attributes: ['id', 'fullName', 'avgRating', 'avatarUrl', 'gender'] },
  ];
  if (vehicleType) {
    include[2] = { model: Vehicle, as: 'vehicle', where: { vehicleType } };
  }

  let trips = await Trip.findAll({
    where,
    include,
    order: [['departure_time', 'ASC']],
    limit: searchConfig.maxCandidates,
    // Keep LIMIT on trips, not on the joined hasMany rows.
    subQuery: true,
  });
  const candidateCount = trips.length;
  if (candidateCount >= searchConfig.maxCandidates) {
    console.warn(`[tripService] trip search candidate cap reached (${searchConfig.maxCandidates})`);
  }

  const searchOptions = {
    origin: originPoint,
    destination: destinationPoint,
    originCity: originPoint ? null : (originCity || null),
    destinationCity: destinationPoint ? null : (destinationCity || null),
    originRadiusM,
    destinationRadiusM,
    corridorM: searchConfig.corridorM,
    includeEnroute: includeEnroute && searchConfig.includeEnroute,
    allowCustomDropoff: searchConfig.allowCustomDropoff,
    minRideM: searchConfig.minRideM,
  };
  let matched = [];
  for (const trip of trips) {
    const match = matchTrip(trip, searchOptions);
    if (match) matched.push({ trip, match });
  }

  const parseMinutes = (t) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  const fromMin = timeFrom ? parseMinutes(timeFrom) : null;
  const toMinVal = timeTo ? parseMinutes(timeTo) : null;
  const anchorStartMs = (hasDate ? dayStart : jordanStartOfToday()).getTime();
  const byDepartureAsc = (a, b) =>
    new Date(a.departureTime).getTime() - new Date(b.departureTime).getTime();

  // Time-window semantics (Jordan wall-clock; `date` â€” or today when omitted
  // â€” anchors the day):
  // - from only: departures at/after <anchor day @ from> â€” the searched date
  //   and everything after it â€” nearest future first.
  // - to only: departures between NOW and <anchor day @ to>.
  // - both: departures whose time-of-day falls in [from, to] across the whole
  //   range, closest to `from` at the top.
  // Recurring series repeat on later days, so they are matched on time-of-day.
  if (fromMin !== null && toMinVal === null) {
    const cutoff = Math.max(anchorStartMs + fromMin * 60000, now.getTime());
    matched = matched.filter(({ trip }) => {
      if (trip.isRecurring) return jordanMinutesOfDay(trip.departureTime) >= fromMin;
      return new Date(trip.departureTime).getTime() >= cutoff;
    });
  } else if (fromMin === null && toMinVal !== null) {
    const upper = anchorStartMs + toMinVal * 60000;
    matched = matched.filter(({ trip }) => {
      if (trip.isRecurring) return jordanMinutesOfDay(trip.departureTime) <= toMinVal;
      const ms = new Date(trip.departureTime).getTime();
      return ms > now.getTime() && ms <= upper;
    });
  } else if (fromMin !== null && toMinVal !== null) {
    matched = matched.filter(({ trip }) => {
      const minutes = jordanMinutesOfDay(trip.departureTime);
      return minutes >= fromMin && minutes <= toMinVal;
    });
  }

  // Defensive: also filter out any trips that are effectively in the past
  // (in case of DB clock drift). Recurring trips are kept only if they start
  // on/after the searched date or run on its weekday â€” same rule as the query.
  // `dayOnly` ("today" filter) additionally caps recurring series at the end
  // of the searched day (a series starting tomorrow is not a today trip).
  matched = matched.filter(({ trip }) => {
    if (!trip.isRecurring) {
      return new Date(trip.departureTime).getTime() > now.getTime();
    }
    if (!hasDate) return true;
    if (dayEnd && new Date(trip.departureTime).getTime() >= dayEnd.getTime()) return false;
    if (new Date(trip.departureTime).getTime() >= dayStart.getTime()) return true;
    const days = trip.recurrenceDays || [];
    return days.includes(jordanWeekday(dayStart));
  });

  const hasGeo = Boolean(originPoint || destinationPoint);
  const anchorFromMs = fromMin !== null ? anchorStartMs + fromMin * 60000 : null;
  const timeCompare = (a, b) => {
    if (fromMin !== null && toMinVal !== null && anchorFromMs !== null) {
      const da = Math.abs(new Date(a.trip.departureTime).getTime() - anchorFromMs);
      const db = Math.abs(new Date(b.trip.departureTime).getTime() - anchorFromMs);
      if (da !== db) return da - db;
    }
    return byDepartureAsc(a.trip, b.trip);
  };

  if (hasGeo && sort === 'best_match') {
    matched.sort((a, b) => b.match.score - a.match.score || timeCompare(a, b));
  } else if (hasGeo && sort === 'distance') {
    const distanceOf = (match) =>
      (match.origin.distanceM !== null ? match.origin.distanceM : originRadiusM) +
      (match.destination.distanceM !== null ? match.destination.distanceM : destinationRadiusM);
    matched.sort((a, b) => distanceOf(a.match) - distanceOf(b.match) || timeCompare(a, b));
  } else {
    matched.sort(timeCompare);
  }

  return {
    trips: matched.map(({ trip, match }) => {
      const json = typeof trip.toJSON === 'function' ? trip.toJSON() : { ...trip };
      return { ...json, search_match: matchToJson(match) };
    }),
    candidateCount,
  };
}

const getAvailableTrips = async (filters = {}) => {
  const {
    originCity,
    destinationCity,
    originLat,
    originLng,
    destinationLat,
    destinationLng,
    originRadiusM,
    destinationRadiusM,
    includeEnroute: includeEnrouteInput,
    sort: sortInput,
    date,
    returnDate,
    genderPreference = null,
    timeFrom,
    timeTo,
    vehicleType,
    seats,
    today: todayInput,
  } = filters;

  // "Today trips" filter: restrict the whole search to the current Jordan
  // calendar day. Cannot be combined with an explicit `date`.
  const todayOnly = parseQueryBoolean(todayInput) === true;
  let searchDate = date || null;
  if (todayOnly) {
    if (date) throw ApiErrors.validation('TODAY_FILTER_CANNOT_BE_COMBINED_WITH_DATE');
    searchDate = jordanDateString(jordanStartOfToday());
  }

  // Validate dates when provided; allow omitting date to return all trips.
  // Calendar days are Jordan days (Asia/Amman), never server-local.
  let queryDate = null;
  if (searchDate) {
    queryDate = parseJordanDayStart(searchDate);
    if (jordanDateOnly(queryDate) < jordanStartOfToday()) {
      throw ApiErrors.validation('DATE_CANNOT_BE_IN_THE_PAST');
    }
  }
  if (returnDate) {
    const rd = parseJordanDayStart(returnDate);
    if (jordanDateOnly(rd) < jordanStartOfToday()) throw ApiErrors.validation('DATE_CANNOT_BE_IN_THE_PAST');
    if (queryDate && jordanDateOnly(rd) < jordanDateOnly(queryDate)) {
      throw ApiErrors.validation('DATE_CANNOT_BE_IN_THE_PAST');
    }
  }

  const originPoint = parseSearchPoint(originLat, originLng, 'origin');
  const destinationPoint = parseSearchPoint(destinationLat, destinationLng, 'destination');
  const hasGeo = Boolean(originPoint || destinationPoint);
  const requestedOriginRadius = clampRadius(
    originRadiusM,
    searchConfig.pickupRadiusM,
    searchConfig.maxRadiusM
  );
  const requestedDestinationRadius = clampRadius(
    destinationRadiusM,
    searchConfig.dropoffRadiusM,
    searchConfig.maxRadiusM
  );
  const includeEnroute = resolveBoolean(includeEnrouteInput, searchConfig.includeEnroute);
  const sort = sortInput || (hasGeo ? 'best_match' : 'departure_time');
  const canReturn = Boolean(
    returnDate &&
      ((originCity && destinationCity) || (originPoint && destinationPoint))
  );

  let usedOriginRadius = requestedOriginRadius;
  let usedDestinationRadius = requestedDestinationRadius;

  const run = (params) =>
    fetchTripsForDate({
      ...params,
      dayOnly: todayOnly,
      includeEnroute,
      sort,
      genderPreference,
      timeFrom,
      timeTo,
      vehicleType,
      seats,
    });

  let outbound = await run({
    targetDate: searchDate,
    originCity,
    destinationCity,
    originPoint,
    destinationPoint,
    originRadiusM: usedOriginRadius,
    destinationRadiusM: usedDestinationRadius,
  });

  let returning = { trips: [], candidateCount: 0 };
  if (canReturn) {
    returning = await run({
      targetDate: returnDate,
      originCity: destinationCity,
      destinationCity: originCity,
      originPoint: destinationPoint,
      destinationPoint: originPoint,
      originRadiusM: usedDestinationRadius,
      destinationRadiusM: usedOriginRadius,
    });
  }

  let widened = false;
  if (searchConfig.autoWiden && hasGeo && outbound.trips.length === 0 && returning.trips.length === 0) {
    const widerOrigin = originPoint
      ? clampRadius(
          requestedOriginRadius * searchConfig.widenFactor,
          requestedOriginRadius,
          searchConfig.maxRadiusM
        )
      : requestedOriginRadius;
    const widerDestination = destinationPoint
      ? clampRadius(
          requestedDestinationRadius * searchConfig.widenFactor,
          requestedDestinationRadius,
          searchConfig.maxRadiusM
        )
      : requestedDestinationRadius;
    if (
      widerOrigin !== requestedOriginRadius ||
      widerDestination !== requestedDestinationRadius
    ) {
      usedOriginRadius = widerOrigin;
      usedDestinationRadius = widerDestination;
      outbound = await run({
        targetDate: searchDate,
        originCity,
        destinationCity,
        originPoint,
        destinationPoint,
        originRadiusM: usedOriginRadius,
        destinationRadiusM: usedDestinationRadius,
      });
      if (canReturn) {
        returning = await run({
          targetDate: returnDate,
          originCity: destinationCity,
          destinationCity: originCity,
          originPoint: destinationPoint,
          destinationPoint: originPoint,
          originRadiusM: usedDestinationRadius,
          destinationRadiusM: usedOriginRadius,
        });
      }
      widened = outbound.trips.length + returning.trips.length > 0;
    }
  }

  // Mark trips that materialized at least one ride request. The RequestOffer
  // link is the source of truth; no extra Trip column is needed.
  const requestIdsByTrip = await rideRequestIdsByTrip(
    [...outbound.trips, ...returning.trips].map((trip) => trip.id)
  );
  const decorate = (arr) =>
    arr.map((trip) => withRideRequestOrigin(trip, requestIdsByTrip.get(trip.id) || []));

  const serializedTrips = decorate(outbound.trips);
  const serializedReturningTrips = decorate(returning.trips);

  // Backward compat: callers that expect an array still get trips,
  // but we also attach returningTrips as a property for new controller.
  // Returning an object shape is the new contract for the controller.
  serializedTrips.returningTrips = serializedReturningTrips;
  return {
    trips: serializedTrips,
    returningTrips: serializedReturningTrips,
    search: {
      origin_radius_m: usedOriginRadius,
      destination_radius_m: usedDestinationRadius,
      widened,
      candidate_count: outbound.candidateCount + returning.candidateCount,
      enroute_enabled: Boolean(includeEnroute && searchConfig.includeEnroute && hasGeo),
    },
  };
};

/**
 * Start a trip (US3). Re-verifies the minimum balance and marks the trip
 * in-progress. Sends an INSUFFICIENT_BALANCE_START notification when the
 * balance check fails.
 */
const startTrip = async (driverId, tripId) => {
  // Moderation gate: suspended/banned drivers cannot start trips.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_START_YOUR_OWN_TRIPS');

  if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(trip.status)) {
    throw ApiErrors.custom('TRIP_CANNOT_BE_STARTED_FROM_ITS_CURRENT_STATUS', 422, 'INVALID_TRIP_STATUS');
  }

  // US2: departure window â€” reject starting more than 1 hour before departure.
  const now = Date.now();
  const START_WINDOW_MS = 60 * 60 * 1000;
  if (trip.departureTime.getTime() - now > START_WINDOW_MS) {
    throw ApiErrors.custom(
      'TRIP_CANNOT_BE_STARTED_YET_IT_CAN_ONLY_BE_STARTED',
      400,
      'TOO_EARLY_TO_START'
    );
  }

  const { current, minimum, totalBalance } = await commissionService.getGatingSnapshot(
    driverId,
    trip.farePerSeat
  );
  if (!current) {
    throw ApiErrors.custom('YOU_NEED_AN_ACTIVE_PLAN_TO_START_TRIPS', 422, 'NO_ACTIVE_PLAN');
  }
  if (!(await hasRemainingFreeTrips(driverId)) && totalBalance < minimum) {
    const user = await User.findByPk(driverId);
    if (user) {
      try {
        await notificationService.sendToUser(user, 'INSUFFICIENT_BALANCE_START', {
          channels: ['sms', 'in_app', 'push'],
          data: { trip_id: tripId, required: minimum, balance: totalBalance },
        });
      } catch (err) {
        console.warn('[tripService] insufficient balance notification failed:', err.message);
      }
    }
    throw ApiErrors.custom(
      'YOUR_TRIP_CANNOT_BE_STARTED_BECAUSE_YOUR_BALANCE_IS_INSUFFICIENT',
      422,
      'INSUFFICIENT_BALANCE'
    );
  }

  const previousStatus = trip.status;
  await trip.update({ status: TRIP_STATUS.IN_PROGRESS, startedAt: new Date() });
  await tripEventService.recordTripStatus({
    trip,
    fromStatus: previousStatus,
    toStatus: trip.status,
    actorId: driverId,
    actorRole: 'driver',
    details: { started_at: trip.startedAt },
  });

  // US2: best-effort notify confirmed passengers that the trip has started.
  try {
    await notificationService.notifyConfirmedPassengers(
      [trip.id],
      'TRIP_STARTED',
      { data: { trip_id: trip.id } }
    );
  } catch (err) {
    console.warn('[tripService] TRIP_STARTED notification failed:', err.message);
  }
  try {
    await promptPassengersToStartRide(trip);
  } catch (err) {
    console.warn('[tripService] ride-start prompts failed:', err.message);
  }

  // US2: drop the cached home payload so it reflects the new trip status.
  try {
    await homeService.invalidateHomeCache(driverId);
  } catch (err) {
    console.warn('[tripService] home cache invalidation failed:', err.message);
  }

  const trackingLink =
    `${process.env.SOCKET_TRACKING_BASE_URL || 'wss://api.masar.app/socket.io'}?trip=${trip.id}`;

  trackTripMutation({
    action: 'trip.started',
    driverId,
    tripId: trip.id,
    payload: { status: trip.status },
  });

  return {
    trip_id: trip.id,
    status: trip.status,
    message: 'TRIP_STARTED_SUCCESSFULLY',
    tracking_link: trackingLink,
  };
};

/**
 * Abandon an in-progress trip. This is the driver's explicit stop action:
 * it is terminal, cancels active bookings and notifies every passenger.
 */
const abandonTrip = async (driverId, tripId, reason = null, { system = false } = {}) => {
  // Moderation gate: suspended/banned drivers cannot abandon trips. System
  // lifecycle sweeps (tripExpiryService) bypass it â€” a stopped account must
  // not keep its live trips running forever when the inventory sweep failed.
  if (!system) await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_ABANDON_YOUR_OWN_TRIPS');
  if (![TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING].includes(trip.status)) {
    throw ApiErrors.custom('ONLY_A_STARTED_TRIP_CAN_BE_ABANDONED', 409, 'TRIP_NOT_IN_PROGRESS');
  }

  const now = new Date();
  const previousStatus = trip.status;
  const [claimed] = await Trip.update(
    {
      status: TRIP_STATUS.ABANDONED,
      abandonedAt: now,
      abandonReason: reason || 'stopped_by_driver',
    },
    {
      where: {
        id: tripId,
        status: { [Op.in]: [TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING] },
      },
    }
  );
  if (!claimed) throw ApiErrors.custom('ONLY_A_STARTED_TRIP_CAN_BE_ABANDONED', 409, 'TRIP_NOT_IN_PROGRESS');
  await tripEventService.recordTripStatus({
    trip,
    fromStatus: previousStatus,
    toStatus: TRIP_STATUS.ABANDONED,
    actorId: driverId,
    actorRole: 'driver',
    details: { reason: reason || 'stopped_by_driver', abandoned_at: now },
    occurredAt: now,
  });

  const bookings = await Booking.findAll({
    where: { tripId, status: { [Op.in]: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.PENDING] } },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'phone', 'fcmToken', 'locale'] }],
  });
  if (bookings.length > 0) {
    await Booking.update(
      {
        status: BOOKING_STATUS.CANCELLED,
        cancellationReason: 'trip_abandoned',
        cancelledBy: driverId,
        cancelledAt: now,
      },
      { where: { id: { [Op.in]: bookings.map((booking) => booking.id) } } }
    );
  }
  await TripSeat.update({ seatType: SEAT_TYPE.AVAILABLE }, { where: { tripId, seatType: SEAT_TYPE.UNAVAILABLE } });

  const seatRows = await TripSeat.findAll({ where: { tripId }, attributes: ['seatNumber'] });
  for (const seatRow of seatRows) {
    try {
      await releaseSeatLock(tripId, seatRow.seatNumber);
    } catch (_err) {
      // best-effort
    }
  }

  const route = `${trip.originCity} - ${trip.destinationCity}`;
  const seen = new Set();
  for (const booking of bookings) {
    const passenger = booking.passenger;
    if (!passenger || seen.has(passenger.id)) continue;
    seen.add(passenger.id);
    try {
      await notificationService.sendToUser(passenger, 'TRIP_ABANDONED', {
        channels: ['in_app', 'push'],
        vars: { route },
        data: { trip_id: tripId, reason: reason || 'stopped_by_driver' },
      });
    } catch (err) {
      console.warn('[tripService] trip abandoned notification failed:', err.message);
    }
  }

  try {
    realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:ended', { trip_id: tripId, reason: 'abandoned' });
  } catch (_err) {
    // socket layer offline
  }
  try {
    await homeService.invalidateHomeForTrip(tripId, driverId);
  } catch (err) {
    console.warn('[tripService] abandoned-trip home invalidation failed:', err.message);
  }

  auditService.track({
    action: 'trip.abandoned',
    resourceType: 'trip',
    resourceId: tripId,
    actorId: driverId,
    actorType: 'driver',
    payload: { reason: reason || 'stopped_by_driver', notified_passengers: seen.size },
  });

  return {
    trip: { id: tripId, status: TRIP_STATUS.ABANDONED },
    notified_passengers: seen.size,
  };
};

/**
 * Complete a trip (US3). Deducts the commission (total paid fare Ã— current
 * plan rate) FIFO from the active plans and marks the trip completed. If the
 * deduction pushes the driver into debt their trips are blocked.
 */
const completeTrip = async (driverId, tripId) => {
  // Moderation gate: suspended/banned drivers cannot complete trips.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_COMPLETE_YOUR_OWN_TRIPS');

  if (![TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING].includes(trip.status)) {
    throw ApiErrors.custom('TRIP_CANNOT_BE_COMPLETED_FROM_ITS_CURRENT_STATUS', 422, 'INVALID_TRIP_STATUS');
  }

  const result = await commissionService.deductCommission(trip, driverId);

  const previousStatus = trip.status;
  await trip.update({ status: TRIP_STATUS.COMPLETED, completedAt: new Date() });
  await tripEventService.recordTripStatus({
    trip,
    fromStatus: previousStatus,
    toStatus: trip.status,
    actorId: driverId,
    actorRole: 'driver',
    details: { completed_at: trip.completedAt },
    occurredAt: trip.completedAt || new Date(),
  });

  // spec 013: compact the driven path best-effort; the job retries if empty.
  try {
    await routeService.compactActualPath(trip.id);
  } catch (err) {
    console.warn('[tripService] actual path compaction failed:', err.message);
  }
  try {
    realtimeService.emitToRoom(`trip:${trip.id}`, 'tracking:ended', { trip_id: trip.id, reason: 'completed' });
  } catch (_err) {
    // socket layer offline (e.g. tests) â€” ignore
  }

  // Finalize confirmed bookings: only passengers actually picked up count as
  // completed; unboarded passengers are recorded as no-show.
  const confirmedBookings = await Booking.findAll({
    where: { tripId: trip.id, status: BOOKING_STATUS.CONFIRMED },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName', 'phone', 'fcmToken', 'locale'] }],
  });
  for (const booking of confirmedBookings) {
    const boarded = Boolean(booking.passengerStartedAt)
      || ['picked_up', 'dropped_off'].includes(booking.pickupStatus);
    await booking.update({
      status: boarded ? BOOKING_STATUS.COMPLETED : BOOKING_STATUS.NO_SHOW,
      ...(boarded
        ? {
            paymentStatus: 'paid_cash',
            completedAt: booking.completedAt || new Date(),
            droppedOffAt: booking.droppedOffAt || new Date(),
          }
        : {}),
    });
    if (booking.passenger && boarded) {
      try {
        await notificationService.sendToUser(booking.passenger, 'TRIP_COMPLETED_PROMPT', {
          channels: ['in_app'],
          vars: { route: `${trip.originCity} - ${trip.destinationCity}` },
        });
      } catch (err) {
        console.warn('[tripService] trip completed notification failed:', err.message);
      }
      if (!booking.passengerStartedAt) {
        try {
          await notificationService.sendToUser(booking.passenger, 'PASSENGER_RIDE_START_PROMPT', {
            channels: ['push', 'in_app'],
            vars: { route: `${trip.originCity} - ${trip.destinationCity}` },
            data: {
              trip_id: trip.id,
              booking_id: booking.id,
              action: 'confirm_ride_start',
              screen: 'booking_details',
            },
          });
        } catch (err) {
          console.warn('[tripService] late ride-start prompt failed:', err.message);
        }
      } else {
        await promptPassengerToEndRide(booking, trip);
      }
    }
  }
  if (confirmedBookings.length > 0) {
    await promptDriverToConfirmPassengers(trip);
  } else {
    const tripBookingCount = await Booking.count({
      where: { tripId: trip.id, status: { [Op.in]: [BOOKING_STATUS.COMPLETED, BOOKING_STATUS.NO_SHOW] } },
    });
    if (tripBookingCount > 0) await promptDriverToConfirmPassengers(trip);
  }

  // Increment free trips counter if the driver's subscription has a free trips offer.
  try {
    const now = new Date();
    const subscription = await DriverSubscription.findOne({
      where: {
        driverId,
        status: 'active',
        expiresAt: { [Op.gt]: now },
      },
      include: [{
        model: SubscriptionPlan,
        as: 'plan',
        where: { isFree: true },
        attributes: ['id'],
      }],
    });

    // Use the snapshot from the subscription, not the current plan.
    if (subscription && subscription.freeOffer &&
        subscription.freeOffer.type === FREE_OFFER_TYPE.TRIPS) {
      await subscription.increment('freeTripsUsed');
    }
  } catch (err) {
    console.warn('[tripService] failed to increment free trips counter:', err.message);
  }

  if (result.isInDebt) {
    const user = await User.findByPk(driverId);
    if (user) {
      try {
        await notificationService.sendToUser(user, 'DEBT', {
          channels: ['in_app', 'push'],
          vars: { balance: Number(result.balanceAfter).toFixed(2) },
          data: { trip_id: tripId, commission: result.commission },
        });
      } catch (err) {
        console.warn('[tripService] debt notification failed:', err.message);
      }
    }
  }

  // US3: reflect completion in the cached driver + passenger homes.
  await homeService.invalidateHomeForTrip(trip.id, driverId);

  trackTripMutation({
    action: 'trip.completed',
    driverId,
    tripId: trip.id,
    payload: {
      commission: result.commission,
      plan_name: result.planName,
      balance_after: result.balanceAfter,
      is_in_debt: result.isInDebt,
    },
  });

  return {
    trip_id: trip.id,
    commission: result.commission,
    plan_name: result.planName,
    balance_after: result.balanceAfter,
    is_in_debt: result.isInDebt,
  };
};

/**
 * Driver post-trip attendance confirmation. A no-show booking can be
 * restored to completed when the driver confirms the passenger rode; a
 * completed booking cannot be downgraded to no-show (that needs admin
 * intervention) so payment/commission history stays consistent.
 *
 * Confirming a passenger rode also marks their ride as finished
 * (`passenger_ended_at`), so the driver's confirmation closes the
 * "awaiting end" state even when the passenger never tapped "end ride".
 */
const confirmTripPassengers = async (driverId, tripId, confirmations) => {
  // Moderation gate: suspended/banned drivers cannot confirm passengers.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_CONFIRM_PASSENGERS_ON_YOUR_OWN_TRIPS');
  }
  if (trip.status !== TRIP_STATUS.COMPLETED) {
    throw ApiErrors.custom('TRIP_MUST_BE_COMPLETED_BEFORE_CONFIRMING_PASSENGERS', 409, 'TRIP_NOT_COMPLETED');
  }

  const bookingIds = confirmations.map((c) => c.booking_id);
  if (new Set(bookingIds).size !== bookingIds.length) {
    throw ApiErrors.validation('DUPLICATE_BOOKING_ID');
  }

  const bookings = await Booking.findAll({
    where: { tripId, id: { [Op.in]: bookingIds } },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName'] }],
  });
  const byId = new Map(bookings.map((b) => [b.id, b]));
  if (byId.size !== bookingIds.length) throw ApiErrors.notFound('BOOKING_NOT_FOUND');

  const now = new Date();
  const results = [];
  for (const confirmation of confirmations) {
    const booking = byId.get(confirmation.booking_id);
    const wasOnTrip = confirmation.was_on_trip === true;
    const patch = { driverConfirmedAt: now, driverConfirmedOnTrip: wasOnTrip };

    if (wasOnTrip) {
      if (booking.status === BOOKING_STATUS.NO_SHOW) {
        patch.status = BOOKING_STATUS.COMPLETED;
        patch.completedAt = booking.completedAt || now;
        patch.droppedOffAt = booking.droppedOffAt || now;
        if (booking.paymentStatus === 'pending' || booking.paymentStatus == null) {
          patch.paymentStatus = 'paid_cash';
        }
      }
      // The driver confirms the passenger finished the ride: close the
      // "awaiting end" state for bookings the passenger never self-confirmed.
      if (!booking.passengerEndedAt) {
        patch.passengerEndedAt = now;
        patch.droppedOffAt = booking.droppedOffAt || now;
        patch.pickupStatus = PICKUP_STATUS.DROPPED_OFF;
      }
    } else {
      const boarded = Boolean(booking.passengerStartedAt)
        || ['picked_up', 'dropped_off'].includes(booking.pickupStatus);
      if (booking.status === BOOKING_STATUS.COMPLETED || boarded) {
        throw ApiErrors.custom(
          'PASSENGER_ALREADY_MARKED_AS_COMPLETED',
          409,
          'PASSENGER_ALREADY_MARKED_AS_COMPLETED'
        );
      }
      patch.status = BOOKING_STATUS.NO_SHOW;
    }

    await booking.update(patch);
    await tripEventService.record({
      tripId,
      bookingId: booking.id,
      passengerId: booking.passengerId,
      eventType: 'booking.driver_confirmed',
      toStatus: booking.status,
      actorId: driverId,
      actorRole: 'driver',
      details: {
        was_on_trip: wasOnTrip,
        booking_no: booking.referenceCode,
        passenger_name: booking.passenger ? booking.passenger.fullName : null,
        passenger_phone: booking.passenger ? booking.passenger.phone : null,
        passenger_ended_at: booking.passengerEndedAt || null,
      },
      occurredAt: now,
    });
    results.push({
      booking_id: booking.id,
      passenger_id: booking.passengerId,
      was_on_trip: wasOnTrip,
      booking_status: booking.status,
      driver_confirmed_at: booking.driverConfirmedAt,
      passenger_ended_at: booking.passengerEndedAt || null,
    });
    try {
      realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:ride_status', {
        trip_id: tripId,
        booking_id: booking.id,
        state: 'driver_confirmed',
        booking_status: booking.status,
        confirmed_by: 'driver',
        driver_confirmed_at: booking.driverConfirmedAt,
        driver_confirmed_on_trip: booking.driverConfirmedOnTrip,
        passenger_ended_at: booking.passengerEndedAt || null,
      });
    } catch (_err) {
      // socket layer offline (e.g. tests) â€” ignore
    }
  }

  auditService.track({
    action: 'trip.passengers_confirmed',
    resourceType: 'trip',
    resourceId: tripId,
    actorId: driverId,
    actorType: 'driver',
    payload: { passengers: results },
  });

  return {
    trip_id: tripId,
    confirmed_at: now,
    passengers: results,
  };
};

module.exports = {
  createTrip,
  getTripById,
  getTripOptions,
  getTripSeats,
  getDriverTrips,
  getAvailableTrips,
  startTrip,
  completeTrip,
  confirmTripPassengers,
  abandonTrip,
  updateTrip,
  replaceTripStops,
  getTripRoute,
  setPickupStatus,
  getBookingRoute,
  getTripActual,
  cancelTrip,
  cancelTripWithPenalty,
  getTripAttributes,
  getTripPassengers,
  assertNoOverlappingTrip,
};

/**
 * Replace a trip's stops wholesale (PATCH /trips/:id/stops). Open trips only;
 * recompute is best-effort and booked passengers are notified (O8 pattern).
 */
async function replaceTripStops(driverId, tripId, stops) {
  // Moderation gate: suspended/banned drivers cannot edit trip stops.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_EDIT_YOUR_OWN_TRIPS');
  if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(trip.status)) {
    throw ApiErrors.custom('TRIP_STOPS_LOCKED_AFTER_START', 422, 'TRIP_STOPS_LOCKED_AFTER_START');
  }
  const list = Array.isArray(stops) ? stops : [];
  if (list.length > mapsConfig.maxTripStops) throw ApiErrors.custom('TOO_MANY_WAYPOINTS', 422, 'TOO_MANY_WAYPOINTS');
  const records = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i] || {};
    const lat = Number(s.lat ?? s.stop_lat ?? s.latitude);
    const lng = Number(s.lng ?? s.stop_lng ?? s.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw ApiErrors.validation('STOP_LATITUDE_MUST_BE_A_DECIMAL');
    }
    records.push({
      tripId: trip.id,
      stopOrder: i + 1,
      stopName: s.stop_name || s.name || s.city || null,
      city: s.city || s.stop_name || s.name || null,
      address: s.address || null,
      lat: String(lat),
      lng: String(lng),
      stopLat: String(lat),
      stopLng: String(lng),
      stopType: s.stop_type || 'both',
    });
  }
  await TripStop.destroy({ where: { tripId: trip.id } });
  if (records.length) await TripStop.bulkCreate(records);

  let routeStatus = trip.routeStatus;
  try {
    const out = await routeService.computeTripRoute(trip.id);
    if (out.ok) routeStatus = 'ready';
    else routeStatus = 'failed';
  } catch (err) {
    routeStatus = 'failed';
    console.warn('[tripService] stops recompute failed:', err.message);
  }

  try {
    await notificationService.notifyConfirmedPassengers([trip.id], 'ROUTE_UPDATED', { data: { trip_id: trip.id } });
  } catch (err) {
    console.warn('[tripService] route_updated notification failed:', err.message);
  }
  try {
    const fresh = await Trip.findByPk(trip.id, { attributes: ['routeVersion'] });
    realtimeService.emitToRoom(`trip:${trip.id}`, 'tracking:route_updated', { route_version: fresh.routeVersion });
  } catch (_err) {
    // socket layer offline (e.g. tests) â€” ignore
  }
  trackTripMutation({ action: 'trip.stops_replaced', driverId, tripId: trip.id, payload: { stops: records.length, route_status: routeStatus } });
  await tripEventService.record({
    tripId: trip.id,
    eventType: 'trip.stops_updated',
    actorId: driverId,
    actorRole: 'driver',
    details: { stops: records.length, route_status: routeStatus },
  });
  return { trip_id: trip.id, stops: records.length, route_status: routeStatus };
}

/**
 * Planned route view (API5 driver/admin, API11 support read-only).
 * Passengers never see other pickups here â€” use the booking-scoped view (API9).
 * Phone numbers are never included; names are first-name only (O7/masking).
 */
async function getTripRoute(requesterId, requesterRole, tripId, { audited = false } = {}) {
  const trip = await Trip.findByPk(tripId, { include: [{ model: TripStop, as: 'stops' }] });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  const isOwner = trip.driverId === requesterId;
  const isStaff = ['admin', 'support', 'moderator'].includes(requesterRole);
  if (!isOwner && !isStaff) throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_ROUTES_ON_YOUR_OWN_TRIPS');

  const bookings = await Booking.findAll({
    where: { tripId: trip.id, status: BOOKING_STATUS.CONFIRMED },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName'] }],
    order: [['pickupOrder', 'ASC']],
  });
  const waypoints = await routeService.buildWaypoints(trip);
  const nav = routeService.buildNavigationLinks(waypoints);
  const out = {
    trip_id: trip.id,
    route_status: trip.routeStatus,
    route_version: trip.routeVersion,
    polyline: trip.routePolyline,
    distance_m: trip.routeDistanceM != null ? Number(trip.routeDistanceM) : null,
    duration_s: trip.routeDurationS != null ? Number(trip.routeDurationS) : null,
    stops: (trip.stops || []).slice().sort((a, b) => a.stopOrder - b.stopOrder).map((s) => ({
      id: s.id,
      stop_order: s.stopOrder,
      stop_name: s.stopName,
      city: s.city,
      lat: s.lat != null ? Number(s.lat) : (s.stopLat != null ? Number(s.stopLat) : null),
      lng: s.lng != null ? Number(s.lng) : (s.stopLng != null ? Number(s.stopLng) : null),
      stop_type: s.stopType,
    })),
    pickups: bookings.map((b) => ({
      booking_id: b.id,
      first_name: b.passenger && b.passenger.fullName ? String(b.passenger.fullName).split(' ')[0] : null,
      seats: b.seatsBooked,
      lat: b.pickupLat != null ? Number(b.pickupLat) : null,
      lng: b.pickupLng != null ? Number(b.pickupLng) : null,
      pickup_order: b.pickupOrder,
      pickup_status: b.pickupStatus,
      ...rideInfoForBooking(b, trip.status),
    })),
    navigation_url: nav.navigation_url,
    navigation_legs: nav.legs,
  };
  if (audited || !isOwner) {
    auditService.track({ action: 'trip.route_viewed', resourceType: 'trip', resourceId: trip.id, actorId: requesterId, actorType: requesterRole, payload: {} });
  }
  return out;
}

/**
 * Driver marks one booked pickup arrived/picked_up/missed (API8).
 * : picked_up notifies via socket only â€” the passenger is in the car.
 */
async function setPickupStatus(driverId, tripId, bookingId, status) {
  const trip = await Trip.findByPk(tripId, { attributes: ['id', 'driverId', 'originCity', 'destinationCity'] });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_MANAGE_PICKUPS_ON_YOUR_OWN_TRIPS');
  const booking = await Booking.findOne({
    where: { id: bookingId, tripId },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName', 'phone', 'fcmToken', 'locale'] }],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (booking.status !== BOOKING_STATUS.CONFIRMED) throw ApiErrors.conflict('BOOKING_IS_NOT_CONFIRMED');

  const now = new Date();
  const patch = { pickupStatus: status };
  if (status === 'arrived') patch.arrivedAt = now;
  if (status === 'picked_up') patch.pickedUpAt = now;
  if (status === 'dropped_off') {
    patch.droppedOffAt = now;
    patch.status = BOOKING_STATUS.COMPLETED;
    patch.completedAt = now;
    patch.paymentStatus = 'paid_cash';
  }
  // : missed touches pickup_status ONLY â€” booking.status stays CONFIRMED
  // so the driver no-show rate (expiry-driven NO_SHOW rows) is never polluted
  // by passenger misses. Passenger-side no-show tracking is out of scope.
  await booking.update(patch);

  const pickupEventType = status === PICKUP_STATUS.ARRIVED
    ? 'booking.pickup_arrived'
    : status === PICKUP_STATUS.PICKED_UP
      ? 'booking.picked_up'
      : status === PICKUP_STATUS.DROPPED_OFF
        ? 'booking.pickup_dropped_off'
        : status === PICKUP_STATUS.MISSED
          ? 'booking.pickup_missed'
          : 'booking.pickup_status_changed';
  await tripEventService.record({
    tripId,
    bookingId: booking.id,
    passengerId: booking.passengerId,
    eventType: pickupEventType,
    toStatus: status,
    actorId: driverId,
    actorRole: 'driver',
    details: {
      pickup_status: status,
      booking_no: booking.referenceCode,
      passenger_name: booking.passenger ? booking.passenger.fullName : null,
      passenger_phone: booking.passenger ? booking.passenger.phone : null,
      pickup: booking.pickupLabel || booking.pickupPlace || null,
      seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
    },
    occurredAt: now,
  });

  try {
    realtimeService.emitToRoom(`trip:${tripId}`, 'tracking:pickup_status', { trip_id: tripId, booking_id: booking.id, state: status });
  } catch (_err) {
    // socket layer offline (e.g. tests) â€” ignore
  }
  if (booking.passenger && (status === 'arrived' || status === 'missed')) {
    try {
      await notificationService.sendToUser(booking.passenger, status === 'arrived' ? 'DRIVER_ARRIVED' : 'PICKUP_MISSED', {
        channels: ['in_app', 'push'],
        data: { trip_id: tripId, booking_id: booking.id },
      });
    } catch (err) {
      console.warn('[tripService] pickup-status notification failed:', err.message);
    }
  }
  if (status === PICKUP_STATUS.DROPPED_OFF) {
    await promptPassengerToEndRide(booking, trip);
  }
  auditService.track({ action: 'booking.pickup_status', resourceType: 'booking', resourceId: booking.id, actorId: driverId, actorType: 'driver', payload: { trip_id: tripId, pickup_status: status } });
  return { booking_id: booking.id, pickup_status: status };
}

/**
 * Booking-scoped route view (API9): planned route plus MY pickup only, plus
 * the recorded path when available. Participant or staff; staff see the
 * recorded path only on completed trips (same rule as the admin endpoint).
 */
async function getBookingRoute(requesterId, requesterRole, bookingId) {
  const booking = await Booking.findByPk(bookingId, { include: [{ model: Trip, as: 'trip', include: [{ model: TripStop, as: 'stops' }] }] });
  if (!booking || !booking.trip) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  const trip = booking.trip;
  const isMine = booking.passengerId === requesterId;
  const isOwner = trip.driverId === requesterId;
  const isStaff = ['admin', 'support', 'moderator'].includes(requesterRole);
  if (!isMine && !isOwner && !isStaff) throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_YOUR_OWN_BOOKINGS');
  const done = trip.status === TRIP_STATUS.COMPLETED;
  return {
    trip_id: trip.id,
    booking_id: booking.id,
    ...rideInfoForBooking(booking, trip.status),
    route_status: trip.routeStatus,
    route_version: trip.routeVersion,
    polyline: trip.routePolyline,
    distance_m: trip.routeDistanceM != null ? Number(trip.routeDistanceM) : null,
    duration_s: trip.routeDurationS != null ? Number(trip.routeDurationS) : null,
    my_pickup: {
      lat: booking.pickupLat != null ? Number(booking.pickupLat) : null,
      lng: booking.pickupLng != null ? Number(booking.pickupLng) : null,
      label: booking.pickupLabel || booking.pickupPlace,
      pickup_status: booking.pickupStatus,
    },
    actual_path_polyline: done || isMine || isOwner ? trip.actualPathPolyline : null,
    actual_distance_m: trip.actualDistanceM != null ? Number(trip.actualDistanceM) : null,
    actual_duration_s: trip.actualDurationS != null ? Number(trip.actualDurationS) : null,
  };
}

/**
 * Recorded path view (GET /trips/:id/route/actual + admin actual endpoint).
 * Participants get planned + recorded (null until compacted); staff are
 * refused until completion â€” no live snooping through the history door.
 */
async function getTripActual(requesterId, requesterRole, tripId) {
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  const isOwner = trip.driverId === requesterId;
  const isStaff = ['admin', 'support', 'moderator'].includes(requesterRole);
  let isPassenger = false;
  if (!isOwner && !isStaff) {
    const mine = await Booking.findOne({ where: { tripId, passengerId: requesterId }, attributes: ['id'] });
    isPassenger = !!mine;
    if (!isPassenger) throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_ROUTES_ON_YOUR_OWN_TRIPS');
  }
  const done = trip.status === TRIP_STATUS.COMPLETED;
  if (isStaff && !done) throw ApiErrors.forbidden('ACTUAL_PATH_AVAILABLE_AFTER_COMPLETION');
  if (isStaff) {
    auditService.track({ action: 'trip.actual_viewed', resourceType: 'trip', resourceId: trip.id, actorId: requesterId, actorType: requesterRole, payload: {} });
  }
  return {
    trip_id: trip.id,
    route_status: trip.routeStatus,
    polyline: trip.routePolyline,
    actual_path_polyline: trip.actualPathPolyline,
    actual_distance_m: trip.actualDistanceM != null ? Number(trip.actualDistanceM) : null,
    actual_duration_s: trip.actualDurationS != null ? Number(trip.actualDurationS) : null,
    started_at: trip.startedAt,
    completed_at: trip.completedAt,
  };
}

/**
 * Lean passenger list for one of the driver's own trips â€” shaped for
 * client-side pickers/dropdowns (e.g. rate-a-passenger after completion).
 * Defaults to CONFIRMED + COMPLETED bookings; `status` narrows to one.
 */
async function getTripPassengers(driverId, tripId, filters = {}) {
  const trip = await Trip.findByPk(tripId, {
    attributes: ['id', 'driverId', 'originCity', 'destinationCity', 'departureTime', 'status'],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_PASSENGERS_ON_YOUR_OWN_TRIPS');
  }

  const status = filters.status || [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.COMPLETED];
  const bookings = await Booking.findAll({
    where: { tripId: trip.id, status },
    include: [{ model: User, as: 'passenger', attributes: ['id', 'fullName', 'avatarUrl', 'avgRating'] }],
    order: [['createdat', 'ASC']],
  });

  return {
    trip_id: trip.id,
    trip_status: trip.status,
    route: `${trip.originCity} - ${trip.destinationCity}`,
    departure_time: trip.departureTime,
    passengers: bookings.map((b) => ({
      booking_id: b.id,
      passenger: b.passenger
        ? {
            id: b.passenger.id,
            full_name: b.passenger.fullName,
            profile_picture_url: b.passenger.avatarUrl,
            rating: Number(b.passenger.avgRating) || 0,
          }
        : null,
      seats_booked: b.seatsBooked,
      seat_numbers: seatNumbersFor(b),
      booking_status: b.status,
      ...rideInfoForBooking(b, trip.status),
    })),
  };
}

/**
 * Partial update of a driver's own trip (contract D1). Accepts fare,
 * departure/arrival time, gender preference and instructions. When provided,
 * `attributes` and `stops` replace the existing values. A departure-time
 * change notifies all confirmed passengers (best-effort, never throws).
 */
async function updateTrip(driverId, tripId, data) {
  // Moderation gate: suspended/banned drivers cannot edit trips.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId, {
    include: [{ model: TripAttribute, as: 'attributes' }],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_EDIT_YOUR_OWN_TRIPS');
  if ([TRIP_STATUS.COMPLETED, TRIP_STATUS.CANCELLED].includes(trip.status)) {
    throw ApiErrors.custom('TRIP_CANNOT_BE_EDITED_FROM_ITS_CURRENT_STATUS', 422, 'INVALID_TRIP_STATUS');
  }

  const fields = {};
  if (data.fare_per_seat !== undefined) {
    fields.farePerSeat = data.fare_per_seat;
    // Keep the full-occupancy profit in line with the new fare.
    const sellableSeats = await TripSeat.count({ where: { tripId: trip.id, wasAvailable: true } });
    fields.totalProfit = Number(data.fare_per_seat) * sellableSeats;
  }
  if (data.arrival_time !== undefined) {
    fields.arrivalTime = data.arrival_time ? parseTimezoneAware(data.arrival_time) : null;
  }
  if (data.gender_preference !== undefined) fields.genderPreference = data.gender_preference;
  if (data.driver_instructions !== undefined) fields.driverInstructions = data.driver_instructions;
  if (data.additional_instructions !== undefined) fields.additionalInstructions = data.additional_instructions || null;

  const departureChanged =
    data.departure_time !== undefined &&
    parseTimezoneAware(data.departure_time).getTime() !== new Date(trip.departureTime).getTime();
  if (data.departure_time !== undefined) fields.departureTime = parseTimezoneAware(data.departure_time);

  // Overlap guard: moving the departure into another active trip's window is refused.
  if (departureChanged) {
    await assertNoOverlappingTrip(driverId, {
      departureTime: parseTimezoneAware(data.departure_time),
      isRecurring: trip.isRecurring,
      recurrenceDays: trip.recurrenceDays,
      recurrenceEndDate: trip.recurrenceEndDate,
      excludeTripId: trip.id,
    });
  }

  await trip.update(fields);

  if (data.attributes !== undefined) {
    await TripAttribute.destroy({ where: { tripId: trip.id } });
    const records = (data.attributes || []).map((a) => ({
      tripId: trip.id,
      attrKey: a.attr_key,
      attrValue: a.attr_value,
    }));
    if (records.length > 0) await TripAttribute.bulkCreate(records);
  }

  if (data.stops !== undefined) {
    await TripStop.destroy({ where: { tripId: trip.id } });
    const records = (data.stops || []).map((s, i) => ({
      tripId: trip.id,
      stopOrder: s.stop_order !== undefined ? s.stop_order : i + 1,
      stopName: s.city || null,
      city: s.city || null,
      address: s.address || null,
      lat: s.lat || null,
      lng: s.lng || null,
      stopType: s.stop_type || 'both',
      estimatedArrival: s.estimated_arrival ? parseTimezoneAware(s.estimated_arrival) : null,
    }));
    if (records.length > 0) await TripStop.bulkCreate(records);
  }

  let notifiedPassengers = 0;
  if (departureChanged) {
    const departure = new Date(trip.departureTime);
    notifiedPassengers = await notificationService.notifyConfirmedPassengers(
      [trip.id],
      'TRIP_TIME_CHANGED',
      {
        vars: { time: departure.toISOString() },
        data: { trip_id: trip.id },
      }
    );

    // A departure change updates the time shown on driver/passenger homes.
    await homeService.invalidateHomeForTrip(trip.id, driverId);
  }

  const attributes = await TripAttribute.findAll({ where: { tripId: trip.id } });

  trackTripMutation({
    action: 'trip.updated',
    driverId,
    tripId: trip.id,
    payload: { fields: Object.keys(fields), notified_passengers: notifiedPassengers },
  });

  await tripEventService.record({
    tripId: trip.id,
    eventType: 'trip.updated',
    actorId: driverId,
    actorRole: 'driver',
    details: { fields: Object.keys(fields), notified_passengers: notifiedPassengers },
  });

  return {
    trip: {
      id: trip.id,
      origin_city: trip.originCity,
      destination_city: trip.destinationCity,
      departure_time: trip.departureTime,
      fare_per_seat: Number(trip.farePerSeat),
      total_profit: Number(trip.totalProfit) || 0,
      status: trip.status,
      attributes: attributes.map((a) => ({ attr_key: a.attrKey, attr_value: a.attrValue })),
      notified_passengers: notifiedPassengers,
    },
  };
}

/**
 * Cancel a driver's own trip (contract D2). Refused once started. Marks the
 * trip and its bookings cancelled, releases every Redis seat lock for the
 * trip's seats, and notifies confirmed passengers (best-effort).
 */
async function cancelTrip(driverId, tripId) {
  // Moderation gate: suspended/banned drivers cannot cancel trips.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_CANCEL_YOUR_OWN_TRIPS');
  if (
    [TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING, TRIP_STATUS.COMPLETED, TRIP_STATUS.ABANDONED].includes(trip.status)
  ) {
    throw ApiErrors.forbidden('A_TRIP_THAT_HAS_ALREADY_STARTED_CANNOT_BE_CANCELLED');
  }
  if (trip.status === TRIP_STATUS.CANCELLED) {
    throw ApiErrors.custom('TRIP_IS_ALREADY_CANCELLED', 409, 'ALREADY_CANCELLED');
  }

  const previousStatus = trip.status;
  await trip.update({ status: TRIP_STATUS.CANCELLED });
  await tripEventService.recordTripStatus({
    trip,
    fromStatus: previousStatus,
    toStatus: trip.status,
    actorId: driverId,
    actorRole: 'driver',
    details: { reason: 'cancelled_by_driver' },
  });

  let notifiedPassengers = 0;
  try {
    notifiedPassengers = await notificationService.notifyConfirmedPassengers(
      [trip.id],
      'TRIP_CANCELLED',
      { data: { trip_id: trip.id } }
    );
  } catch (err) {
    console.warn('[tripService] cancel notification failed:', err.message);
  }

  await Booking.update(
    {
      status: BOOKING_STATUS.CANCELLED,
      cancellationReason: 'Trip cancelled by driver',
      cancelledBy: driverId,
      cancelledAt: new Date(),
    },
    { where: { tripId: trip.id, status: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.PENDING] } }
  );

  const seats = await TripSeat.findAll({ where: { tripId: trip.id }, attributes: ['seatNumber'] });
  for (const seat of seats) {
    try {
      await releaseSeatLock(trip.id, seat.seatNumber);
    } catch (err) {
      console.warn(`[tripService] failed to release seat lock for trip ${trip.id} seat ${seat.seatNumber}:`, err.message);
    }
  }

  // Reflect the cancellation in the cached driver + passenger homes.
  await homeService.invalidateHomeForTrip(trip.id, driverId);

  trackTripMutation({
    action: 'trip.cancelled',
    driverId,
    tripId: trip.id,
    payload: { status: trip.status, notified_passengers: notifiedPassengers },
  });

  return {
    trip: {
      id: trip.id,
      status: trip.status,
      notified_passengers: notifiedPassengers,
    },
  };
}

/**
 * Get the attribute key/value pairs for a trip (contract D11).
 */
async function getTripAttributes(tripId) {
  const trip = await Trip.findByPk(tripId, { attributes: ['id'] });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');

  const attributes = await TripAttribute.findAll({ where: { tripId: trip.id } });
  return {
    trip_id: trip.id,
    attributes: attributes.map((a) => ({ attr_key: a.attrKey, attr_value: a.attrValue })),
  };
}

/**
 * Count the number of trip_cancellation penalties for a driver in the last 30 days.
 */
async function countRecentCancellations(driverId) {
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const count = await Penalty.count({
    where: {
      userId: driverId,
      penaltyType: PENALTY_CATEGORY.TRIP_CANCELLATION,
      createdat: { [Op.gte]: thirtyDaysAgo },
    },
  });
  return count;
}

/**
 * Determine the escalation level based on cancellation count.
 * Returns { severity, suspensionDays }.
 */
function getEscalationLevel(cancellationCount) {
  if (cancellationCount >= CANCELLATION_ESCALATION.SUSPENSION_30D_MIN) {
    return { severity: PENALTY_SEVERITY.MAJOR, suspensionDays: 30 };
  }
  if (cancellationCount >= CANCELLATION_ESCALATION.SUSPENSION_7D_MIN) {
    return { severity: PENALTY_SEVERITY.MAJOR, suspensionDays: 7 };
  }
  if (cancellationCount >= CANCELLATION_ESCALATION.WARNING_MIN) {
    return { severity: PENALTY_SEVERITY.MODERATE, suspensionDays: null };
  }
  return { severity: PENALTY_SEVERITY.MINOR, suspensionDays: null };
}

/**
 * Apply escalation after a cancellation penalty: check 30-day window count,
 * upgrade penalty severity, and apply suspension if needed.
 */
async function applyEscalation(penalty, driverId) {
  const count = await countRecentCancellations(driverId);
  const { severity, suspensionDays } = getEscalationLevel(count);

  if (severity !== penalty.severity) {
    const update = { severity };
    if (suspensionDays) {
      const endsAt = new Date();
      endsAt.setDate(endsAt.getDate() + suspensionDays);
      update.endsAt = endsAt;
    }
    await penalty.update(update);
  }

  if (suspensionDays) {
    const endsAt = new Date();
    endsAt.setDate(endsAt.getDate() + suspensionDays);
    await User.update({ status: 'suspended' }, { where: { id: driverId } });

    const driver = await User.findByPk(driverId);
    if (driver) {
      try {
        await notificationService.sendToUser(driver, 'PENALTY_ISSUED', {
          channels: ['in_app', 'push'],
          vars: {
            severity: `suspension (${suspensionDays} days)`,
            reason: 'Repeated trip cancellations',
          },
          data: { penalty_id: penalty.id },
        });
      } catch (err) {
        console.warn('[tripService] penalty notification failed:', err.message);
      }
    }
  } else if (severity === PENALTY_SEVERITY.MODERATE) {
    const driver = await User.findByPk(driverId);
    if (driver) {
      try {
        await notificationService.sendToUser(driver, 'PENALTY_ISSUED', {
          channels: ['in_app', 'push'],
          vars: {
            severity: 'warning',
            reason: 'Repeated trip cancellations',
          },
          data: { penalty_id: penalty.id },
        });
      } catch (err) {
        console.warn('[tripService] penalty notification failed:', err.message);
      }
    }
  }

  return { count, severity, suspensionDays };
}

/**
 * Cancel a trip with penalty (new flow per spec 008).
 * Only allowed when: driver owns trip, status is published/full, zero confirmed bookings.
 * Creates a penalty record and applies escalation logic.
 */
async function cancelTripWithPenalty(driverId, tripId, { reason, note }) {
  // Moderation gate: suspended/banned drivers cannot cancel trips.
  await loadOperationalUser(driverId);
  const trip = await Trip.findByPk(tripId);
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (trip.driverId !== driverId) throw ApiErrors.forbidden('YOU_CAN_ONLY_CANCEL_YOUR_OWN_TRIPS');

  if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(trip.status)) {
    throw ApiErrors.conflict('TRIP_IS_ALREADY_ONGOING_OR_COMPLETED_CANNOT_CANCEL');
  }
  if (trip.status === TRIP_STATUS.CANCELLED) {
    throw ApiErrors.custom('TRIP_IS_ALREADY_CANCELLED', 409, 'ALREADY_CANCELLED');
  }

  const confirmedCount = await Booking.count({
    where: { tripId: trip.id, status: BOOKING_STATUS.CONFIRMED },
  });
  if (confirmedCount > 0) {
    throw ApiErrors.conflict('CANNOT_CANCEL_TRIP_THERE_ARE_CONFIRMED_BOOKINGS_PLEASE_CONTACT_SUPPORT');
  }

  const previousStatus = trip.status;
  await trip.update({ status: TRIP_STATUS.CANCELLED });
  await tripEventService.recordTripStatus({
    trip,
    fromStatus: previousStatus,
    toStatus: trip.status,
    actorId: driverId,
    actorRole: 'driver',
    details: { reason, note: note || null, cancellation_penalty: true },
  });

  const penalty = await Penalty.create({
    userId: driverId,
    tripId: trip.id,
    type: PENALTY_TYPES.WARNING,
    penaltyType: PENALTY_CATEGORY.TRIP_CANCELLATION,
    severity: PENALTY_SEVERITY.MINOR,
    reason: reason,
    details: note || null,
    startsAt: new Date(),
    issuedBy: driverId,
  });

  const escalation = await applyEscalation(penalty, driverId);

  let notifiedPassengers = 0;
  try {
    notifiedPassengers = await notificationService.notifyBookedPassengers(
      [trip.id],
      'TRIP_CANCELLED',
      { data: { trip_id: trip.id } }
    );
  } catch (err) {
    console.warn('[tripService] cancel notification failed:', err.message);
  }

  await homeService.invalidateHomeForTrip(trip.id, driverId);

  trackTripMutation({
    action: 'trip.cancelled_by_driver',
    driverId,
    tripId: trip.id,
    payload: {
      status: trip.status,
      reason,
      note,
      penalty_id: penalty.id,
      escalation_count: escalation.count,
      escalation_severity: escalation.severity,
      notified_passengers: notifiedPassengers,
    },
  });

  return {
    message: 'TRIP_CANCELLED_SUCCESSFULLY',
    trip_id: trip.id,
    status: trip.status,
    penalty_id: penalty.id,
    penalty_type: escalation.severity,
  };
}
export { createTrip, getTripById, getTripOptions, getTripSeats, getDriverTrips, getAvailableTrips, startTrip, completeTrip, confirmTripPassengers, abandonTrip, updateTrip, replaceTripStops, getTripRoute, setPickupStatus, getBookingRoute, getTripActual, cancelTrip, cancelTripWithPenalty, getTripAttributes, getTripPassengers, assertNoOverlappingTrip };
export default module.exports;