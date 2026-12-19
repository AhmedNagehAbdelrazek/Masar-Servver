import { Router } from 'express';
const router: Router = Router();
import * as c from '../Controllers/tripController';
import * as mapsC from '../Controllers/mapsController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import validate from '../middlewares/validatorMiddleware';
import { createTripValidation, updateTripValidation, tripParamValidation, tripPassengersValidation, searchAvailableTripsValidation, cancelTripValidation, abandonTripValidation, confirmPassengersValidation, driverTripsValidation } from '../utils/validators/tripValidator';
import { replaceStopsValidation, pickupPreviewValidation, pickupStatusValidation } from '../utils/validators/mapsValidator';
import { param } from 'express-validator';

// Create trip (driver only)
router.post('/', protect, roleGuard(['driver']), ...createTripValidation, validate, c.createTrip);

// Get driver's trips (filters: status, today=true, requested=true)
router.get('/driver/my-trips', protect, roleGuard(['driver']), ...driverTripsValidation, validate, c.getDriverTrips);

// Search available trips (passengers)
router.get('/search/available', protect, ...searchAvailableTripsValidation, validate, c.getAvailableTrips);

// Get trip by ID
router.get('/:trip_id', protect, ...tripParamValidation, validate, c.getTripById);

// Booking options for a trip: open seats + drop-off points (any authenticated user)
router.get('/:trip_id/options', protect, ...tripParamValidation, validate, c.getTripOptions);

// Seats for a trip: all seats + empty (available) seats (any authenticated user)
router.get('/:trip_id/seats', protect, ...tripParamValidation, validate, c.getTripSeats);
router.get('/:trip_id/empty-seats', protect, ...tripParamValidation, validate, c.getTripSeats);

// Start a trip (driver only)
router.post('/:trip_id/start', protect, roleGuard(['driver']), c.startTrip);

// Complete a trip (driver only)
router.post('/:trip_id/complete', protect, roleGuard(['driver']), c.completeTrip);
// Driver confirms which passengers actually rode after the trip ends
router.post('/:trip_id/confirm-passengers', protect, roleGuard(['driver']), ...confirmPassengersValidation, validate, c.confirmTripPassengers);

// Edit a trip (driver owner only)
router.put('/:trip_id', protect, roleGuard(['driver']), ...updateTripValidation, validate, c.updateTrip);

// Abandon an in-progress trip (driver owner only)
router.post('/:trip_id/abandon', protect, roleGuard(['driver']), ...abandonTripValidation, validate, c.abandonTrip);

// Cancel a trip with penalty (driver owner only)
router.post('/:trip_id/cancel', protect, roleGuard(['driver']), ...cancelTripValidation, validate, c.cancelTripWithPenalty);

// Cancel a trip (driver owner only)
router.delete('/:trip_id', protect, roleGuard(['driver']), ...tripParamValidation, validate, c.cancelTrip);

// Trip attributes (any authenticated user)
router.get('/:trip_id/attributes', protect, ...tripParamValidation, validate, c.getTripAttributes);

// Trip passengers for dropdown selection (driver owner only)
router.get('/:trip_id/passengers', protect, roleGuard(['driver']), ...tripPassengersValidation, validate, c.getTripPassengers);

// Edit stops wholesale: add/remove/reorder, recompute route, notify passengers
router.patch('/:trip_id/stops', protect, roleGuard(['driver']), ...tripParamValidation, ...replaceStopsValidation, validate, c.updateTripStops);

// Passenger pickup preview: accepted? + detour impact before booking
router.post('/:trip_id/pickup-preview', protect, roleGuard(['passenger']), ...tripParamValidation, ...pickupPreviewValidation, validate, mapsC.pickupPreview);

// Planned route with ordered pickups + navigation links (driver owner, admin)
router.get('/:trip_id/route', protect, roleGuard(['driver', 'admin']), ...tripParamValidation, validate, c.getTripRoute);

// Recorded driven path (participants; null until compacted)
router.get('/:trip_id/route/actual', protect, roleGuard(['driver', 'passenger']), ...tripParamValidation, validate, c.getTripActual);

// Driver marks one booked pickup arrived/picked_up/missed
router.patch('/:trip_id/pickups/:booking_id', protect, roleGuard(['driver']), ...tripParamValidation, ...pickupStatusValidation, validate, c.setTripPickupStatus);

// Attach an accepted ride-request offer to this trip (driver owner only, deferred materialization)
const attachOfferValidation = [
  ...tripParamValidation,
  param('offer_id').isUUID().withMessage('Offer ID must be a valid UUID'),
];
router.post('/:trip_id/offers/:offer_id/attach', protect, roleGuard(['driver']), ...attachOfferValidation, validate, c.attachOfferToTrip);

export default router;
module.exports = router;
