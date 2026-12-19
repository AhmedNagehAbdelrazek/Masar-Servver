const { getAgent } = require('../setup/setup');
const { User } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');
const bcrypt = require('bcrypt');

// Dashboard staff login: the login form sends an explicit expected role
// (admin/support/moderator) and may authenticate by email OR phone.
const ADMIN_PHONE = '+962709000101';
const MANAGER_PHONE = '+962709000102';
const MANAGER_EMAIL = 'manager@masar.app';
const PASSWORD = 'Passw0rd!';

beforeEach(async () => {
  await User.destroy({ where: {}, force: true });
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  await User.create({
    id: 'ac000000-0000-4000-8000-000000000001',
    fullName: 'Staff Admin',
    phone: ADMIN_PHONE,
    role: 'admin',
    passwordHash,
    isVerified: true,
  });
  await User.create({
    id: 'ac000000-0000-4000-8000-000000000002',
    fullName: 'Staff Manager',
    phone: MANAGER_PHONE,
    email: MANAGER_EMAIL,
    role: 'support',
    passwordHash,
    isVerified: true,
  });
});

describe('Dashboard staff login (role toggle + email/phone identifier)', () => {
  it('a support manager logs in with the matching role (phone identifier)', async () => {
    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: MANAGER_PHONE, password: PASSWORD, role: 'support' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('support');
    expect(res.body.access_token).toBeDefined();
  });

  it('a support manager logs in with the matching role (email identifier)', async () => {
    const res = await getAgent()
      .post('/api/auth/login')
      .send({ email: MANAGER_EMAIL, password: PASSWORD, role: 'support' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('support');
    expect(res.body.user.phone).toBe(MANAGER_PHONE);
  });

  it('the expected role must match the account role', async () => {
    const wrongRole = await getAgent()
      .post('/api/auth/login')
      .send({ phone: MANAGER_PHONE, password: PASSWORD, role: 'admin' });
    expect(wrongRole.status).toBe(403);

    const managerAsAdmin = await getAgent()
      .post('/api/auth/login')
      .send({ email: MANAGER_EMAIL, password: PASSWORD, role: 'admin' });
    expect(managerAsAdmin.status).toBe(403);
  });

  it('moderator is an accepted dashboard role', async () => {
    // The seeded manager is support; a moderator account behaves the same.
    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    await User.create({
      id: 'ac000000-0000-4000-8000-000000000003',
      fullName: 'Staff Moderator',
      phone: '+962709000103',
      role: 'moderator',
      passwordHash,
      isVerified: true,
    });
    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: '+962709000103', password: PASSWORD, role: 'moderator' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('moderator');
  });

  it('email lookup is case-insensitive and password still matters', async () => {
    const uppercase = await getAgent()
      .post('/api/auth/login')
      .send({ email: 'MANAGER@MASAR.APP', password: PASSWORD, role: 'support' });
    expect(uppercase.status).toBe(200);

    const wrongPassword = await getAgent()
      .post('/api/auth/login')
      .send({ email: MANAGER_EMAIL, password: 'Wrong@1234', role: 'support' });
    expect(wrongPassword.status).toBe(401);
  });

  it('phone or email is required', async () => {
    const res = await getAgent()
      .post('/api/auth/login')
      .send({ password: PASSWORD, role: 'admin' });
    expect(res.status).toBe(422);
  });

  it('passenger/driver phone login keeps working (backward compatible)', async () => {
    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    await User.create({
      id: 'ac000000-0000-4000-8000-000000000004',
      fullName: 'Plain Passenger',
      phone: '+962709000104',
      role: 'passenger',
      passwordHash,
      isVerified: true,
    });
    const res = await getAgent()
      .post('/api/auth/login')
      .send({ phone: '+962709000104', password: PASSWORD, role: 'passenger' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('passenger');
  });
});
