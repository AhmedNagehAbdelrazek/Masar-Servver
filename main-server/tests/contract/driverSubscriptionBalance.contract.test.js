const { getAgent } = require('../setup/setup');
const { User, Vehicle, DriverSubscription, SubscriptionPlan } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { SUBSCRIPTION_STATUS } = require('../../config/constants');

const DRIVER_ID = '4e100000-0000-4000-8000-000000000001';
const VEHICLE_ID = '4e100000-0000-4000-8000-000000000010';

let driverToken;

beforeEach(async () => {
  await DriverSubscription.destroy({ where: { driverId: DRIVER_ID }, force: true });
  await Vehicle.destroy({ where: { id: VEHICLE_ID }, force: true });
  await User.destroy({ where: { id: DRIVER_ID }, force: true });

  await User.create({
    id: DRIVER_ID, fullName: 'Balance Driver', phone: '+962792222222',
    countryCode: 'JO', role: 'driver', passwordHash: 'hashed', isVerified: true,
  });
  await Vehicle.create({
    id: VEHICLE_ID, driverId: DRIVER_ID, manufacturer: 'Toyota', model: 'Yaris',
    vehicleType: 'sedan', modelYear: 2021, plateNumber: 'BLC-101', color: 'Grey', seats: 4, isVerified: true,
  });
  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
});

async function seedPlans() {
  const freePlan = await SubscriptionPlan.create({
    name: 'Free', periodDays: 7, percentageCut: 15, cost: 0,
    features: [], isFree: true, isActive: true,
  });
  const paidPlan = await SubscriptionPlan.create({
    name: 'Pro Monthly', periodDays: 30, percentageCut: 8, cost: 100,
    features: [], isFree: false, isActive: true,
  });
  // Free plan nearly drained (5 JOD left) + paid plan fully credited (100 JOD).
  await DriverSubscription.create({
    driverId: DRIVER_ID, planId: freePlan.id, planName: freePlan.name,
    planPeriodDays: freePlan.periodDays, planPercentageCut: freePlan.percentageCut,
    planCost: freePlan.cost, balance: 5,
    paymentMethod: { name: 'Cash', type: 'cash' },
    status: SUBSCRIPTION_STATUS.ACTIVE, approvedAt: new Date(), activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  await DriverSubscription.create({
    driverId: DRIVER_ID, planId: paidPlan.id, planName: paidPlan.name,
    planPeriodDays: paidPlan.periodDays, planPercentageCut: paidPlan.percentageCut,
    planCost: paidPlan.cost, balance: 100,
    paymentMethod: { name: 'Cash', type: 'cash' },
    status: SUBSCRIPTION_STATUS.ACTIVE, approvedAt: new Date(), activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  await User.update({ totalBalance: 105, isInDebt: false }, { where: { id: DRIVER_ID } });
}

describe('Driver subscription remaining amounts (spec fixes)', () => {
  it('driver home sends the remaining money of each subscribed plan', async () => {
    await seedPlans();

    const res = await getAgent()
      .get('/api/driver/home')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    const sub = res.body.subscription;
    expect(sub.tier).toBe('free'); // queue order: free plan is current
    expect(sub.balance).toBe(5);
    expect(sub.plan_name).toBe('Free');
    expect(Array.isArray(sub.active_plans)).toBe(true);
    expect(sub.active_plans).toHaveLength(2);
    expect(sub.active_plans[0]).toMatchObject({ plan_name: 'Free', balance: 5, is_current: true });
    expect(sub.active_plans[1]).toMatchObject({ plan_name: 'Pro Monthly', balance: 100, is_current: false });
    expect(sub.active_plans.reduce((sum, p) => sum + p.balance, 0)).toBe(105);
  });

  it('subscription page sends the remaining money of each subscribed plan', async () => {
    await seedPlans();

    const res = await getAgent()
      .get('/api/driver/subscription')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    expect(res.body.subscription.balance).toBe(5);
    expect(res.body.subscription.active_plans).toHaveLength(2);
    const balances = res.body.subscription.active_plans.map((p) => p.balance);
    expect(balances).toEqual(expect.arrayContaining([5, 100]));
    // History rows also carry the remaining balance per plan.
    expect(res.body.history).toHaveLength(2);
    const historyBalances = res.body.history.map((h) => Number(h.balance));
    expect(historyBalances).toEqual(expect.arrayContaining([5, 100]));
  });

  it('current subscription endpoint sends balance + total balance', async () => {
    await seedPlans();

    const res = await getAgent()
      .get('/api/subscriptions/current')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    expect(Number(res.body.subscription.balance)).toBe(5);
    expect(Number(res.body.total_balance)).toBe(105);
    expect(res.body.is_in_debt).toBe(false);
  });

  it('driver home with no active plan reports a free tier with empty plans', async () => {
    const res = await getAgent()
      .get('/api/driver/home')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    expect(res.body.subscription.tier).toBe('free');
    expect(res.body.subscription.balance).toBe(0);
    expect(res.body.subscription.active_plans).toEqual([]);
  });
});
