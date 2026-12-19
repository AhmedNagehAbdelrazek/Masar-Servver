import { Router } from 'express';
const router: Router = Router();
import * as c from '../Controllers/sosController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import { PERMISSION_RESOURCES } from '../config/constants';
import { sosListValidation, sosIdParamValidation, resolveSosValidation, } from '../utils/validators/sosValidator';

// SOS management — permission-gated for managers (support/moderator).
const sos = [protect, roleGuard(['admin', 'support', 'moderator']), requirePermission(PERMISSION_RESOURCES.SOS)];

router.get('/sos', ...sos, ...sosListValidation, validate, c.listSos);
router.post('/sos/:id/ack', ...sos, ...sosIdParamValidation, validate, c.ackSos);
router.post('/sos/:id/resolve', ...sos, ...resolveSosValidation, validate, c.resolveSos);

export default router;
module.exports = router;
