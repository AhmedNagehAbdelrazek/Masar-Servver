// @ts-nocheck
import { Op } from 'sequelize';
import { Booking, Trip, TripSeat } from '../Models';
import { BOOKING_STATUS, TRIP_STATUS, SEAT_TYPE } from '../config/constants';
import { releaseSeatLock } from '../utils/seatLock';

const LIVE_TRIP_STATUSES = [
  TRIP_STATUS.PUBLISHED,
  TRIP_STATUS.FULL,
  TRIP_STATUS.IN_PROGRESS,
  TRIP_STATUS.ONGOING,
];

// The sweep also covers terminal trips: a cancelled/completed/abandoned trip
// can still carry GHOST seats (marked taken with no holding booking), and the
// seat map reads them. Active bookings (confirmed/completed/no-show) always
// hold their seats, so nothing historical that actually happened is rewritten.
const SWEPT_TRIP_STATUSES = [
  ...LIVE_TRIP_STATUSES,
  TRIP_STATUS.COMPLETED,
  TRIP_STATUS.CANCELLED,
  TRIP_STATUS.ABANDONED,
];

// Statuses that hold a seat — mirrors the seat-map ownership rules: no-show
// seats stay consumed by design; a cancelled booking never holds a seat.
const HOLDER_STATUSES = [
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.COMPLETED,
  BOOKING_STATUS.NO_SHOW,
];

/**
 * Seat-availability reconciliation (read: repair, seat-state only).
 *
 * Validates every live trip's seat rows against the bookings that actually
 * hold them and fixes drift WITHOUT committing anything beyond seat state:
 * - a seat left taken with no holding booking (e.g. a booking was cancelled
 *   out-of-band) becomes empty again — but only when it was originally
 *   bookable (was_available); driver-designated seats keep their designation;
 * - a seat held by an active booking that was never marked gets marked;
 * - the trip's availableSeats counter is recomputed from the seat rows;
 * - lingering Redis locks on repaired seats are released (best-effort).
 *
 * Booking rows, trip status, payments and notifications are never touched.
 * Terminal trips ARE swept for ghost seats (so the seat map stays honest),
 * while active bookings on them still hold their seats.
 */
async function runSeatAvailability() {
  const trips = await Trip.findAll({
    where: { status: { [Op.in]: SWEPT_TRIP_STATUSES } },
    attributes: ['id', 'availableSeats', 'status'],
  });

  let seatsReleased = 0;
  let seatsMarked = 0;
  let countersFixed = 0;
  const repairedTrips = [];

  for (const trip of trips) {
    const seats = await TripSeat.findAll({ where: { tripId: trip.id } });
    if (seats.length === 0) continue;

    const holders = await Booking.findAll({
      where: { tripId: trip.id, status: { [Op.in]: HOLDER_STATUSES } },
      attributes: ['id', 'seatNumber', 'seatNumbers'],
    });
    const heldSeats = new Set();
    for (const booking of holders) {
      const numbers = booking.seatNumbers && booking.seatNumbers.length > 0
        ? booking.seatNumbers
        : booking.seatNumber != null
          ? [booking.seatNumber]
          : [];
      for (const number of numbers) heldSeats.add(Number(number));
    }

    let changed = false;
    for (const seat of seats) {
      if (seat.seatType === SEAT_TYPE.DRIVER) continue;
      const isHeld = heldSeats.has(Number(seat.seatNumber));

      if (seat.seatType === SEAT_TYPE.UNAVAILABLE && !isHeld && seat.wasAvailable) {
        // A seat left taken with no holding booking — empty it again. Seats
        // the driver designated unavailable keep their designation.
        await seat.update({ seatType: SEAT_TYPE.AVAILABLE });
        seatsReleased += 1;
        changed = true;
        try {
          await releaseSeatLock(trip.id, seat.seatNumber);
        } catch {
          // best-effort per seat
        }
      } else if (seat.seatType === SEAT_TYPE.AVAILABLE && isHeld) {
        // An active booking holds this seat but the row was never marked.
        await seat.update({ seatType: SEAT_TYPE.UNAVAILABLE });
        seatsMarked += 1;
        changed = true;
        try {
          await releaseSeatLock(trip.id, seat.seatNumber);
        } catch {
          // best-effort per seat
        }
      }
    }

    const expectedAvailable = await TripSeat.count({
      where: { tripId: trip.id, seatType: SEAT_TYPE.AVAILABLE },
    });
    if (Number(trip.availableSeats) !== expectedAvailable) {
      await trip.update({ availableSeats: expectedAvailable });
      countersFixed += 1;
      changed = true;
    }

    if (changed) repairedTrips.push(trip.id);
  }

  return {
    trips_checked: trips.length,
    seats_released: seatsReleased,
    seats_marked: seatsMarked,
    counters_fixed: countersFixed,
    repaired_trips: repairedTrips,
  };
}

module.exports = { runSeatAvailability };
export { runSeatAvailability };
export default module.exports;
