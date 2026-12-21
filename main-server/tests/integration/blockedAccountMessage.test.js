const { getAgent } = require('../setup/setup');
const { User, Penalty } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const { PENALTY_TYPES } = require('../../config/constants');

// Blocked accounts receive the SPECIFIC stop message: the reason the admin
// wrote on the penalty (and the lift date for timed suspensions) instead of
// the generic "account is banned/suspended" text.
const DRIVER_ID = 'ae000000-0000-4000-8000-000000000001';
const DRIVER_PHONE = '+962705000101';
const REASON = 'Repeated trip cancellations';
const DETAILS = 'Third strike this month';

let driverToken;

beforeEach(async () => {
  await Penalty.destroy({ where: {}, force: true });
  await User.destroy({ where: { id: DRIVER_ID }, force: true });
  await User.create({
    id: DRIVER_ID,
    fullName: 'Blocked Driver',
    phone: DRIVER_PHONE,
    role: 'driver',
    passwordHash: 'x',
    isVerified: true,
    verificationStatus: 'approved',
  });
  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
});

async function issueStop(type, extra = {}) {
  await Penalty.create({
    userId: DRIVER_ID,
    type,
    reason: REASON,
    details: DETAILS,
    startsAt: new Date(),
    issuedBy: '00000000-0000-4000-8000-000000000099',
    ...extra,
  });
  // penaltyService flips the account status when it issues a stop; mirror it.
  const status = type === PENALTY_TYPES.BAN ? 'banned' : 'suspended';
  await User.update({ status }, { where: { id: DRIVER_ID } });
}

describe('Blocked-account messages carry the admin-written reason', () => {
  it('login with an open suspension shows the reason + details', async () => {
    await issueStop(PENALTY_TYPES.SUSPENSION, { endsAt: null });

    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: DRIVER_PHONE, password: 'Whatever@1', role: 'driver' });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(REASON);
    expect(res.body.message).toContain(DETAILS);
  });

  it('a timed suspension also shows the lift date', async () => {
    const endsAt = new Date(Date.now() + 7 * 86400000);
    await issueStop(PENALTY_TYPES.SUSPENSION, { endsAt });

    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: DRIVER_PHONE, password: 'Whatever@1', role: 'driver' });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(REASON);
    expect(res.body.message).toContain(endsAt.toISOString().slice(0, 10));
  });

  it('a ban shows the permanent-ban reason', async () => {
    await issueStop(PENALTY_TYPES.BAN);

    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: DRIVER_PHONE, password: 'Whatever@1', role: 'driver' });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(REASON);
  });

  it('gated driver actions surface the reason (suspended)', async () => {
    await issueStop(PENALTY_TYPES.SUSPENSION, { endsAt: null });

    const res = await getAgent()
      .put('/api/driver/personal-data')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ display_name: 'Still Trying' });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(REASON);
  });

  it('gated driver actions surface the reason (banned, read path too)', async () => {
    await issueStop(PENALTY_TYPES.BAN);

    const res = await getAgent()
      .get('/api/driver/personal-data')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(REASON);
  });

  it('expired penalties no longer block: the account works again', async () => {
    await Penalty.create({
      userId: DRIVER_ID,
      type: PENALTY_TYPES.SUSPENSION,
      reason: REASON,
      startsAt: new Date(Date.now() - 8 * 86400000),
      endsAt: new Date(Date.now() - 86400000),
      issuedBy: '00000000-0000-4000-8000-000000000099',
    });
    // An expired penalty's status flip is lifted separately (expiry sweep /
    // lift action); the row itself no longer gates.
    await User.update({ status: 'active' }, { where: { id: DRIVER_ID } });

    const res = await getAgent()
      .put('/api/driver/personal-data')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ display_name: 'Back Again' });
    expect(res.status).toBe(200);
  });

  it('a stop with no penalty row falls back to the generic message', async () => {
    // status suspended but no penalty rows at all (legacy/manual state).
    await User.update({ status: 'suspended' }, { where: { id: DRIVER_ID } });

    const res = await getAgent()
      .put('/api/driver/personal-data')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ display_name: 'Silent Block' });
    expect(res.status).toBe(403);
    expect(res.body.message).not.toContain(REASON);
  });
});
