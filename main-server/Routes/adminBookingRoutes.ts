import { Router } from 'express';
import { param } from 'express-validator';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminBookingController';
import { PERMISSION_RESOURCES } from '../config/constants';

const staff = ['admin', 'support', 'moderator'] as const;
const bookings = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.BOOKINGS)];
const bookingId = [param('booking_id').isUUID().withMessage('BOOKING_ID_MUST_BE_A_VALID_UUID')];

router.get('/bookings/stats', ...bookings, c.getStats);
router.get('/bookings', ...bookings, c.listBookings);
router.get('/bookings/:booking_id', ...bookings, ...bookingId, validate, c.getDetail);
router.post('/bookings/:booking_id/cancel', ...bookings, ...bookingId, validate, c.cancelBooking);

export default router;
module.exports = router;
