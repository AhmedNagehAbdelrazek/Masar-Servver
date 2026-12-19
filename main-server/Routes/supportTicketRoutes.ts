import { Router } from 'express';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/supportTicketController';
import * as v from '../utils/validators/supportTicketValidator';
import { PERMISSION_RESOURCES } from '../config/constants';

router.use(protect);

router.post('/', ...v.createTicketValidation, validate, c.createTicket);
router.get('/', ...v.listTicketsValidation, validate, c.listTickets);
router.get('/:ticket_id', ...v.ticketParamValidation, c.getTicket);
router.put('/:ticket_id', roleGuard(['admin', 'support', 'moderator']), requirePermission(PERMISSION_RESOURCES.TICKETS), ...v.updateTicketValidation, validate, c.updateTicket);
router.put('/:ticket_id/status', roleGuard(['admin', 'support', 'moderator']), requirePermission(PERMISSION_RESOURCES.TICKETS), ...v.updateTicketStatusValidation, validate, c.updateStatus);
router.post('/:ticket_id/messages', ...v.addMessageValidation, validate, c.addMessage);

export default router;
module.exports = router;
