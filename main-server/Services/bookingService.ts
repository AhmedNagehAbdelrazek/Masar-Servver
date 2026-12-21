// @ts-nocheck
import { Op } from 'sequelize';
import { Booking, Trip, User, TripSeat, TripStop, TripAttribute, Rating, Vehicle, DriverProfile, RequestOffer, RideRequest, sequelize } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import { ensureOperational, loadDriverUser } from '../utils/userAccess';
import { parsePagination, buildPagination } from '../utils/pagination';
import { hasTripDeparted, canRateBooking, buildTodayTripsWhere, parseQueryBoolean } from '../utils/tripSchedule';
import { maskPhone } from '../utils/masking';
import { REDIS_KEYS } from '../utils/redisKeys';
import { deleteKey } from '../config/redis';
import { checkSeatLock, releaseSeatLock } from '../utils/seatLock';
import auditService from './auditService';
import notificationService from './notificationService';
import pickupService from './pickupService';
import routeService from './routeService';
import mapsConfig from '../config/maps';
import { generateReferenceCode } from '../utils/referenceCode';
import homeService, { toTripDetails } from './homeService';
import realtimeService from './realtimeService';
import * as tripEventService from './tripEventService';
import { BOOKING_STATUS, PAYMENT_STATUS, TRIP_STATUS, SEAT_TYPE, USER_STATUS, STOP_TYPE, PICKUP_TYPE, PICKUP_STATUS, REQUEST_OFFER_STATUS } from '../config/constants';
import { parseOptionalTimezoneAware } from '../utils/time';

// Reads must return the CURRENT state, not the last cron run: close out
// anything already expired before serializing. Lazy-required to avoid a
// module cycle (tripExpiryService -> tripService).
async function sweepStaleTrips(tripIds) {
  try {
    const { refreshStaleTrips } = require('./tripExpiryService');
    return await refreshStaleTrips(tripIds);
  } catch (err) {
    console.warn('[bookingService] expiry sweep failed:', err.message);
    return { touched: 0 };
  }
}

function serializeRoutePoints(trip) {
  return (trip.stops || [])
    .slice()
    .sort((a, b) => a.stopOrder - b.stopOrder)
    .map((s) => ({
      stop_order: s.stopOrder,
      stop_name: s.stopName,
      city: s.city,
      address: s.address,
      lat: s.lat != null ? Number(s.lat) : s.stopLat != null ? Number(s.stopLat) : null,
      lng: s.lng != null ? Number(s.lng) : s.stopLng != null ? Number(s.stopLng) : null,
      stop_type: s.stopType,
      estimated_arrival: s.estimatedArrival,
    }));
}

function deriveRideStatus(booking, tripStatus) {
  if (booking.status === BOOKING_STATUS.CANCELLED) return 'cancelled';
  if (booking.status === BOOKING_STATUS.NO_SHOW) return 'no_show';
  if (booking.passengerEndedAt) return 'completed';
  const boarded = Boolean(booking.passengerStartedAt)
    || [PICKUP_STATUS.PICKED_UP, PICKUP_STATUS.DROPPED_OFF].includes(booking.pickupStatus);
  if (boarded) return tripStatus === TRIP_STATUS.COMPLETED ? 'awaiting_end' : 'in_progress';
  return 'not_started';
}

function rideFields(booking, tripStatus = null) {
  const status = tripStatus || (booking.trip && booking.trip.status) || null;
  const rateable = canRateBooking(booking, status);
  return {
    ride_status: deriveRideStatus(booking, status),
    passenger_started_at: booking.passengerStartedAt || null,
    passenger_ended_at: booking.passengerEndedAt || null,
    driver_confirmed_at: booking.driverConfirmedAt || null,
    driver_confirmed_on_trip: booking.driverConfirmedOnTrip ?? null,
    // Rating unlocks for both sides once the trip starts (matches ratingService).
    passenger_can_rate: rateable,
    driver_can_rate: rateable,
  };
}

function getMeetingPoint(trip) {
  const pickup =
    (trip.stops || []).find((s) => s.stopType === STOP_TYPE.PICKUP) ||
    (trip.stops || []).find((s) => s.stopType === STOP_TYPE.BOTH);
  if (pickup) {
    return {
      stop_name: pickup.stopName,
      city: pickup.city,
      address: pickup.address,
      lat: pickup.lat != null ? Number(pickup.lat) : pickup.stopLat != null ? Number(pickup.stopLat) : null,
      lng: pickup.lng != null ? Number(pickup.lng) : pickup.stopLng != null ? Number(pickup.stopLng) : null,
      estimated_arrival: pickup.estimatedArrival,
    };
  }
  return {
    stop_name: null,
    city: trip.originCity,
    address: trip.originArea,
    lat: trip.originLat != null ? Number(trip.originLat) : null,
    lng: trip.originLng != null ? Number(trip.originLng) : null,
    estimated_arrival: null,
  };
}

function tripLocationData(trip) {
  return {
    origin: {
      city: trip.originCity,
      area: trip.originArea,
      lat: trip.originLat != null ? Number(trip.originLat) : null,
      lng: trip.originLng != null ? Number(trip.originLng) : null,
    },
    destination: {
      city: trip.destinationCity,
      area: trip.destinationArea,
      lat: trip.destinationLat != null ? Number(trip.destinationLat) : null,
      lng: trip.destinationLng != null ? Number(trip.destinationLng) : null,
    },
    departure_time: trip.departureTime,
    arrival_time: trip.arrivalTime,
    route_points: serializeRoutePoints(trip),
    meeting_point: getMeetingPoint(trip),
  };
}

function serializeListRow(booking) {
  return {
    id: booking.id,
    passenger_name: booking.passenger ? booking.passenger.fullName : null,
    passenger_phone: maskPhone(booking.passenger ? booking.passenger.phone : null),
    passenger_rating: booking.passenger ? Number(booking.passenger.avgRating) || 0 : null,
    seats_booked: booking.seatsBooked,
    agreed_fare: Number(booking.agreedFare),
    status: booking.status,
    ...rideFields(booking),
    reference_code: booking.referenceCode,
    booking_created_at: booking.createdat || booking.createdAt,
    trip_id: booking.tripId,
    trip: booking.trip
      ? {
          origin: booking.trip.originCity,
          destination: booking.trip.destinationCity,
          price: Number(booking.trip.farePerSeat),
          status: booking.trip.status,
          departureTime: booking.trip.departureTime,
          ...tripLocationData(booking.trip),
        }
      : null,
    pickup_place: booking.pickupPlace || null,
    pickup_lat: booking.pickupLat != null ? Number(booking.pickupLat) : null,
    pickup_lng: booking.pickupLng != null ? Number(booking.pickupLng) : null,
    pickup_order: booking.pickupOrder != null ? Number(booking.pickupOrder) : null,
    dropoff_place: booking.dropoffPlace,
    dropoff_lat: booking.dropoffLat != null ? Number(booking.dropoffLat) : null,
    dropoff_lng: booking.dropoffLng != null ? Number(booking.dropoffLng) : null,
    dropoff_order: booking.dropoffOrder != null ? Number(booking.dropoffOrder) : null,
  };
}

