import { Router } from 'express';
const router: Router = Router();
import * as c from '../Controllers/adminDashboardController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import { PERMISSION_RESOURCES } from '../config/constants';
import { driverIdParamValidation, documentKeyParamValidation, statusBodyValidation, accountActionBodyValidation, rejectReasonBodyValidation, recentTripsQueryValidation, driversListValidation, driverTripsQueryValidation, driverEvaluationsQueryValidation, driverComplaintsQueryValidation, reservationsQueryValidation, tripIdParamValidation, driverNotificationBodyValidation, cancelTripBodyValidation, avatarBodyValidation } from '../utils/validators/adminDashboardValidator';

// Managers (support/moderator) reach these routes through their per-resource
// permission set; role `admin` always bypasses the permission check.
const staff = ['admin', 'support', 'moderator'] as const;
const R = PERMISSION_RESOURCES;

// ===== US1: Global dashboard =====
router.get('/summary', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), c.getSummary);
router.get('/recent-trips', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), ...recentTripsQueryValidation, validate, c.getRecentTrips);
router.get('/top-routes', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), c.getTopRoutes);
router.get('/pending-requests', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), ...recentTripsQueryValidation, validate, c.getPendingRequests);
router.get('/latest-complaints', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), ...recentTripsQueryValidation, validate, c.getLatestComplaints);

// ===== US2: Drivers directory (static routes BEFORE :driver_id) =====
router.get('/drivers', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driversListValidation, validate, c.listDrivers);
router.get('/drivers/stats/summary', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), c.getDriverStats);
router.get('/drivers/export', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driversListValidation, validate, c.exportDrivers);

// ===== US3: Driver dossier =====
router.get('/drivers/:driver_id', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.getDriverHeader);
router.get('/drivers/:driver_id/overview', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.getDriverOverview);
router.get('/drivers/:driver_id/trips', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...driverTripsQueryValidation, validate, c.listDriverTrips);
router.get('/drivers/:driver_id/evaluations', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...driverEvaluationsQueryValidation, validate, c.getDriverEvaluations);
router.get('/drivers/:driver_id/complaints', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...driverComplaintsQueryValidation, validate, c.listDriverComplaints);
router.get('/drivers/:driver_id/account-log', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.getAccountLog);
router.get('/drivers/:driver_id/car', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.getCarDetails);
router.get('/drivers/:driver_id/documents', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.getDocuments);

// ===== US4: Actions =====
router.post('/drivers/:driver_id/status', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...statusBodyValidation, validate, c.setDriverStatus);
router.post('/drivers/:driver_id/notifications', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...driverNotificationBodyValidation, validate, c.sendDriverNotification);
router.get('/trips/:trip_id', protect, roleGuard([...staff]), requirePermission(R.DASHBOARD), ...tripIdParamValidation, validate, c.getTripDetail);
router.post('/trips/:trip_id/cancel', protect, roleGuard([...staff]), requirePermission(R.TRIPS), ...tripIdParamValidation, ...cancelTripBodyValidation, validate, c.cancelTrip);
router.post('/drivers/:driver_id/account-status', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...accountActionBodyValidation, validate, c.applyStandingAction);
router.post('/drivers/:driver_id/documents/:document_key/approve', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...documentKeyParamValidation, validate, c.approveDocument);
router.post('/drivers/:driver_id/documents/:document_key/reject', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...documentKeyParamValidation, ...rejectReasonBodyValidation, validate, c.rejectDocument);
// Driver avatar review (same approval shape as the documents above).
router.post('/drivers/:driver_id/avatar/approve', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.approveDriverAvatar);
router.post('/drivers/:driver_id/avatar/reject', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...rejectReasonBodyValidation, validate, c.rejectDriverAvatar);
// Admin-driven avatar change (goes through the same pending review shown in
// the verification tab) and avatar deletion (immediate).
router.post('/drivers/:driver_id/avatar', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, ...avatarBodyValidation, validate, c.setDriverAvatar);
router.delete('/drivers/:driver_id/avatar', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...driverIdParamValidation, validate, c.deleteDriverAvatar);

// ===== US5: Shared listings =====
router.get('/reservations', protect, roleGuard([...staff]), requirePermission(R.BOOKINGS), ...reservationsQueryValidation, validate, c.listReservations);

export default router;
module.exports = router;
