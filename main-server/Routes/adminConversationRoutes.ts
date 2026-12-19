import { Router } from 'express';
import { param } from 'express-validator';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminConversationController';
import { PERMISSION_RESOURCES } from '../config/constants';

const staff = ['admin', 'support', 'moderator'] as const;
const conversations = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.CONVERSATIONS)];
const bookingId = [param('booking_id').isUUID().withMessage('BOOKING_ID_MUST_BE_A_VALID_UUID')];

router.get('/conversations/stats', ...conversations, c.getStats);
router.get('/conversations', ...conversations, c.listConversations);
router.get('/conversations/trip/:booking_id', ...conversations, ...bookingId, validate, c.getTripThread);
router.post('/conversations/trip/:booking_id/penalties', ...conversations, ...bookingId, validate, c.penalize);

export default router;
module.exports = router;