function serializeDetail(booking) {
  return {
    id: booking.id,
    passenger_name: booking.passenger ? booking.passenger.fullName : null,
    passenger_phone: maskPhone(booking.passenger ? booking.passenger.phone : null),
    passenger_rating: booking.passenger ? Number(booking.passenger.avgRating) || 0 : null,
    seats_booked: booking.seatsBooked,
    seat_number: booking.seatNumber,
    seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
    agreed_fare: Number(booking.agreedFare),
    status: booking.status,
    payment_status: booking.paymentStatus,
    ...rideFields(booking),
    reference_code: booking.referenceCode,
    booking_created_at: booking.createdat || booking.createdAt,
    cancellation_reason: booking.cancellationReason,
    cancelled_at: booking.cancelledAt,
    pickup_place: booking.pickupPlace || null,
    pickup_lat: booking.pickupLat != null ? Number(booking.pickupLat) : null,
    pickup_lng: booking.pickupLng != null ? Number(booking.pickupLng) : null,
    pickup_order: booking.pickupOrder != null ? Number(booking.pickupOrder) : null,
    dropoff_place: booking.dropoffPlace,
    dropoff_lat: booking.dropoffLat != null ? Number(booking.dropoffLat) : null,
    dropoff_lng: booking.dropoffLng != null ? Number(booking.dropoffLng) : null,
    dropoff_order: booking.dropoffOrder != null ? Number(booking.dropoffOrder) : null,
    trip: booking.trip
      ? {
          origin: booking.trip.originCity,
          destination: booking.trip.destinationCity,
          price: Number(booking.trip.farePerSeat),
          ...tripLocationData(booking.trip),
        }
      : null,
  };
}

/**
 * List bookings on the driver's own trips (contract D3). Bookings from other
 * drivers' trips are filtered silently â€” never returned.
 */
async function listForDriver(driverId, filters = {}) {
  const { status, date_from, date_to } = filters;
  const { page, limit, offset } = parsePagination(filters);

  const bookingWhere = {};
  if (status) bookingWhere.status = status;
  if (date_from || date_to) {
    bookingWhere.createdat = {};
    if (date_from) bookingWhere.createdat[Op.gte] = new Date(date_from);
    if (date_to) bookingWhere.createdat[Op.lte] = new Date(new Date(date_to).setHours(23, 59, 59, 999));
  }

  // Scope to the driver's own trips via tripId (a `where` inside the trip
  // include pushes the join into the count subquery and breaks ordering by
  // the trip's departure with pagination).
  const driverTripIds = (
    await Trip.findAll({ where: { driverId }, attributes: ['id'] })
  ).map((t) => t.id);
  // Expiry sweep first: a stale trip must read back in its terminal state.
  await sweepStaleTrips(driverTripIds);
  bookingWhere.tripId = { [Op.in]: driverTripIds };

  const { rows, count } = await Booking.findAndCountAll({
    where: bookingWhere,
    include: [
      { model: Trip, as: 'trip', attributes: ['id', 'originCity', 'originArea', 'originLat', 'originLng', 'destinationCity', 'destinationArea', 'destinationLat', 'destinationLng', 'farePerSeat', 'departureTime', 'status'], include: [{ model: TripStop, as: 'stops' }] },
      { model: User, as: 'passenger', attributes: ['id', 'fullName', 'phone', 'avgRating'] },
    ],
    order: [[{ model: Trip, as: 'trip' }, 'departureTime', 'ASC']],
    offset,
    limit,
  });

  return {
    data: rows.map(serializeListRow),
    pagination: buildPagination(count, page, limit),
  };
}

/**
 * Get a single booking on the driver's own trip (contract D4).
 */
async function getForDriver(driverId, bookingId) {
  const fetchBooking = () =>
    Booking.findByPk(bookingId, {
      include: [
        { model: Trip, as: 'trip', attributes: ['id', 'driverId', 'originCity', 'originArea', 'originLat', 'originLng', 'destinationCity', 'destinationArea', 'destinationLat', 'destinationLng', 'farePerSeat', 'departureTime', 'status'], include: [{ model: TripStop, as: 'stops' }] },
        { model: User, as: 'passenger', attributes: ['id', 'fullName', 'phone', 'avgRating'] },
      ],
    });
  let booking = await fetchBooking();
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (!booking.trip || booking.trip.driverId !== driverId) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_BOOKINGS_ON_YOUR_OWN_TRIPS');
  }

  // Return the post-expiry version when the trip already aged out.
  const swept = await sweepStaleTrips([booking.tripId]);
  if (swept.touched > 0) booking = await fetchBooking();

  return { booking: serializeDetail(booking) };
}

// ===== PASSENGER-SIDE BOOKING FLOW (spec 009 US1) =====

async function uniqueBookingCode() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferenceCode('MSR');
    const existing = await Booking.findOne({ where: { referenceCode: code } });
    if (!existing) return code;
  }
  throw ApiErrors.serverError('COULD_NOT_GENERATE_A_UNIQUE_REFERENCE_CODE');
}

async function notifyDriver(trip, template, vars) {
  const driver = await User.findByPk(trip.driverId);
  if (driver) {
    await notificationService.sendToUser(driver, template, { channels: ['in_app', 'push'], vars });
  }
}

