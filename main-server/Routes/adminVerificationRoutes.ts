import { Router } from 'express';
const router: Router = Router();
import * as c from '../Controllers/adminVerificationController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import { PERMISSION_RESOURCES } from '../config/constants';
import { verificationQueueValidation, driverParamValidation, passengerParamValidation, passengerRejectValidation, vehicleParamValidation, rejectValidation, } from '../utils/validators/verificationValidator';

// Managers (support/moderator) review verifications through their permission
// set; role `admin` always bypasses the permission check.
const staff = ['admin', 'support', 'moderator'] as const;
const verification = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.VERIFICATION)];

// Verification queue
router.get('/queue', ...verification, ...verificationQueueValidation, validate, c.getQueue);

// Approve / reject driver
router.post('/drivers/:driver_id/approve', ...verification, ...driverParamValidation, validate, c.approveDriver);
router.post('/drivers/:driver_id/reject', ...verification, ...driverParamValidation, ...rejectValidation, validate, c.rejectDriver);

// Approve / reject passenger
router.post('/passengers/:passenger_id/approve', ...verification, ...passengerParamValidation, validate, c.approvePassenger);
router.post('/passengers/:passenger_id/reject', ...verification, ...passengerParamValidation, ...passengerRejectValidation, validate, c.rejectPassenger);

// Approve / reject vehicle
router.post('/vehicles/:vehicle_id/approve', ...verification, ...vehicleParamValidation, validate, c.approveVehicle);
router.post('/vehicles/:vehicle_id/reject', ...verification, ...vehicleParamValidation, ...rejectValidation, validate, c.rejectVehicle);

export default router;
module.exports = router;
