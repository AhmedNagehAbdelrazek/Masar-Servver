const { getAgent } = require('../setup/setup');
const { User, PaymentInstruction } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');

const ADMIN_ID = 'f6000000-0000-4000-8000-000000000011';
const DRIVER_ID = 'f6000000-0000-4000-8000-000000000012';
const ADMIN_PHONE = '+962795081121';
const DRIVER_PHONE = '+962795081122';

let adminToken;
let driverToken;

beforeEach(async () => {
  await PaymentInstruction.destroy({ where: {}, force: true });
  await User.destroy({ where: { phone: [ADMIN_PHONE, DRIVER_PHONE] }, force: true });

  await User.create({
    id: ADMIN_ID,
    fullName: 'Instructions Admin',
    phone: ADMIN_PHONE,
    countryCode: 'JO',
    role: 'admin',
    passwordHash: 'hashed',
    isVerified: true,
  });
  await User.create({
    id: DRIVER_ID,
    fullName: 'Instructions Driver',
    phone: DRIVER_PHONE,
    countryCode: 'JO',
    role: 'driver',
    passwordHash: 'hashed',
    isVerified: true,
  });

  adminToken = generateAccessToken({ id: ADMIN_ID, role: 'admin' });
  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
});

describe('US4 - payment instructions endpoints require authentication', () => {
  it('should reject unauthenticated listing', async () => {
    const res = await getAgent().get('/api/admin/payment-instructions');
    expect(res.status).toBe(401);
  });

  it('should reject non-admin reads and writes', async () => {
    const read = await getAgent()
      .get('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(read.status).toBe(403);

    const write = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ instructions: ['hack'] });
    expect(write.status).toBe(403);
  });
});

describe('US4 - admin manages payment instructions', () => {
  it('should return an empty list when none exist', async () => {
    const res = await getAgent()
      .get('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.instructions).toEqual([]);
  });

  it('should save the ordered list and return it', async () => {
    const put = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['ولاية الأولى', 'ولاية الثانية', 'Third line'] });

    expect(put.status).toBe(200);
    expect(put.body.instructions.map((i) => i.text)).toEqual(['ولاية الأولى', 'ولاية الثانية', 'Third line']);
    expect(put.body.instructions.map((i) => i.sort_order)).toEqual([0, 1, 2]);

    const get = await getAgent()
      .get('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(get.status).toBe(200);
    expect(get.body.instructions.map((i) => i.text)).toEqual(['ولاية الأولى', 'ولاية الثانية', 'Third line']);
  });

  it('should replace the list entirely on each save', async () => {
    await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['a', 'b'] });

    const second = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['c'] });

    expect(second.status).toBe(200);
    expect(second.body.instructions).toHaveLength(1);
    expect(second.body.instructions[0].text).toBe('c');
  });

  it('should allow clearing the list', async () => {
    await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['a'] });

    const cleared = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: [] });

    expect(cleared.status).toBe(200);
    expect(cleared.body.instructions).toEqual([]);
  });

  it('should reject a non-array or empty-line payload', async () => {
    const notArray = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: 'nope' });
    expect(notArray.status).toBe(422);

    const blankLine = await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['valid', '   '] });
    expect(blankLine.status).toBe(422);
  });

  it('should expose instructions to drivers on GET /payment-methods', async () => {
    await getAgent()
      .put('/api/admin/payment-instructions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: ['driver-facing line'] });

    const res = await getAgent()
      .get('/api/payment-methods')
      .set('Authorization', `Bearer ${driverToken}`);

    expect(res.status).toBe(200);
    expect(res.body.instructions).toHaveLength(1);
    expect(res.body.instructions[0].text).toBe('driver-facing line');
  });
});