async function createBooking(passengerId, payload) {
  const {
    trip_id,
    seat_numbers,
    seats,
    agreed_fare,
    dropoff_place,
    dropoff_deadline,
    drop_off_point,
    dropoff_point,
    pickup_point,
    pick_up_point,
    pickup,
    dropoff,
  } = payload;
  // Raw pickup/dropoff inputs â€” may be UUID string or object {name, lat, lng}
  const rawPickupInput = pickup_point ?? pick_up_point ?? pickup ?? payload.pickup ?? payload.pickup_point ?? null;
  const rawDropoffInput = drop_off_point ?? dropoff_point ?? dropoff ?? payload.dropoff ?? payload.dropoff_point ?? payload.dropOffPoint ?? null;

  const user = await User.findByPk(passengerId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  if ([USER_STATUS.SUSPENDED, USER_STATUS.BANNED].includes(user.status)) {
    throw ApiErrors.forbidden('ACCOUNT_IS_SUSPENDED_YOU_CANNOT_BOOK_TRIPS');
  }

  // Unified seat selection: `seat_numbers` is a mandatory list with
  // 1..N seats. Each seat must be a locked seat held by this passenger â€”
  // otherwise the booking only decrements the counter and the seat rows
  // never change state.
  if (payload.seat_number !== undefined && payload.seat_number !== null) {
    throw ApiErrors.validation('SEAT_NUMBER_DEPRECATED_USE_SEAT_NUMBERS');
  }
  if (seat_numbers === undefined || seat_numbers === null) {
    throw ApiErrors.validation('SEAT_NUMBERS_IS_REQUIRED');
  }
  const list = Array.isArray(seat_numbers) ? seat_numbers : [seat_numbers];
  const lockedSeats = [...new Set(list.map(Number))];
  if (
    lockedSeats.length === 0 ||
    lockedSeats.length !== list.length ||
    lockedSeats.some((n) => !Number.isInteger(n) || n < 1)
  ) {
    throw ApiErrors.validation('SEAT_NUMBERS_MUST_BE_POSITIVE_INTEGERS');
  }

  const requestedSeats = lockedSeats.length;
  if (seats !== undefined && seats !== null && Number(seats) !== requestedSeats) {
    throw ApiErrors.validation('SEATS_COUNT_MUST_MATCH_LOCKED_SEAT_NUMBERS');
  }

  const trip = await Trip.findByPk(trip_id, {
    include: [{ model: TripStop, as: 'stops' }],
  });
  if (!trip) throw ApiErrors.notFound('TRIP_NOT_FOUND');
  if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(trip.status) || hasTripDeparted(trip)) {
    throw ApiErrors.conflict('TRIP_NOT_BOOKABLE');
  }

  if (Number(agreed_fare) !== Number(trip.farePerSeat)) {
    throw ApiErrors.validation('AGREED_FARE_DOES_NOT_MATCH_THE_CURRENT_TRIP_FARE');
  }

  // Resolve the chosen drop-off and pickup points.
  // Passenger may provide:
  //  - UUID referencing an existing TripStop (pickup_point/drop_off_point as string)
  //  - Object with name+lat+lng created at booking time {name, lat, lng, city}
  const stops = (trip.stops || []).slice().sort((a, b) => a.stopOrder - b.stopOrder);

  const isUuid = (v) => typeof v === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v);
  const extractNameLatLng = (input) => {
    if (!input || typeof input !== 'object') return null;
    const name = input.name ?? input.stop_name ?? input.city ?? null;
    const latRaw = input.lat ?? input.stop_lat ?? input.latitude ?? null;
    const lngRaw = input.lng ?? input.stop_lng ?? input.longitude ?? null;
    if (name == null && latRaw == null && lngRaw == null) return null;
    return {
      name: name ? String(name).trim() : null,
      lat: latRaw != null ? String(latRaw) : null,
      lng: lngRaw != null ? String(lngRaw) : null,
    };
  };

  let resolvedDropoffPlace = dropoff_place || null;
  let resolvedDropoffLat = null;
  let resolvedDropoffLng = null;
  let resolvedDropoffOrder = null;
  if (rawDropoffInput != null) {
    if (isUuid(rawDropoffInput)) {
      const stop = stops.find((s) => s.id === rawDropoffInput);
      if (!stop) throw ApiErrors.custom('DROP_OFF_POINT_NOT_ON_TRIP', 409, 'DROP_OFF_POINT_NOT_ON_TRIP');
      resolvedDropoffPlace = stop.stopName || stop.city || dropoff_place || null;
      resolvedDropoffLat = stop.lat ?? stop.stopLat ?? null;
      if (resolvedDropoffLat != null) resolvedDropoffLat = String(resolvedDropoffLat);
      resolvedDropoffLng = stop.lng ?? stop.stopLng ?? null;
      if (resolvedDropoffLng != null) resolvedDropoffLng = String(resolvedDropoffLng);
      resolvedDropoffOrder = stop.stopOrder;
    } else if (typeof rawDropoffInput === 'object') {
      const ex = extractNameLatLng(rawDropoffInput);
      if (ex) {
        resolvedDropoffPlace = ex.name || dropoff_place || null;
        resolvedDropoffLat = ex.lat;
        resolvedDropoffLng = ex.lng;
        resolvedDropoffOrder = null;
      }
    }
  }

  let resolvedPickupPlace = null;
  let resolvedPickupLat = null;
  let resolvedPickupLng = null;
  let resolvedPickupOrder = null;
  if (rawPickupInput != null) {
    if (isUuid(rawPickupInput)) {
      const stop = stops.find((s) => s.id === rawPickupInput);
      if (!stop) throw ApiErrors.custom('PICKUP_POINT_NOT_ON_TRIP', 409, 'PICKUP_POINT_NOT_ON_TRIP');
      resolvedPickupPlace = stop.stopName || stop.city || null;
      resolvedPickupLat = stop.lat ?? stop.stopLat ?? null;
      if (resolvedPickupLat != null) resolvedPickupLat = String(resolvedPickupLat);
      resolvedPickupLng = stop.lng ?? stop.stopLng ?? null;
      if (resolvedPickupLng != null) resolvedPickupLng = String(resolvedPickupLng);
      resolvedPickupOrder = stop.stopOrder;
    } else if (typeof rawPickupInput === 'object') {
      const ex = extractNameLatLng(rawPickupInput);
      if (ex) {
        resolvedPickupPlace = ex.name || null;
        resolvedPickupLat = ex.lat;
        resolvedPickupLng = ex.lng;
        resolvedPickupOrder = null;
      }
    }
  }

  // spec 013: pickup model. Default = trip origin; stop ids auto-accept;
  // custom points pass the shared distance/detour validator (rejects block booking).
  let pickupPoint = {
    pickupType: PICKUP_TYPE.CUSTOM,
    pickupStopId: null,
    label: trip.originCity,
    city: trip.originCity,
    area: trip.originArea || null,
    lat: trip.originLat != null ? Number(trip.originLat) : null,
    lng: trip.originLng != null ? Number(trip.originLng) : null,
    detourSeconds: 0,
  };
  if (rawPickupInput != null) {
    if (isUuid(rawPickupInput)) {
      const checked = await pickupService.validatePickup(trip_id, { pickup_type: PICKUP_TYPE.STOP, pickup_stop_id: rawPickupInput });
      const stop = await TripStop.findByPk(rawPickupInput);
      pickupPoint = {
        pickupType: PICKUP_TYPE.STOP,
        pickupStopId: rawPickupInput,
        label: checked.point.label || resolvedPickupPlace,
        city: (stop && stop.city) || null,
        area: null,
        lat: checked.point.lat,
        lng: checked.point.lng,
        detourSeconds: 0,
      };
    } else if (typeof rawPickupInput === 'object') {
      // Explicit stop references are still validated against the trip.
      if (payload.pickup_stop_id) {
        const checked = await pickupService.validatePickup(trip_id, {
          pickup_type: PICKUP_TYPE.STOP,
          pickup_stop_id: payload.pickup_stop_id,
        });
        pickupPoint = {
          pickupType: PICKUP_TYPE.STOP,
          pickupStopId: payload.pickup_stop_id,
          label: (checked.point && checked.point.label) || resolvedPickupPlace,
          city: (checked.point && checked.point.city) || null,
          area: null,
          lat: checked.point ? checked.point.lat : null,
          lng: checked.point ? checked.point.lng : null,
          detourSeconds: 0,
        };
      } else if (resolvedPickupLat != null && resolvedPickupLng != null) {
        // Custom points are accepted as-is for now (no distance/detour
        // rejection). The post-booking route recompute adds this point to
        // the trip route, and rankPickups orders it along the route.
        pickupPoint = {
          pickupType: PICKUP_TYPE.CUSTOM,
          pickupStopId: null,
          label: resolvedPickupPlace || trip.originCity,
          city: null,
          area: null,
          lat: Number(resolvedPickupLat),
          lng: Number(resolvedPickupLng),
          detourSeconds: 0,
        };
      }
    }
  }

  // Could the booking be satisfied right now? (re-checked atomically below)
  if (requestedSeats > Number(trip.availableSeats)) {
    throw ApiErrors.custom('NOT_ENOUGH_AVAILABLE_SEATS_ON_THE_SELECTED_TRIP', 409, 'NOT_ENOUGH_AVAILABLE_SEATS_ON_THE_SELECTED_TRIP');
  }

  // Mandatory locked-seat path: explicit seat locks + specific seat rows.
  const hasLockedSeats = true;

  let seatRows = [];
  if (hasLockedSeats) {
    for (const n of lockedSeats) {
      const lockStatus = await checkSeatLock(trip_id, n);
      if (!lockStatus.locked || lockStatus.passengerId !== passengerId) {
        throw ApiErrors.custom('SEAT_LOCK_EXPIRED_OR_NOT_HELD', 404, 'SEAT_LOCK_EXPIRED');
      }
    }
    const { Op } = require('sequelize');
    seatRows = await TripSeat.findAll({ where: { tripId: trip_id, seatNumber: { [Op.in]: lockedSeats } } });
    if (seatRows.length !== lockedSeats.length) {
      throw ApiErrors.notFound('SEAT_NOT_FOUND_ON_THIS_TRIP');
    }
    for (const row of seatRows) {
      if (row.seatType !== SEAT_TYPE.AVAILABLE) {
        throw ApiErrors.conflict('SEAT_ALREADY_BOOKED');
      }
    }
  }

  const referenceCode = await uniqueBookingCode();

  const booking = await sequelize.transaction(async (t) => {
    const freshTrip = await Trip.findByPk(trip_id, { transaction: t, lock: t.LOCK.UPDATE });
    if (![TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(freshTrip.status) || hasTripDeparted(freshTrip)) {
      throw ApiErrors.conflict('TRIP_NOT_BOOKABLE');
    }

    const remainingSeats = Number(freshTrip.availableSeats) - requestedSeats;
    if (remainingSeats < 0) {
      throw ApiErrors.custom('NOT_ENOUGH_AVAILABLE_SEATS_ON_THE_SELECTED_TRIP', 409, 'NOT_ENOUGH_AVAILABLE_SEATS_ON_THE_SELECTED_TRIP');
    }

    if (hasLockedSeats) {
      for (const row of seatRows) {
        row.seatType = SEAT_TYPE.UNAVAILABLE;
        await row.save({ transaction: t });
      }
    }

    const row = await Booking.create(
      {
        tripId: trip_id,
        passengerId,
        seatNumber: hasLockedSeats ? lockedSeats[0] : null,
        seatNumbers: hasLockedSeats ? lockedSeats : null,
        seatsBooked: requestedSeats,
        agreedFare: agreed_fare,
        currency: 'JOD',
        pickupPlace: resolvedPickupPlace ?? pickupPoint.label,
        pickupLat: resolvedPickupLat ?? pickupPoint.lat,
        pickupLng: resolvedPickupLng ?? pickupPoint.lng,
        pickupOrder: resolvedPickupOrder,
        pickupType: pickupPoint.pickupType,
        pickupStopId: pickupPoint.pickupStopId,
        pickupLabel: pickupPoint.label,
        pickupCity: pickupPoint.city,
        pickupArea: pickupPoint.area,
        detourSeconds: pickupPoint.detourSeconds,
        pickupStatus: PICKUP_STATUS.PENDING,
        dropoffPlace: resolvedDropoffPlace,
        dropoffLat: resolvedDropoffLat,
        dropoffLng: resolvedDropoffLng,
        dropoffOrder: resolvedDropoffOrder,
        dropoffDeadline: parseOptionalTimezoneAware(dropoff_deadline),
        status: BOOKING_STATUS.CONFIRMED,
        paymentStatus: PAYMENT_STATUS.PENDING,
        referenceCode,
        cancelledBy: null,
      },
      { transaction: t }
    );

    freshTrip.availableSeats = remainingSeats;
    if (remainingSeats === 0 && freshTrip.status === TRIP_STATUS.PUBLISHED) {
      freshTrip.status = TRIP_STATUS.FULL;
    }
    await freshTrip.save({ transaction: t });

    return row;
  });

  auditService.track({
    action: 'booking.created',
    resourceType: 'booking',
    resourceId: booking.id,
    actorId: passengerId,
    actorType: 'passenger',
    payload: { trip_id, seat_number: hasLockedSeats ? lockedSeats[0] : null, seat_numbers: hasLockedSeats ? lockedSeats : [], seats: requestedSeats, reference_code: booking.referenceCode },
  });

  await tripEventService.record({
    tripId: trip.id,
    bookingId: booking.id,
    passengerId,
    eventType: 'booking.created',
    toStatus: booking.status,
    actorId: passengerId,
    actorRole: 'passenger',
    details: {
      booking_no: booking.referenceCode,
      seats: Number(booking.seatsBooked),
      seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
      fare: Number(booking.agreedFare),
      pickup: booking.pickupLabel || booking.pickupPlace || null,
      pickup_city: booking.pickupCity || null,
      dropoff: booking.dropoffPlace || null,
      passenger_name: user.fullName || null,
      passenger_phone: user.phone || null,
    },
    occurredAt: booking.createdAt || booking.createdat || new Date(),
  });

  // Consume the seat locks now that the seats are booked â€” otherwise they
  // linger until TTL expiry and the seats keep showing as locked.
  if (hasLockedSeats) {
    for (const n of lockedSeats) {
      try {
        await releaseSeatLock(trip_id, n);
      } catch (_err) {
        // best-effort per seat
      }
    }
  }

  // Best-effort: passenger home cache should reflect the new booking/trip.
  try {
    await deleteKey(REDIS_KEYS.PASSENGER_HOME(passengerId));
  } catch (err) {
    console.warn('[bookingService] passenger home cache invalidation failed:', err.message);
  }

  // Best-effort: the driver's home shows the new booking (seats/capacity).
  try {
    await deleteKey(REDIS_KEYS.DRIVER_HOME(trip.driverId));
  } catch (err) {
    console.warn('[bookingService] driver home cache invalidation failed:', err.message);
  }

  // Tell both homes over socket.io so open clients refresh immediately.
  try {
    realtimeService.emitToUser(passengerId, 'home:invalidate', { trip_id });
    realtimeService.emitToUser(trip.driverId, 'home:invalidate', { trip_id });
  } catch (_err) {
    // socket layer offline (e.g. tests) â€” ignore
  }

  const routeLabel = `${trip.originCity} - ${trip.destinationCity}`;
  await Promise.allSettled([
    notificationService.sendToUser(user, 'BOOKING_CONFIRMED_PASSENGER', {      channels: ['in_app', 'push'],
      vars: {
        reference_code: booking.referenceCode,
        origin: trip.originCity,
        destination: trip.destinationCity,
      },
    }),
    notifyDriver(trip, 'BOOKING_CONFIRMED_DRIVER', {
      passenger: user.fullName,
      seat_number: hasLockedSeats ? lockedSeats[0] : null,
      seat_numbers: hasLockedSeats ? lockedSeats : [],
      seats: requestedSeats,
      route: routeLabel,
    }),
  ]);

  // spec 013: route recompute is best-effort AFTER the booking succeeded (O8).
  // Driver learns the new pickup; live viewers refetch on route_updated.
  try {
    const recomputed = await routeService.computeTripRoute(trip_id);
    if (recomputed.ok) {
      try {
        realtimeService.emitToRoom(`trip:${trip_id}`, 'tracking:route_updated', { route_version: recomputed.routeVersion });
      } catch (_err) {
        // socket layer offline (e.g. tests) â€” ignore
      }
    }
  } catch (err) {
    console.warn('[bookingService] post-booking recompute failed:', err.message);
  }
  try {
    await notifyDriver(trip, 'PICKUP_ADDED', { passenger: user.fullName, route: routeLabel });
  } catch (err) {
    console.warn('[bookingService] pickup_added notification failed:', err.message);
  }

  const fullTrip = await Trip.findByPk(trip_id, {
    include: [
      { model: User, as: 'driver', attributes: ['id', 'fullName', 'phone', 'avgRating', 'avatarUrl'] },
      { model: TripStop, as: 'stops', separate: true, order: [['stopOrder', 'ASC']] },
      { model: TripAttribute, as: 'attributes', separate: true },
      { model: Vehicle, as: 'vehicle', attributes: ['id', 'vehicleType', 'manufacturer', 'model', 'modelYear', 'plateNumber', 'color', 'seats'] },
    ],
  });
  return serializePassengerDetail(booking, fullTrip, user);
}

