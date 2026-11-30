// @ts-nocheck
import { SubscriptionPlan, PaymentMethod, DriverSubscription, UploadedImage, PaymentInstruction, sequelize } from '../Models';
import { Op, fn, col } from 'sequelize';
import { ApiErrors } from '../utils/ApiError';
import { REDIS_KEYS, CACHE_TTL } from '../utils/redisKeys';
import { getKey, setKey, deleteKey } from '../config/redis';
import auditService from './auditService';
import toAbsoluteMediaUrl from '../utils/mediaUrl';

// Uploaded images are referenced by the dashboard after POST /upload returns
// { id, url } — same pattern as driver_subscriptions.screenshot_id.
const PLAN_IMAGE_INCLUDE = [{
  model: UploadedImage,
  as: 'image',
  attributes: ['id', 'url'],
}];

function toPlanDTO(plan) {
  const dto = {
    id: plan.id,
    name: plan.name,
    period_days: Number(plan.periodDays),
    percentage_cut: Number(plan.percentageCut),
    cost: Number(plan.cost),
    status: plan.status || null,
    features: plan.features || [],
    is_free: plan.isFree,
    free_offer: plan.isFree ? plan.freeOffer || null : null,
  };
  if (plan.isActive !== undefined) dto.is_active = plan.isActive;
  const image = plan.image || (plan.imageId ? { id: plan.imageId, url: null } : null);
  if (image) {
    dto.image_id = image.id;
    dto.image_url = image.url ? toAbsoluteMediaUrl(image.url) : null;
  } else {
    dto.image_id = null;
    dto.image_url = null;
  }
  return dto;
}

function toMethodDTO(method) {
  const dto = {
    id: method.id,
    name: method.name,
    account_number: method.accountNumber,
    type: method.type,
    email: method.email || null,
  };
  if (method.isActive !== undefined) dto.is_active = method.isActive;
  return dto;
}

function auditMutation({ action, actorId, resourceType, resourceId, payload }) {
  auditService.track({
    eventType: 'admin.action',
    action,
    actorId,
    resourceType,
    resourceId,
    payload,
  });
}

async function invalidatePlansCache() {
  try {
    await deleteKey(REDIS_KEYS.PLANS_ACTIVE);
  } catch (err) {
    console.warn('[planService] cache invalidation failed:', err.message);
  }
}

/**
 * Active plan catalog for drivers (Redis-cached).
 * Free plans are excluded since they are auto-assigned at signup.
 */
