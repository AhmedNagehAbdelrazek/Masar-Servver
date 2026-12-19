import { Router } from 'express';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import { requirePermission } from '../middlewares/permissionGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminPlanController';
import { PERMISSION_RESOURCES } from '../config/constants';
import { createPlanValidation, updatePlanValidation, planIdValidation, createPaymentMethodValidation, updatePaymentMethodValidation, paymentMethodIdValidation, paymentInstructionsValidation, } from '../utils/validators/planValidator';
import { subscriptionIdValidation, rejectSubscriptionValidation, driverSubscriptionsParamValidation, listSubscriptionsQueryValidation, } from '../utils/validators/subscriptionValidator';

// Managers (support/moderator) reach payments through their permission set;
// role `admin` always bypasses the permission check.
const staff = ['admin', 'support', 'moderator'] as const;
const pay = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.PAYMENTS)];
const payCreate = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.PAYMENTS, 'create')];
const payDelete = [protect, roleGuard([...staff]), requirePermission(PERMISSION_RESOURCES.PAYMENTS, 'delete')];

// ===== Plan management =====
router.get('/plans', ...pay, c.listPlans);
router.get('/plans/free', ...pay, c.getFreePlan);
router.put('/plans/free', ...pay, ...updatePlanValidation, validate, c.updateFreePlan);
router.post('/plans', ...payCreate, ...createPlanValidation, validate, c.createPlan);
router.put('/plans/:plan_id', ...pay, ...planIdValidation, ...updatePlanValidation, validate, c.updatePlan);
router.delete('/plans/:plan_id/permanent', ...payDelete, ...planIdValidation, validate, c.permanentlyDeletePlan);
router.delete('/plans/:plan_id', ...payDelete, ...planIdValidation, c.deactivatePlan);

// ===== Payment method management =====
router.get('/payment-methods', ...pay, c.listPaymentMethods);
router.post('/payment-methods', ...payCreate, ...createPaymentMethodValidation, validate, c.createPaymentMethod);
router.put('/payment-methods/:method_id', ...pay, ...paymentMethodIdValidation, ...updatePaymentMethodValidation, validate, c.updatePaymentMethod);
router.delete('/payment-methods/:method_id/permanent', ...payDelete, ...paymentMethodIdValidation, validate, c.permanentlyDeletePaymentMethod);
router.delete('/payment-methods/:method_id', ...payDelete, ...paymentMethodIdValidation, c.deactivatePaymentMethod);

// ===== Payment instructions (وسائل وتعليمات الدفع) =====
router.get('/payment-instructions', ...pay, c.listPaymentInstructions);
router.put('/payment-instructions', ...pay, ...paymentInstructionsValidation, validate, c.replacePaymentInstructions);

// ===== Subscription admin workflow (US2) =====
router.get('/subscriptions/stats', ...pay, c.getSubscriptionStats);
router.get('/subscriptions/pending', ...pay, ...listSubscriptionsQueryValidation, validate, c.listPendingSubscriptions);
// Dossier view: every subscription of one driver (any status). MUST stay
// declared before /subscriptions/:subscription_id so "drivers" is not
// captured as an id.
router.get('/subscriptions/drivers/:driver_id', ...pay, ...driverSubscriptionsParamValidation, validate, c.listDriverSubscriptions);
router.get('/subscriptions/:subscription_id', ...pay, ...subscriptionIdValidation, validate, c.getSubscriptionDetail);
router.post('/subscriptions/:subscription_id/approve', ...pay, ...subscriptionIdValidation, validate, c.approveSubscription);
router.post('/subscriptions/:subscription_id/reject', ...pay, ...rejectSubscriptionValidation, validate, c.rejectSubscription);

export default router;
module.exports = router;