function serializePassengerDetail(booking, trip, passenger) {
  const ratingRow = (booking.ratings || [])[0];
  const tripVehicle = trip && trip.vehicle;
  return {
    id: booking.id,
    reference_code: booking.referenceCode,
    status: booking.status,
    payment_status: booking.paymentStatus,
    ...rideFields(booking, trip ? trip.status : null),
    seats_booked: booking.seatsBooked,
    seat_number: booking.seatNumber,
    seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
    agreed_fare: Number(booking.agreedFare),
    currency: booking.currency,
    pickup_place: booking.pickupPlace || null,
    pickup_lat: booking.pickupLat != null ? Number(booking.pickupLat) : null,
    pickup_lng: booking.pickupLng != null ? Number(booking.pickupLng) : null,
    pickup_order: booking.pickupOrder != null ? Number(booking.pickupOrder) : null,
    dropoff_place: booking.dropoffPlace,
    dropoff_lat: booking.dropoffLat != null ? Number(booking.dropoffLat) : null,
    dropoff_lng: booking.dropoffLng != null ? Number(booking.dropoffLng) : null,
    dropoff_order: booking.dropoffOrder != null ? Number(booking.dropoffOrder) : null,
    dropoff_deadline: booking.dropoffDeadline,
    cancellation_reason: booking.cancellationReason,
    cancelled_at: booking.cancelledAt,
    completed_at: booking.completedAt,
    dropped_off_at: booking.droppedOffAt,
    booking_created_at: booking.createdat || booking.createdAt,
    trip: trip
      ? {
          ...tripLocationData(trip),
          price: Number(trip.farePerSeat),
          ...toTripDetails(trip),
        }
      : null,
    driver:
      trip && trip.driver
        ? {
            id: trip.driver.id,
            full_name: trip.driver.fullName,
            phone_masked: maskPhone(trip.driver.phone),
            rating: Number(trip.driver.avgRating) || 0,
            image: trip.driver.avatarUrl,
          }
        : null,
    vehicle: tripVehicle
      ? {
          vehicle_id: tripVehicle.id,
          type: tripVehicle.vehicleType,
          make_model: [tripVehicle.manufacturer, tripVehicle.model].filter(Boolean).join(' '),
          year: tripVehicle.modelYear,
          plate: tripVehicle.plateNumber,
          color: tripVehicle.color,
          seats: tripVehicle.seats,
          total_seats: tripVehicle.seats,
        }
      : null,
    passenger: passenger
      ? { id: passenger.id, full_name: passenger.fullName }
      : null,
    passenger_rating: ratingRow ? Number(ratingRow.stars) : null,
  };
}

