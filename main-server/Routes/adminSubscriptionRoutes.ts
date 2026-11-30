import { Router } from 'express';
const router: Router = Router();
import protect from '../middlewares/protect';
import { roleGuard } from '../middlewares/roleGuard';
import validate from '../middlewares/validatorMiddleware';
import * as c from '../Controllers/adminPlanController';
import { createPlanValidation, updatePlanValidation, planIdValidation, createPaymentMethodValidation, updatePaymentMethodValidation, paymentMethodIdValidation, paymentInstructionsValidation, } from '../utils/validators/planValidator';
import { subscriptionIdValidation, rejectSubscriptionValidation, driverSubscriptionsParamValidation, listSubscriptionsQueryValidation, } from '../utils/validators/subscriptionValidator';

const admin = [protect, roleGuard(['admin'])];

// ===== Plan management =====
router.get('/plans', ...admin, c.listPlans);
router.get('/plans/free', ...admin, c.getFreePlan);
router.put('/plans/free', ...admin, ...updatePlanValidation, validate, c.updateFreePlan);
router.post('/plans', ...admin, ...createPlanValidation, validate, c.createPlan);
router.put('/plans/:plan_id', ...admin, ...planIdValidation, ...updatePlanValidation, validate, c.updatePlan);
router.delete('/plans/:plan_id/permanent', ...admin, ...planIdValidation, validate, c.permanentlyDeletePlan);
router.delete('/plans/:plan_id', ...admin, ...planIdValidation, c.deactivatePlan);

// ===== Payment method management =====
router.get('/payment-methods', ...admin, c.listPaymentMethods);
router.post('/payment-methods', ...admin, ...createPaymentMethodValidation, validate, c.createPaymentMethod);
router.put('/payment-methods/:method_id', ...admin, ...paymentMethodIdValidation, ...updatePaymentMethodValidation, validate, c.updatePaymentMethod);
router.delete('/payment-methods/:method_id/permanent', ...admin, ...paymentMethodIdValidation, validate, c.permanentlyDeletePaymentMethod);
router.delete('/payment-methods/:method_id', ...admin, ...paymentMethodIdValidation, c.deactivatePaymentMethod);

// ===== Payment instructions (وسائل وتعليمات الدفع) =====
router.get('/payment-instructions', ...admin, c.listPaymentInstructions);
router.put('/payment-instructions', ...admin, ...paymentInstructionsValidation, validate, c.replacePaymentInstructions);

// ===== Subscription admin workflow (US2) =====
router.get('/subscriptions/stats', ...admin, c.getSubscriptionStats);
router.get('/subscriptions/pending', ...admin, ...listSubscriptionsQueryValidation, validate, c.listPendingSubscriptions);
// Dossier view: every subscription of one driver (any status). MUST stay
// declared before /subscriptions/:subscription_id so "drivers" is not
// captured as an id.
router.get('/subscriptions/drivers/:driver_id', ...admin, ...driverSubscriptionsParamValidation, validate, c.listDriverSubscriptions);
router.get('/subscriptions/:subscription_id', ...admin, ...subscriptionIdValidation, validate, c.getSubscriptionDetail);
router.post('/subscriptions/:subscription_id/approve', ...admin, ...subscriptionIdValidation, validate, c.approveSubscription);
router.post('/subscriptions/:subscription_id/reject', ...admin, ...rejectSubscriptionValidation, validate, c.rejectSubscription);

export default router;
module.exports = router;
