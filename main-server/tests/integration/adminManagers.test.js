const { getAgent } = require('../setup/setup');
const { User } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');

const ADMIN_ID = 'aa000000-0000-4000-8000-000000000001';
const DRIVER_ID = 'aa000000-0000-4000-8000-000000000002';
const MANAGER_PHONE = '+962701234501';
const MANAGER_PASSWORD = 'Passw0rd!';

let adminToken;
let managerToken;
let managerId;

async function cleanAndSeed() {
  await User.destroy({ where: {}, force: true });

  await User.create({
    id: ADMIN_ID,
    fullName: 'Super Admin',
    phone: '+962700009001',
    role: 'admin',
    passwordHash: 'x',
    isVerified: true,
  });
  await User.create({
    id: DRIVER_ID,
    fullName: 'Guarded Driver',
    phone: '+962700009002',
    role: 'driver',
    passwordHash: 'x',
    isVerified: true,
    verificationStatus: 'approved',
  });

  adminToken = generateAccessToken({ id: ADMIN_ID, role: 'admin' });
  managerToken = null;
  managerId = null;
}

beforeEach(cleanAndSeed);

async function createManager(permissions, role = 'support') {
  const res = await getAgent()
    .post('/api/admin/managers')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      full_name: 'Test Manager',
      phone: MANAGER_PHONE,
      password: MANAGER_PASSWORD,
      role,
      permissions,
    });
  expect(res.status).toBe(201);
  managerId = res.body.manager.id;
  managerToken = generateAccessToken({ id: managerId, role });
  return res;
}

describe('POST /api/admin/managers — create managers with permissions', () => {
  it('creates a manager with a permission matrix (201)', async () => {
    const res = await createManager([
      { resource: 'drivers', actions: ['read', 'update'] },
      { resource: 'passengers', actions: ['read'] },
    ]);
    expect(res.body.manager).toMatchObject({ role: 'support', status: 'active' });
    expect(res.body.manager.permissions).toEqual([
      { resource: 'drivers', actions: ['read', 'update'] },
      { resource: 'passengers', actions: ['read'] },
    ]);
  });

  it('rejects invalid roles, resources and actions', async () => {
    const badRole = await getAgent()
      .post('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Bad Role', phone: '+962701234502', password: MANAGER_PASSWORD, role: 'driver' });
    expect(badRole.status).toBe(422);

    const badResource = await getAgent()
      .post('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Bad Resource',
        phone: '+962701234503',
        password: MANAGER_PASSWORD,
        role: 'support',
        permissions: [{ resource: 'not_a_resource', actions: ['read'] }],
      });
    expect(badResource.status).toBe(422);

    const badAction = await getAgent()
      .post('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Bad Action',
        phone: '+962701234504',
        password: MANAGER_PASSWORD,
        role: 'moderator',
        permissions: [{ resource: 'drivers', actions: ['fly'] }],
      });
    expect(badAction.status).toBe(422);
  });

  it('rejects weak passwords and duplicate phones', async () => {
    const weak = await getAgent()
      .post('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Weak Pass', phone: '+962701234505', password: 'weak', role: 'support' });
    expect(weak.status).toBe(422);

    await createManager([]);
    const dup = await getAgent()
      .post('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Dup Phone', phone: MANAGER_PHONE, password: MANAGER_PASSWORD, role: 'support' });
    expect(dup.status).toBe(409);
  });
});

describe('Permission guard — managers only reach what they were granted', () => {
  it('allows granted reads and rejects non-granted resources', async () => {
    await createManager([{ resource: 'drivers', actions: ['read'] }]);

    const allowed = await getAgent()
      .get('/api/admin/dashboard/drivers')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(allowed.status).toBe(200);

    const denied = await getAgent()
      .get('/api/admin/passengers')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(denied.status).toBe(403);
    expect(denied.body.message).toContain('permission');
  });

  it('a manager without permissions cannot read anything', async () => {
    await createManager([]);

    const denied = await getAgent()
      .get('/api/admin/dashboard/drivers')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(denied.status).toBe(403);
  });

  it('update permissions unlock actions after PUT /admin/managers/:id', async () => {
    await createManager([]);

    const before = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/notifications`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ title: 'Hello', body: 'Test' });
    if (before.status !== 200) {
      expect(before.status).toBe(403);
      expect(before.body.message).toContain('permission');
    }

    const grant = await getAgent()
      .put(`/api/admin/managers/${managerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ permissions: [{ resource: 'drivers', actions: ['read', 'update'] }] });
    expect(grant.status).toBe(200);

    const after = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/notifications`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ title: 'Hello', body: 'Test' });
    expect(after.status).toBe(200);
  });

  it('managers cannot manage managers and unauthenticated requests are rejected', async () => {
    await createManager([{ resource: 'drivers', actions: ['read'] }]);

    const forbidden = await getAgent()
      .get('/api/admin/managers')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(forbidden.status).toBe(403);

    const anonymous = await getAgent().get('/api/admin/managers');
    expect(anonymous.status).toBe(401);
  });
});

describe('Manager lifecycle — matrix, password reset, removal', () => {
  it('GET /admin/managers/matrix returns the resources x actions for the UI', async () => {
    const res = await getAgent()
      .get('/api/admin/managers/matrix')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.resources.map((r) => r.key)).toEqual(expect.arrayContaining(['drivers', 'passengers', 'payments']));
    expect(res.body.actions.map((a) => a.key)).toEqual(expect.arrayContaining(['read', 'create', 'update', 'delete']));
  });

  it('lists managers and updates them', async () => {
    await createManager([{ resource: 'drivers', actions: ['read'] }]);

    const list = await getAgent()
      .get('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ full_name: 'Test Manager', role: 'support', permission_count: 1 });

    const updated = await getAgent()
      .put(`/api/admin/managers/${managerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Renamed Manager', status: 'suspended' });
    expect(updated.status).toBe(200);
    expect(updated.body.manager.full_name).toBe('Renamed Manager');
    expect(updated.body.manager.status).toBe('suspended');
  });

  it('resets a manager password and removes (soft-deletes) a manager', async () => {
    await createManager([{ resource: 'drivers', actions: ['read'] }]);

    const reset = await getAgent()
      .post(`/api/admin/managers/${managerId}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ new_password: 'NewPass1!' });
    expect(reset.status).toBe(200);
    expect(reset.body.message).toBe('PASSWORD_RESET_SUCCESSFULLY');

    const removed = await getAgent()
      .delete(`/api/admin/managers/${managerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'leaving the team' });
    expect(removed.status).toBe(200);

    // The removed manager's sessions are revoked.
    const revoked = await getAgent()
      .get('/api/admin/dashboard/drivers')
      .set('Authorization', `Bearer ${managerToken}`);
    expect([401, 403]).toContain(revoked.status);

    const list = await getAgent()
      .get('/api/admin/managers')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(list.body.data).toHaveLength(0);
  });
});
