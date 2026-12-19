import { Router } from 'express';
import { param } from 'express-validator';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminPassengerController';
import { PERMISSION_RESOURCES } from '../config/constants';

// Managers (support/moderator) reach passengers through their permission set;
// role `admin` always bypasses the permission check.
const staff = ['admin', 'support', 'moderator'] as const;
const passengers = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.PASSENGERS)];
const passengerId = [param('passenger_id').isUUID().withMessage('PASSENGER_ID_MUST_BE_A_VALID_UUID')];

router.get('/passengers/stats', ...passengers, c.getStats);
router.get('/passengers/export', ...passengers, c.exportPassengers);
router.get('/passengers', ...passengers, c.listPassengers);
router.get('/passengers/:passenger_id', ...passengers, ...passengerId, validate, c.getOverview);
router.get('/passengers/:passenger_id/account-log', ...passengers, ...passengerId, validate, c.getAccountLog);
router.get('/passengers/:passenger_id/bookings', ...passengers, ...passengerId, validate, c.listBookings);
router.get('/passengers/:passenger_id/trip-requests', ...passengers, ...passengerId, validate, c.listTripRequests);
router.get('/passengers/:passenger_id/complaints', ...passengers, ...passengerId, validate, c.listComplaints);
router.get('/passengers/:passenger_id/ratings', ...passengers, ...passengerId, validate, c.listRatings);

router.post('/passengers/:passenger_id/notifications', ...passengers, ...passengerId, validate, c.sendNotification);
router.post('/passengers/:passenger_id/warnings', ...passengers, ...passengerId, validate, c.sendWarning);
router.post('/passengers/:passenger_id/suspensions/temporary', ...passengers, ...passengerId, validate, c.suspendTemporary);
router.post('/passengers/:passenger_id/suspensions/permanent', ...passengers, ...passengerId, validate, c.suspendPermanent);
router.post('/passengers/:passenger_id/account-status', ...passengers, ...passengerId, validate, c.applyAccountStatus);

export default router;
module.exports = router;