// Bring active bookings in line with their trip's terminal state so reads
// return the CURRENT status, not a stale snapshot. Runs after the expiry
// sweep (which handles time-based close-out) and covers drift where the
// trip was driver-cancelled/completed but a booking row missed the update.
// Terminal bookings are never touched; NO_SHOW rows (expiry path) are kept.
async function syncBookingsWithTripStatus(passengerId) {
  const active = await Booking.findAll({
    where: { passengerId, status: { [Op.in]: [BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED] } },
    include: [{ model: Trip, as: 'trip', attributes: ['id', 'driverId', 'status'] }],
  });
  for (const booking of active) {
    const tripStatus = booking.trip && booking.trip.status;
    try {
      if (tripStatus === TRIP_STATUS.CANCELLED || tripStatus === TRIP_STATUS.ABANDONED) {
        await booking.update({
          status: BOOKING_STATUS.CANCELLED,
          cancellationReason: booking.cancellationReason || (tripStatus === TRIP_STATUS.ABANDONED ? 'trip_abandoned' : 'Trip cancelled by driver'),
          cancelledBy: booking.cancelledBy || (booking.trip ? booking.trip.driverId : null),
          cancelledAt: booking.cancelledAt || new Date(),
        });
      } else if (tripStatus === TRIP_STATUS.COMPLETED) {
        const boarded = Boolean(booking.passengerStartedAt)
          || ['picked_up', 'dropped_off'].includes(booking.pickupStatus);
        await booking.update({
          status: boarded ? BOOKING_STATUS.COMPLETED : BOOKING_STATUS.NO_SHOW,
          ...(boarded
            ? {
                paymentStatus: booking.paymentStatus === PAYMENT_STATUS.PENDING ? 'paid_cash' : booking.paymentStatus,
                completedAt: booking.completedAt || new Date(),
                droppedOffAt: booking.droppedOffAt || new Date(),
              }
            : {}),
        });
      }
    } catch (err) {
      console.warn('[bookingService] booking status sync failed:', err.message);
    }
  }
}

/**
 * Passenger bookings list (GET /bookings).
 * Filters: `status`, `trip_id`, plus spec 013 fixes:
 * - `today=true` â€” only bookings whose trip runs on the Jordan calendar day
 *   (recurrence-aware, same definition as the driver my-trips filter);
 * - `requested=true` â€” only bookings created from this passenger's accepted
 *   ride-request offers (the offer row is the request->booking link).
 * Both narrow the trip side BEFORE pagination so counts stay correct.
 */
async function listForPassenger(passengerId, filters = {}) {
  const { status, trip_id, today, requested } = filters;
  const todayFilter = parseQueryBoolean(today) === true;
  const requestedFilter = parseQueryBoolean(requested) === true;
  const { page, limit, offset } = parsePagination(filters);

  // Expiry sweep first: a stale trip must read back in its terminal state.
  const liveTripIds = (
    await Booking.findAll({
      where: { passengerId, status: { [Op.in]: [BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED] } },
      attributes: ['tripId'],
    })
  ).map((b) => b.tripId);
  await sweepStaleTrips(liveTripIds);
  // Then reconcile any drift vs the trip's current status BEFORE filtering,
  // so `?status=` sees the fresh values.
  await syncBookingsWithTripStatus(passengerId);

  const where = { passengerId };
  if (status) where.status = status;
  if (trip_id) where.tripId = trip_id;

  if (todayFilter || requestedFilter) {
    // Scope every narrowing to trips the passenger actually has bookings on.
    const myTripIds = [
      ...new Set(
        (
          await Booking.findAll({
            where: { passengerId },
            attributes: ['tripId'],
            raw: true,
          })
        ).map((r) => r.tripId).filter(Boolean)
      ),
    ];
    let allowedTripIds = myTripIds;
    if (todayFilter && allowedTripIds.length > 0) {
      const todayTrips = await Trip.findAll({
        where: { id: { [Op.in]: allowedTripIds }, ...buildTodayTripsWhere() },
        attributes: ['id'],
        raw: true,
      });
      allowedTripIds = todayTrips.map((t) => t.id);
    }
    if (requestedFilter) {
      // Bookings materialized from THIS passenger's accepted ride requests.
      const offers = await RequestOffer.findAll({
        where: { status: REQUEST_OFFER_STATUS.ACCEPTED, bookingId: { [Op.ne]: null } },
        include: [{ model: RideRequest, as: 'rideRequest', attributes: [], required: true, where: { passengerId } }],
        attributes: ['bookingId'],
        raw: true,
      });
      const requestedBookingIds = [...new Set(offers.map((o) => o.bookingId).filter(Boolean))];
      // Narrow on the booking id itself: the offer points at the exact
      // booking the request materialized into.
      where.id = { [Op.in]: requestedBookingIds };
    }
    if (todayFilter) {
      // An explicit trip_id still applies on top of the today window.
      if (trip_id) {
        where.tripId = allowedTripIds.includes(trip_id) ? trip_id : { [Op.in]: [] };
      } else {
        where.tripId = { [Op.in]: allowedTripIds };
      }
    }
  }

  const { rows, count } = await Booking.findAndCountAll({
    where,
    include: [
      {
        model: Trip,
        as: 'trip',
        include: [
          { model: User, as: 'driver', attributes: ['id', 'fullName', 'phone', 'avgRating', 'avatarUrl'] },
          { model: TripStop, as: 'stops', separate: true, order: [['stopOrder', 'ASC']] },
          { model: TripAttribute, as: 'attributes', separate: true },
          { model: Vehicle, as: 'vehicle', attributes: ['id', 'vehicleType', 'manufacturer', 'model', 'modelYear', 'plateNumber', 'color', 'seats'] },
        ],
      },
      { model: Rating, as: 'ratings', attributes: ['stars'], where: { raterId: passengerId }, required: false },
    ],
    order: [[{ model: Trip, as: 'trip' }, 'departureTime', 'ASC']],
    offset,
    limit,
  });

  return {
    data: rows.map((b) => serializePassengerDetail(b, b.trip, null)),
    pagination: buildPagination(count, page, limit),
  };
}

