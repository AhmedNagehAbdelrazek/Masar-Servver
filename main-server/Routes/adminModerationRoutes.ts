import { Router } from 'express';
import { body, param } from 'express-validator';
const router: Router = Router();
import * as c from '../Controllers/adminModerationController';
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import { PERMISSION_RESOURCES } from '../config/constants';
import { adminComplaintListValidation, resolveComplaintValidation, closeComplaintValidation, } from '../utils/validators/complaintValidator';
import { penaltyValidation } from '../utils/validators/penaltyValidator';
import {
  adminUserListValidation,
  adminUserIdValidation,
  updateAdminUserValidation,
  deleteAdminUserValidation,
  createAdminUserValidation,
  adminPasswordResetValidation,
  restoreAdminUserValidation,
  deletionRequestListValidation,
  deletionRequestReviewValidation,
  moderateTripValidation,
} from '../utils/validators/adminModerationValidator';
import { listTicketsValidation } from '../utils/validators/supportTicketValidator';

// Managers (support/moderator) reach these areas through their permission
// set; role `admin` always bypasses the permission check.
const staff = ['admin', 'support', 'moderator'] as const;
const R = PERMISSION_RESOURCES;

const complaintId = [param('complaint_id').isUUID().withMessage('COMPLAINT_ID_MUST_BE_A_VALID_UUID')];
const reopenBody = [body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 2000 })];

// Complaints
router.get('/complaints', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...adminComplaintListValidation, validate, c.listComplaints);
router.get('/complaints/stats', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), c.getComplaintStats);
router.get('/complaints/:complaint_id', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...complaintId, validate, c.getComplaintDetail);
router.post('/complaints/:complaint_id/penalties', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...complaintId, validate, c.penalizeComplaint);
router.post('/complaints/:complaint_id/reopen', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...complaintId, ...reopenBody, validate, c.reopenComplaint);
router.post('/complaints/:complaint_id/close', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...closeComplaintValidation, validate, c.closeComplaint);
router.put('/complaints/:complaint_id', protect, roleGuard([...staff]), requirePermission(R.COMPLAINTS), ...resolveComplaintValidation, validate, c.resolveComplaint);

// Users
router.get('/users', protect, roleGuard([...staff]), requirePermission(R.USERS), ...adminUserListValidation, validate, c.listUsers);
// Static segments must be declared before /users/:user_id.
router.post('/users', protect, roleGuard([...staff]), requirePermission(R.USERS, 'create'), ...createAdminUserValidation, validate, c.createUser);
router.get('/users/:user_id', protect, roleGuard([...staff]), requirePermission(R.USERS), ...adminUserIdValidation, validate, c.getUser);
router.put('/users/:user_id', protect, roleGuard([...staff]), requirePermission(R.USERS), ...updateAdminUserValidation, validate, c.updateUserStatus);
router.delete('/users/:user_id', protect, roleGuard([...staff]), requirePermission(R.USERS, 'delete'), ...deleteAdminUserValidation, validate, c.permanentlyDeleteUser);
router.post('/users/:user_id/password', protect, roleGuard([...staff]), requirePermission(R.USERS), ...adminPasswordResetValidation, validate, c.resetUserPassword);
router.post('/users/:user_id/restore', protect, roleGuard([...staff]), requirePermission(R.USERS), ...restoreAdminUserValidation, validate, c.restoreUser);
router.get('/users/:user_id/support-tickets', protect, roleGuard([...staff]), requirePermission(R.USERS), ...adminUserIdValidation, ...listTicketsValidation, validate, c.listUserSupportTickets);

// Account deletion requests (admin review queue)
router.get('/deletion-requests', protect, roleGuard([...staff]), requirePermission(R.DELETION_REQUESTS), ...deletionRequestListValidation, validate, c.listDeletionRequests);
router.post('/deletion-requests/:request_id/review', protect, roleGuard([...staff]), requirePermission(R.DELETION_REQUESTS), ...deletionRequestReviewValidation, validate, c.reviewDeletionRequest);

// Trip moderation
router.put('/trips/:trip_id', protect, roleGuard([...staff]), requirePermission(R.TRIPS), ...moderateTripValidation, validate, c.moderateTrip);

// Penalties (issued standalone, e.g. from a driver dossier)
router.post('/penalties', protect, roleGuard([...staff]), requirePermission(R.DRIVERS), ...penaltyValidation, validate, c.issuePenalty);

export default router;
module.exports = router;