async function getActivePlans() {
  try {
    const cached = await getKey(REDIS_KEYS.PLANS_ACTIVE);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (err) {
    console.warn('[planService] cache read failed:', err.message);
  }

  const plans = await SubscriptionPlan.findAll({
    where: { isActive: true, isFree: false },
    include: PLAN_IMAGE_INCLUDE,
    order: [['createdat', 'ASC']],
  });

  const dto = plans.map(toPlanDTO);

  try {
    await setKey(REDIS_KEYS.PLANS_ACTIVE, JSON.stringify(dto), CACHE_TTL.PLANS);
  } catch (err) {
    console.warn('[planService] cache write failed:', err.message);
  }

  return dto;
}

async function getActivePaymentMethods() {
  const methods = await PaymentMethod.findAll({
    where: { isActive: true },
    order: [['createdat', 'ASC']],
  });
  return methods.map(toMethodDTO);
}

/**
 * Admin: list all plans including inactive.
 */
async function listPlans() {
  const [plans, activeCounts] = await Promise.all([
    SubscriptionPlan.findAll({ include: PLAN_IMAGE_INCLUDE, order: [['createdat', 'ASC']] }),
    DriverSubscription.findAll({
      attributes: ['planId', [fn('COUNT', col('id')), 'count']],
      where: { status: 'active' },
      group: ['planId'],
      raw: true,
    }),
  ]);
  const countByPlan = new Map(activeCounts.map((row) => [row.planId, Number(row.count)]));
  return plans.map((plan) => ({
    ...toPlanDTO(plan),
    active_subscribers: countByPlan.get(plan.id) || 0,
  }));
}

async function ensureSingleFreePlan({ isFree, excludeId = null }) {
  if (!isFree) return;

  const where = { isFree: true, isActive: true };
  if (excludeId) where.id = { [Op.ne]: excludeId };

  const existing = await SubscriptionPlan.findOne({ where });
  if (existing) {
    throw ApiErrors.custom(
      'A_FREE_PLAN_ALREADY_EXISTS_ONLY_ONE_FREE_PLAN_CAN',
      409,
      'FREE_PLAN_EXISTS'
    );
  }
}

// Validates an uploaded-image reference for a plan (404 when missing).
async function assertPlanImageExists(imageId) {
  const image = await UploadedImage.findByPk(imageId, { attributes: ['id'] });
  if (!image) throw ApiErrors.notFound('UPLOADED_IMAGE_NOT_FOUND');
}

async function getFreePlan() {
  const plan = await SubscriptionPlan.findOne({
    where: { isFree: true },
    include: PLAN_IMAGE_INCLUDE,
    order: [['isActive', 'DESC'], ['createdat', 'ASC']],
  });
  if (!plan) throw ApiErrors.notFound('FREE_PLAN_NOT_FOUND');
  return toPlanDTO(plan);
}

async function updateFreePlan(data, actorId) {
  const plan = await SubscriptionPlan.findOne({
    where: { isFree: true },
    order: [['isActive', 'DESC'], ['createdat', 'ASC']],
  });
  if (!plan) throw ApiErrors.notFound('FREE_PLAN_NOT_FOUND');
  return updatePlan(plan.id, data, actorId);
}

async function createPlan(data, actorId) {
  const isFree = Boolean(data.is_free);
  await ensureSingleFreePlan({ isFree });

  const imageId = data.image_id === undefined || data.image_id === null || data.image_id === ''
    ? null
    : Number(data.image_id);
  if (imageId !== null) await assertPlanImageExists(imageId);

  const plan = await SubscriptionPlan.create({
    name: data.name,
    periodDays: data.period_days,
    percentageCut: data.percentage_cut ?? 0,
    cost: data.cost ?? 0,
    status: data.status || null,
    features: data.features || [],
    isFree,
    freeOffer: isFree ? data.free_offer : null,
    isActive: true,
    imageId,
  });

  const created = await SubscriptionPlan.findByPk(plan.id, { include: PLAN_IMAGE_INCLUDE });

  auditMutation({
    action: 'plan.create',
    actorId,
    resourceType: 'subscription_plan',
    resourceId: plan.id,
    payload: toPlanDTO(created),
  });
  await invalidatePlansCache();

  return toPlanDTO(created);
}

async function updatePlan(planId, data, actorId) {
  const plan = await SubscriptionPlan.findByPk(planId);
  if (!plan) throw ApiErrors.notFound('PLAN_NOT_FOUND');

  const isFree = data.is_free !== undefined ? Boolean(data.is_free) : plan.isFree;
  const willBeActive = data.is_active !== undefined ? Boolean(data.is_active) : plan.isActive;
  if (isFree && willBeActive) await ensureSingleFreePlan({ isFree, excludeId: planId });

  if (data.name !== undefined) plan.name = data.name;
  if (data.period_days !== undefined) plan.periodDays = data.period_days;
  if (data.percentage_cut !== undefined) plan.percentageCut = data.percentage_cut;
  if (data.cost !== undefined) plan.cost = data.cost;
  if (data.status !== undefined) plan.status = data.status || null;
  if (data.features !== undefined) plan.features = data.features || [];
  if (data.is_free !== undefined) plan.isFree = isFree;
  if (data.free_offer !== undefined) plan.freeOffer = isFree ? data.free_offer : null;
  if (data.is_active !== undefined) plan.isActive = willBeActive;
  if (data.image_id !== undefined) {
    // null/'' clears the image; a number must reference an existing upload.
    const imageId = data.image_id === null || data.image_id === '' ? null : Number(data.image_id);
    if (imageId !== null) await assertPlanImageExists(imageId);
    plan.imageId = imageId;
  }

  await plan.save();

  const saved = await SubscriptionPlan.findByPk(plan.id, { include: PLAN_IMAGE_INCLUDE });

  auditMutation({
    action: 'plan.update',
    actorId,
    resourceType: 'subscription_plan',
    resourceId: plan.id,
    payload: toPlanDTO(saved),
  });
  await invalidatePlansCache();

  return toPlanDTO(saved);
}

async function deactivatePlan(planId, actorId) {
  const plan = await SubscriptionPlan.findByPk(planId);
  if (!plan) throw ApiErrors.notFound('PLAN_NOT_FOUND');

  plan.isActive = false;
  await plan.save();

  auditMutation({
    action: 'plan.deactivate',
    actorId,
    resourceType: 'subscription_plan',
    resourceId: plan.id,
    payload: { is_active: false },
  });
  await invalidatePlansCache();

  return { message: 'PLAN_DEACTIVATED' };
}

async function permanentlyDeletePlan(planId, actorId) {
  const plan = await SubscriptionPlan.findByPk(planId);
  if (!plan) throw ApiErrors.notFound('PLAN_NOT_FOUND');

  const subscriptions = await DriverSubscription.count({ where: { planId } });
  if (subscriptions > 0) {
    throw ApiErrors.custom('PLAN_HAS_SUBSCRIPTIONS_AND_CANNOT_BE_DELETED', 409, 'PLAN_HAS_SUBSCRIPTIONS');
  }

  const snapshot = toPlanDTO(plan);
  await plan.destroy();

  auditMutation({
    action: 'plan.delete',
    actorId,
    resourceType: 'subscription_plan',
    resourceId: planId,
    payload: snapshot,
  });
  await invalidatePlansCache();

  return { message: 'PLAN_DELETED' };
}

async function listPaymentMethods() {
  const methods = await PaymentMethod.findAll({ order: [['createdat', 'ASC']] });
  return methods.map(toMethodDTO);
}

async function createPaymentMethod(data, actorId) {
  const method = await PaymentMethod.create({
    name: data.name,
    accountNumber: data.account_number,
    type: data.type,
    email: data.email || null,
    isActive: data.is_active !== undefined ? Boolean(data.is_active) : true,
  });

  auditMutation({
    action: 'payment_method.create',
    actorId,
    resourceType: 'payment_method',
    resourceId: method.id,
    payload: toMethodDTO(method),
  });

  return toMethodDTO(method);
}

async function updatePaymentMethod(methodId, data, actorId) {
  const method = await PaymentMethod.findByPk(methodId);
  if (!method) throw ApiErrors.notFound('PAYMENT_METHOD_NOT_FOUND');

  if (data.name !== undefined) method.name = data.name;
  if (data.account_number !== undefined) method.accountNumber = data.account_number;
  if (data.type !== undefined) method.type = data.type;
  if (data.email !== undefined) method.email = data.email || null;
  if (data.is_active !== undefined) method.isActive = Boolean(data.is_active);

  await method.save();

  auditMutation({
    action: 'payment_method.update',
    actorId,
    resourceType: 'payment_method',
    resourceId: method.id,
    payload: toMethodDTO(method),
  });

  return toMethodDTO(method);
}

async function deactivatePaymentMethod(methodId, actorId) {
  const method = await PaymentMethod.findByPk(methodId);
  if (!method) throw ApiErrors.notFound('PAYMENT_METHOD_NOT_FOUND');

  method.isActive = false;
  await method.save();

  auditMutation({
    action: 'payment_method.deactivate',
    actorId,
    resourceType: 'payment_method',
    resourceId: method.id,
    payload: { is_active: false },
  });

  return { message: 'PAYMENT_METHOD_DEACTIVATED' };
}

// ----- Payment instructions (وسائل وتعليمات الدفع) -----

/**
 * Ordered instruction lines shown on the dashboard methods tab (and to drivers
 * via GET /payment-methods). Order is the row's sort_order.
 */
async function listPaymentInstructions() {
  const rows = await PaymentInstruction.findAll({
    order: [['sort_order', 'ASC'], ['createdat', 'ASC']],
  });
  return rows.map((row) => ({ id: row.id, text: row.text, sort_order: row.sortOrder }));
}

/**
 * Replace the whole ordered instruction list in one call (the dashboard saves
 * the full edited list, not per-line patches). Empty list is allowed (clears).
 */
async function replacePaymentInstructions(texts, actorId) {
  const previous = await listPaymentInstructions();

  await sequelize.transaction(async (t) => {
    await PaymentInstruction.destroy({ where: {}, transaction: t });
    if (Array.isArray(texts) && texts.length) {
      await PaymentInstruction.bulkCreate(
        texts.map((text, index) => ({ text, sortOrder: index })),
        { transaction: t },
      );
    }
  });

  const instructions = await listPaymentInstructions();

  auditMutation({
    action: 'payment_instructions.update',
    actorId,
    resourceType: 'payment_instructions',
    resourceId: null,
    payload: { before: previous.map((i) => i.text), after: instructions.map((i) => i.text) },
  });

  return instructions;
}

async function permanentlyDeletePaymentMethod(methodId, actorId) {
  const method = await PaymentMethod.findByPk(methodId);
  if (!method) throw ApiErrors.notFound('PAYMENT_METHOD_NOT_FOUND');

  const snapshot = toMethodDTO(method);
  await method.destroy();

  auditMutation({
    action: 'payment_method.delete',
    actorId,
    resourceType: 'payment_method',
    resourceId: methodId,
    payload: snapshot,
  });

  return { message: 'PAYMENT_METHOD_DELETED' };
}

module.exports = {
  toPlanDTO,
  toMethodDTO,
  getActivePlans,
  getActivePaymentMethods,
  listPlans,
  getFreePlan,
  updateFreePlan,
  createPlan,
  updatePlan,
  deactivatePlan,
  permanentlyDeletePlan,
  listPaymentMethods,
  createPaymentMethod,
  updatePaymentMethod,
  deactivatePaymentMethod,
  permanentlyDeletePaymentMethod,
  listPaymentInstructions,
  replacePaymentInstructions,
};
export { toPlanDTO, toMethodDTO, getActivePlans, getActivePaymentMethods, listPlans, getFreePlan, updateFreePlan, createPlan, updatePlan, deactivatePlan, permanentlyDeletePlan, listPaymentMethods, createPaymentMethod, updatePaymentMethod, deactivatePaymentMethod, permanentlyDeletePaymentMethod, listPaymentInstructions, replacePaymentInstructions };
export default module.exports;