async function getForPassenger(passengerId, bookingId) {
  const fetchBooking = () =>
    Booking.findByPk(bookingId, {
      include: [
        {
          model: Trip,
          as: 'trip',
          include: [
            { model: User, as: 'driver', attributes: ['id', 'fullName', 'phone', 'avgRating', 'avatarUrl'] },
            { model: TripStop, as: 'stops', separate: true, order: [['stopOrder', 'ASC']] },
            { model: TripAttribute, as: 'attributes', separate: true },
            { model: Vehicle, as: 'vehicle', attributes: ['id', 'vehicleType', 'manufacturer', 'model', 'modelYear', 'plateNumber', 'color', 'seats'] },
          ],
        },
        { model: User, as: 'passenger', attributes: ['id', 'fullName'] },
        { model: Rating, as: 'ratings', attributes: ['stars'], where: { raterId: passengerId }, required: false },
      ],
    });
  let booking = await fetchBooking();
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (booking.passengerId !== passengerId) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_VIEW_YOUR_OWN_BOOKINGS');
  }

  // Return the post-expiry version when the trip already aged out.
  const swept = await sweepStaleTrips([booking.tripId]);
  if (swept.touched > 0) booking = await fetchBooking();

  // Reconcile drift vs the trip's terminal state (cancelled/completed).
  await syncBookingsWithTripStatus(passengerId);
  booking = await fetchBooking();

  return { booking: serializePassengerDetail(booking, booking.trip, booking.passenger) };
}

