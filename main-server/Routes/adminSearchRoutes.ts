import { Router } from 'express';
import * as c from '../Controllers/adminSearchController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import { PERMISSION_RESOURCES } from '../config/constants';
import { adminSearchQueryValidation } from '../utils/validators/adminDashboardValidator';

const router: Router = Router();

router.get(
  '/search',
  protect,
  roleGuard(['admin', 'support', 'moderator']),
  requirePermission(PERMISSION_RESOURCES.DASHBOARD),
  ...adminSearchQueryValidation,
  validate,
  c.search,
);

export default router;
module.exports = router;
