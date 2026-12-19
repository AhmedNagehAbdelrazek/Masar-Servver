import { Router } from 'express';
import { param } from 'express-validator';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminRideRequestController';
import { PERMISSION_RESOURCES } from '../config/constants';

const staff = ['admin', 'support', 'moderator'] as const;
const rideRequests = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.RIDE_REQUESTS)];
const requestId = [param('request_id').isUUID().withMessage('REQUEST_ID_MUST_BE_A_VALID_UUID')];

router.get('/ride-requests/stats', ...rideRequests, c.getStats);
router.get('/ride-requests', ...rideRequests, c.listRequests);
router.get('/ride-requests/:request_id', ...rideRequests, ...requestId, validate, c.getDetail);

export default router;
module.exports = router;