async function cancelBooking(passengerId, bookingId) {
  const user = await User.findByPk(passengerId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');

  const booking = await Booking.findByPk(bookingId, {
    include: [
      {
        model: Trip,
        as: 'trip',
        attributes: ['id', 'driverId', 'originCity', 'destinationCity', 'departureTime', 'availableSeats', 'status'],
      },
    ],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (booking.passengerId !== passengerId) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_CANCEL_YOUR_OWN_BOOKINGS');
  }
  if ([BOOKING_STATUS.CANCELLED, BOOKING_STATUS.COMPLETED].includes(booking.status)) {
    throw ApiErrors.conflict('BOOKING_IS_ALREADY_COMPLETED_OR_CANCELLED');
  }

  const departureTime = new Date(booking.trip.departureTime).getTime();
  const hoursUntilDeparture = (departureTime - Date.now()) / (1000 * 60 * 60);
  if (hoursUntilDeparture < 1) {
    throw ApiErrors.custom(
      'CANCELLATIONS_ARE_ALLOWED_UP_TO_ONE_HOUR_BEFORE_DEPARTURE',
      409,
      'CANCELLATION_WINDOW_CLOSED'
    );
  }

  await sequelize.transaction(async (t) => {
    await booking.update(
      {
        status: BOOKING_STATUS.CANCELLED,
        cancellationReason: 'cancelled_by_passenger',
        cancelledAt: new Date(),
        cancelledBy: passengerId,
      },
      { transaction: t }
    );

    const freshTrip = await Trip.findByPk(booking.tripId, { transaction: t, lock: t.LOCK.UPDATE });
    freshTrip.availableSeats += booking.seatsBooked;
    if (
      freshTrip.status === TRIP_STATUS.FULL &&
      freshTrip.availableSeats > 0 &&
      freshTrip.availableSeats <= freshTrip.totalSeats
    ) {
      freshTrip.status = TRIP_STATUS.PUBLISHED;
    }
    await freshTrip.save({ transaction: t });

    const seat = await TripSeat.findOne({
      where: { tripId: booking.tripId, seatNumber: booking.seatNumber },
      transaction: t,
    });
    if (seat) {
      seat.seatType = SEAT_TYPE.AVAILABLE;
      await seat.save({ transaction: t });
    }

    // Multi-seat bookings: restore every assigned row (legacy seatNumber is
    // the first element, covered below for backward compatibility).
    const bookedSeats = booking.seatNumbers && booking.seatNumbers.length > 0
      ? booking.seatNumbers
      : (booking.seatNumber != null ? [booking.seatNumber] : []);
    if (bookedSeats.length > 1) {
      const { Op } = require('sequelize');
      const rows = await TripSeat.findAll({
        where: { tripId: booking.tripId, seatNumber: { [Op.in]: bookedSeats } },
        transaction: t,
      });
      for (const row of rows) {
        if (row.seatType !== SEAT_TYPE.AVAILABLE) {
          row.seatType = SEAT_TYPE.AVAILABLE;
          await row.save({ transaction: t });
        }
      }
    }
  });

  if (booking.seatNumber !== null && booking.seatNumber !== undefined) {
    await releaseSeatLock(booking.tripId, booking.seatNumber).catch(() => {});
  }
  if (booking.seatNumbers && booking.seatNumbers.length > 1) {
    for (const n of booking.seatNumbers) {
      try {
        await releaseSeatLock(booking.tripId, n);
      } catch (_err) {
        // best-effort per seat
      }
    }
  }

  auditService.track({
    action: 'booking.cancelled',
    resourceType: 'booking',
    resourceId: booking.id,
    actorId: passengerId,
    actorType: 'passenger',
    payload: { trip_id: booking.tripId, reference_code: booking.referenceCode },
  });

  await tripEventService.record({
    tripId: booking.tripId,
    bookingId: booking.id,
    passengerId,
    eventType: 'booking.cancelled',
    toStatus: BOOKING_STATUS.CANCELLED,
    actorId: passengerId,
    actorRole: 'passenger',
    details: {
      reason: 'cancelled_by_passenger',
      booking_no: booking.referenceCode,
      passenger_name: user.fullName || null,
      passenger_phone: user.phone || null,
      seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
    },
  });

  await notifyDriver(booking.trip, 'BOOKING_CANCELLED_DRIVER', {
    passenger: user.fullName,
    seat_number: booking.seatNumber,
    seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
    route: `${booking.trip.originCity} - ${booking.trip.destinationCity}`,
  });

  // spec 013 (O2): after departure only the pickup is skipped â€” no re-routing.
  // Before departure, recompute best-effort and tell the driver + room.
  if ([TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.ONGOING].includes(booking.trip.status)) {
    try {
      await notifyDriver(booking.trip, 'PICKUP_CANCELLED', { route: `${booking.trip.originCity} - ${booking.trip.destinationCity}` });
    } catch (err) {
      console.warn('[bookingService] pickup_cancelled notification failed:', err.message);
    }
  } else {
    try {
      const recomputed = await routeService.computeTripRoute(booking.tripId);
      if (recomputed.ok) {
        try {
          realtimeService.emitToRoom(`trip:${booking.tripId}`, 'tracking:route_updated', { route_version: recomputed.routeVersion });
        } catch (_err) {
          // socket layer offline (e.g. tests) â€” ignore
        }
      }
    } catch (err) {
      console.warn('[bookingService] post-cancel recompute failed:', err.message);
    }
    try {
      await notifyDriver(booking.trip, 'PICKUP_CANCELLED', { route: `${booking.trip.originCity} - ${booking.trip.destinationCity}` });
    } catch (err) {
      console.warn('[bookingService] pickup_cancelled notification failed:', err.message);
    }
  }

  await homeService.invalidateHomeForTrip(booking.tripId, booking.trip.driverId);

  return { booking: { id: booking.id, status: booking.status, cancelled_at: booking.cancelledAt } };
}

/**
 * Ride-start confirmation. The booking's passenger confirms they boarded;
 * the trip's driver may also confirm it for them (e.g. the passenger forgot
 * to tap, or has no connection â€” the driver's pickup flow stays unblocked).
 */
async function startRide(actorId, bookingId) {
  const booking = await Booking.findByPk(bookingId, {
    include: [{ model: Trip, as: 'trip', attributes: ['id', 'driverId', 'status', 'originCity', 'destinationCity'] }],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  const isPassenger = booking.passengerId === actorId;
  const isDriver = Boolean(booking.trip) && booking.trip.driverId === actorId;
  if (!isPassenger && !isDriver) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_CONFIRM_YOUR_OWN_RIDE');
  }
  const actorRole = isPassenger ? 'passenger' : 'driver';
  // Moderation gate applies to the driver side only â€” passengers keep their
  // own confirmation path even when the driver's account is stopped.
  if (actorRole === 'driver') await ensureOperational(await loadDriverUser(actorId));
  if (booking.status === BOOKING_STATUS.CANCELLED || booking.status === BOOKING_STATUS.NO_SHOW) {
    throw ApiErrors.custom('RIDE_IS_NOT_ACTIVE', 409, 'RIDE_IS_NOT_ACTIVE');
  }
  const tripStatus = booking.trip ? booking.trip.status : null;
  if ([TRIP_STATUS.CANCELLED, TRIP_STATUS.ABANDONED].includes(tripStatus)) {
    throw ApiErrors.custom('TRIP_IS_NO_LONGER_ACTIVE', 409, 'TRIP_IS_NO_LONGER_ACTIVE');
  }
  if ([TRIP_STATUS.PUBLISHED, TRIP_STATUS.FULL].includes(tripStatus)) {
    throw ApiErrors.custom('TRIP_HAS_NOT_STARTED_YET', 409, 'TRIP_HAS_NOT_STARTED_YET');
  }

  if (booking.passengerStartedAt) {
    return serializeRideConfirmation(booking, actorRole);
  }

  const now = new Date();
  const patch = { passengerStartedAt: now };
  if ([PICKUP_STATUS.PENDING, PICKUP_STATUS.ARRIVED, PICKUP_STATUS.MISSED].includes(booking.pickupStatus)) {
    patch.pickupStatus = PICKUP_STATUS.PICKED_UP;
    patch.pickedUpAt = booking.pickedUpAt || now;
  }
  await booking.update(patch);

  const passenger = await User.findByPk(booking.passengerId, { attributes: ['id', 'fullName', 'phone'] });
  await tripEventService.record({
    tripId: booking.tripId,
    bookingId: booking.id,
    passengerId: booking.passengerId,
    eventType: 'booking.passenger_boarded',
    toStatus: PICKUP_STATUS.PICKED_UP,
    actorId,
    actorRole,
    details: {
      booking_no: booking.referenceCode,
      passenger_name: passenger ? passenger.fullName : null,
      passenger_phone: passenger ? passenger.phone : null,
      seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
      source: actorRole === 'passenger' ? 'passenger_confirmation' : 'driver_confirmation',
    },
    occurredAt: now,
  });

  emitRideStatus(booking, 'started', actorRole);
  auditService.track({
    action: 'booking.ride_started',
    resourceType: 'booking',
    resourceId: booking.id,
    actorId,
    actorType: actorRole,
    payload: { trip_id: booking.tripId },
  });
  return serializeRideConfirmation(booking, actorRole);
}

/**
 * Ride-end confirmation ("passenger finished the ride"). The booking's
 * passenger confirms they left the vehicle â€” and the trip's driver can send
 * the same confirmation for them: it completes the booking from the
 * passenger's side, unlocks passenger ratings and closes the post-trip
 * "awaiting end" state even when the passenger never tapped the button.
 */
async function endRide(actorId, bookingId) {
  const booking = await Booking.findByPk(bookingId, {
    include: [{ model: Trip, as: 'trip', attributes: ['id', 'driverId', 'status', 'originCity', 'destinationCity'] }],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  const isPassenger = booking.passengerId === actorId;
  const isDriver = Boolean(booking.trip) && booking.trip.driverId === actorId;
  if (!isPassenger && !isDriver) {
    throw ApiErrors.forbidden('YOU_CAN_ONLY_CONFIRM_YOUR_OWN_RIDE');
  }
  const actorRole = isPassenger ? 'passenger' : 'driver';
  // Moderation gate applies to the driver side only â€” passengers keep their
  // own confirmation path even when the driver's account is stopped.
  if (actorRole === 'driver') await ensureOperational(await loadDriverUser(actorId));
  const tripStatus = booking.trip ? booking.trip.status : null;
  if ([TRIP_STATUS.CANCELLED, TRIP_STATUS.ABANDONED].includes(tripStatus)) {
    throw ApiErrors.custom('TRIP_IS_NO_LONGER_ACTIVE', 409, 'TRIP_IS_NO_LONGER_ACTIVE');
  }
  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw ApiErrors.custom('RIDE_IS_NOT_ACTIVE', 409, 'RIDE_IS_NOT_ACTIVE');
  }
  // The driver already declared this passenger absent; restoring them to
  // completed is the post-trip confirm-passengers flow (was_on_trip: true).
  if (actorRole === 'driver' && booking.status === BOOKING_STATUS.NO_SHOW) {
    throw ApiErrors.custom('PASSENGER_IS_MARKED_AS_NO_SHOW', 409, 'PASSENGER_MARKED_NO_SHOW');
  }
  if (!booking.passengerStartedAt) {
    if (isPassenger) {
      throw ApiErrors.custom('PASSENGER_RIDE_NOT_STARTED', 409, 'PASSENGER_RIDE_NOT_STARTED');
    }
    // Driver-side confirmation implies boarding: finishing the ride proves
    // the passenger boarded, so record both ends of the journey.
  }
  if (booking.passengerEndedAt) {
    return serializeRideConfirmation(booking, actorRole);
  }

  const now = new Date();
  const patch = {
    passengerEndedAt: now,
    pickupStatus: PICKUP_STATUS.DROPPED_OFF,
    droppedOffAt: booking.droppedOffAt || now,
    status: BOOKING_STATUS.COMPLETED,
    completedAt: booking.completedAt || now,
    paymentStatus: booking.paymentStatus === PAYMENT_STATUS.PENDING
      ? PAYMENT_STATUS.PAID_CASH
      : booking.paymentStatus,
  };
  if (!booking.passengerStartedAt) {
    patch.passengerStartedAt = now;
    patch.pickedUpAt = booking.pickedUpAt || now;
  }
  await booking.update(patch);

  const passenger = await User.findByPk(booking.passengerId, { attributes: ['id', 'fullName', 'phone'] });
  await tripEventService.record({
    tripId: booking.tripId,
    bookingId: booking.id,
    passengerId: booking.passengerId,
    eventType: 'booking.passenger_left',
    toStatus: BOOKING_STATUS.COMPLETED,
    actorId,
    actorRole,
    details: {
      booking_no: booking.referenceCode,
      passenger_name: passenger ? passenger.fullName : null,
      passenger_phone: passenger ? passenger.phone : null,
      seat_numbers: booking.seatNumbers || (booking.seatNumber != null ? [booking.seatNumber] : []),
      source: actorRole === 'passenger' ? 'passenger_confirmation' : 'driver_confirmation',
    },
    occurredAt: now,
  });

  emitRideStatus(booking, 'ended', actorRole);
  auditService.track({
    action: 'booking.ride_ended',
    resourceType: 'booking',
    resourceId: booking.id,
    actorId,
    actorType: actorRole,
    payload: { trip_id: booking.tripId },
  });
  return serializeRideConfirmation(booking, actorRole);
}

function serializeRideConfirmation(booking, confirmedBy = 'passenger') {
  return {
    booking_id: booking.id,
    trip_id: booking.tripId,
    booking_status: booking.status,
    confirmed_by: confirmedBy,
    ...rideFields(booking),
  };
}

function emitRideStatus(booking, state, confirmedBy = 'passenger') {
  const payload = {
    trip_id: booking.tripId,
    booking_id: booking.id,
    state,
    booking_status: booking.status,
    confirmed_by: confirmedBy,
    ...rideFields(booking),
  };
  try {
    realtimeService.emitToRoom(`trip:${booking.tripId}`, 'tracking:ride_status', payload);
  } catch (_err) {
    // socket layer offline (e.g. tests) â€” ignore
  }
  if (state === 'started' || state === 'ended') {
    try {
      realtimeService.emitToRoom(`trip:${booking.tripId}`, 'tracking:pickup_status', {
        trip_id: booking.tripId,
        booking_id: booking.id,
        state: state === 'started' ? PICKUP_STATUS.PICKED_UP : PICKUP_STATUS.DROPPED_OFF,
      });
    } catch (_err) {
      // ignore
    }
  }
}

/**
 * Passenger changes their pickup before the cutoff (API10). Same shared
 * validation as booking; recompute + driver notify are best-effort.
 */
async function editPickup(passengerId, bookingId, input) {
  const booking = await Booking.findByPk(bookingId, {
    include: [{ model: Trip, as: 'trip' }],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');
  if (booking.passengerId !== passengerId) throw ApiErrors.forbidden('YOU_CAN_ONLY_EDIT_YOUR_OWN_BOOKINGS');
  if (booking.status !== BOOKING_STATUS.CONFIRMED) throw ApiErrors.conflict('BOOKING_IS_NOT_CONFIRMED');
  pickupService.assertBookable(booking.trip);

  const cutoffMs = mapsConfig.pickupEditCutoffMinutes * 60 * 1000;
  if (new Date(booking.trip.departureTime).getTime() - Date.now() < cutoffMs) {
    throw ApiErrors.custom('PICKUP_EDIT_CUTOFF_PASSED', 422, 'PICKUP_EDIT_CUTOFF_PASSED');
  }

  const type = (input && input.pickup_type) || (input && input.pickup_stop_id ? PICKUP_TYPE.STOP : PICKUP_TYPE.CUSTOM);
  const checked = await pickupService.validatePickup(booking.tripId, {
    pickup_type: type,
    pickup_stop_id: (input && input.pickup_stop_id) || null,
    lat: input && input.lat != null ? Number(input.lat) : null,
    lng: input && input.lng != null ? Number(input.lng) : null,
    pickup_label: input && (input.pickup_label || input.label),
  }, {});
  if (!checked.accepted) throw ApiErrors.custom(checked.reason, 422, checked.reason);

  await booking.update({
    pickupType: type,
    pickupStopId: (checked.point && checked.point.pickupStopId) || null,
    pickupLabel: (checked.point && checked.point.label) || null,
    pickupLat: checked.point.lat,
    pickupLng: checked.point.lng,
    detourSeconds: checked.detourSeconds,
    pickupStatus: PICKUP_STATUS.PENDING,
    arrivedAt: null,
    pickedUpAt: null,
  });

  try {
    const out = await routeService.computeTripRoute(booking.tripId);
    if (out.ok) {
      try {
        realtimeService.emitToRoom(`trip:${booking.tripId}`, 'tracking:route_updated', { route_version: out.routeVersion });
      } catch (_err) {
        // socket layer offline (e.g. tests) â€” ignore
      }
    }
  } catch (err) {
    console.warn('[bookingService] pickup-edit recompute failed:', err.message);
  }
  try {
    const driver = await User.findByPk(booking.trip.driverId);
    const passenger = await User.findByPk(passengerId, { attributes: ['fullName'] });
    if (driver) {
      await notificationService.sendToUser(driver, 'PICKUP_CHANGED', {
        channels: ['in_app', 'push'],
        vars: { passenger: (passenger && passenger.fullName) || 'A passenger', route: `${booking.trip.originCity} - ${booking.trip.destinationCity}` },
        data: { trip_id: booking.tripId, booking_id: booking.id },
      });
    }
  } catch (err) {
    console.warn('[bookingService] pickup_changed notification failed:', err.message);
  }
  auditService.track({ action: 'booking.pickup_changed', resourceType: 'booking', resourceId: booking.id, actorId: passengerId, actorType: 'passenger', payload: { trip_id: booking.tripId } });
  const eventPassenger = await User.findByPk(passengerId, { attributes: ['id', 'fullName', 'phone'] });
  await tripEventService.record({
    tripId: booking.tripId,
    bookingId: booking.id,
    passengerId,
    eventType: 'booking.pickup_updated',
    actorId: passengerId,
    actorRole: 'passenger',
    details: {
      booking_no: booking.referenceCode,
      pickup_type: type,
      pickup: booking.pickupLabel || booking.pickupPlace || null,
      detour_seconds: checked.detourSeconds,
      passenger_name: eventPassenger ? eventPassenger.fullName : null,
      passenger_phone: eventPassenger ? eventPassenger.phone : null,
    },
  });
  return { booking_id: booking.id, pickup_type: type, detour_seconds: checked.detourSeconds };
}

/**
 * Driver reveal for a confirmed booking (spec 012 US5). Only the booking's
 * passenger, the trip's driver, or an admin may read it, and only while the
 * booking is `confirmed`. PII (national ID, exact age) is returned here only.
 */
async function getDriverReveal(requesterId, requesterRole, bookingId) {
  const booking = await Booking.findByPk(bookingId, {
    include: [
      {
        model: Trip,
        as: 'trip',
        attributes: ['id', 'driverId', 'departureTime'],
        include: [
          {
            model: User,
            as: 'driver',
            attributes: ['id', 'fullName', 'phone', 'age', 'gender', 'avatarUrl', 'avgRating'],
          },
          { model: Vehicle, as: 'vehicle' },
        ],
      },
    ],
  });
  if (!booking) throw ApiErrors.notFound('BOOKING_NOT_FOUND');

  const isOwner = booking.passengerId === requesterId;
  const isDriver = booking.trip && booking.trip.driverId === requesterId;
  const isAdmin = requesterRole === 'admin';
  if (!isOwner && !isDriver && !isAdmin) {
    throw ApiErrors.custom('YOU_DO_NOT_HAVE_ACCESS_TO_THIS_BOOKING_DRIVER_PROFILE', 403, 'YOU_DO_NOT_HAVE_ACCESS_TO_THIS_BOOKING_DRIVER_PROFILE');
  }
  if (booking.status !== BOOKING_STATUS.CONFIRMED) {
    throw ApiErrors.custom('DRIVER_REVEAL_AVAILABLE_ONLY_AFTER_BOOKING_CONFIRMATION', 409, 'DRIVER_REVEAL_AVAILABLE_ONLY_AFTER_BOOKING_CONFIRMATION');
  }

  const driver = booking.trip && booking.trip.driver;
  if (!driver) throw ApiErrors.notFound('DRIVER_NOT_FOUND');

  const profile = await DriverProfile.findOne({ where: { driverId: driver.id } });
  const vehicle = booking.trip.vehicle || null;

  const nameParts = (driver.fullName || '').split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || '';
  const lastName = nameParts.slice(1).join(' ') || null;

  return {
    driver: {
      id: driver.id,
      first_name: firstName,
      last_name: lastName,
      phone: driver.phone,
      age: driver.age != null ? Number(driver.age) : null,
      gender: driver.gender,
      is_professional_driver: Boolean(profile && profile.professionalDriver),
      driver_stats: {
        punctuality_rate: profile && profile.punctualityRate != null ? Number(profile.punctualityRate) : null,
        completed_trips: profile ? Number(profile.totalTrips) || 0 : 0,
        rating: Number(driver.avgRating) || 0,
      },
      vehicle_details: vehicle
        ? {
            manufacturer: vehicle.manufacturer,
            model: vehicle.model,
            year: vehicle.modelYear,
            color: vehicle.color,
            plate_number: vehicle.plateNumber,
            seat_capacity: vehicle.seats,
          }
        : null,
    },
  };
}

module.exports = { listForDriver, getForDriver, createBooking, editPickup, listForPassenger, getForPassenger, cancelBooking, startRide, endRide, getDriverReveal };
export { listForDriver, getForDriver, createBooking, editPickup, listForPassenger, getForPassenger, cancelBooking, startRide, endRide, getDriverReveal };
export default module.exports;