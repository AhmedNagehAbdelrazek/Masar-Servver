import { Router } from 'express';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminManagerController';
import {
  managerListValidation,
  createManagerValidation,
  updateManagerValidation,
  managerPasswordResetValidation,
  deleteManagerValidation,
} from '../utils/validators/managerValidator';

// Managers = dashboard staff (support / moderator) with per-resource
// permission sets. Super-admin only: role `admin` bypasses permission checks,
// so managing the managers themselves must never be delegated.
const admin = [protect, roleGuard(['admin'])];

// The permission matrix the "add manager" UI renders.
router.get('/managers/matrix', ...admin, c.getMatrix);

router.get('/managers', ...admin, ...managerListValidation, validate, c.listManagers);
router.post('/managers', ...admin, ...createManagerValidation, validate, c.createManager);
router.put('/managers/:user_id', ...admin, ...updateManagerValidation, validate, c.updateManager);
router.post('/managers/:user_id/password', ...admin, ...managerPasswordResetValidation, validate, c.resetManagerPassword);
router.delete('/managers/:user_id', ...admin, ...deleteManagerValidation, validate, c.deleteManager);

export default router;
module.exports = router;
