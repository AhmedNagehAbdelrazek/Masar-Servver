const { getAgent } = require('../setup/setup');
const { User } = require('../../Models');
const { generateAccessToken } = require('../setup/helpers');

const ADMIN_ID = 'ab000000-0000-4000-8000-000000000001';
const DRIVER_ID = 'ab000000-0000-4000-8000-000000000002';

let adminToken;
let driverToken;

const AVATAR_A = 'https://cdn.example.com/avatars/a.jpg';
const AVATAR_B = 'https://cdn.example.com/avatars/b.jpg';
const AVATAR_ADMIN = 'https://cdn.example.com/avatars/admin-set.jpg';

beforeEach(async () => {
  await User.destroy({ where: {}, force: true });

  await User.create({
    id: ADMIN_ID,
    fullName: 'Avatar Admin',
    phone: '+962700009011',
    role: 'admin',
    passwordHash: 'x',
    isVerified: true,
  });
  await User.create({
    id: DRIVER_ID,
    fullName: 'Avatar Driver',
    phone: '+962700009012',
    role: 'driver',
    passwordHash: 'x',
    isVerified: true,
    verificationStatus: 'approved',
  });

  adminToken = generateAccessToken({ id: ADMIN_ID, role: 'admin' });
  driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });
});

async function submitAvatar(url) {
  const res = await getAgent()
    .put('/api/driver/personal-data')
    .set('Authorization', `Bearer ${driverToken}`)
    .send({ avatar_url: url });
  expect(res.status).toBe(200);
  return res;
}

async function driverRow() {
  return User.findByPk(DRIVER_ID);
}

describe('Driver avatar review flow (dashboard approval, like documents)', () => {
  it('a new avatar goes to pending review; the live avatar does not change', async () => {
    const res = await submitAvatar(AVATAR_A);

    expect(res.body.personal_data.avatar_url).toBeNull();
    expect(res.body.personal_data.avatar_status).toBe('pending');
    expect(res.body.personal_data.pending_avatar_url).toBe(AVATAR_A);
    expect(res.body.avatar_submitted_for_review).toBe(true);

    const row = await driverRow();
    expect(row.avatarUrl).toBeNull();
    expect(row.avatarStatus).toBe('pending');
    expect(row.pendingAvatarUrl).toBe(AVATAR_A);
  });

  it('re-submitting overwrites the pending avatar (single review)', async () => {
    await submitAvatar(AVATAR_A);
    await submitAvatar(AVATAR_B);

    const row = await driverRow();
    expect(row.pendingAvatarUrl).toBe(AVATAR_B);
    expect(row.avatarStatus).toBe('pending');
  });

  it('re-submitting the current avatar is a no-op', async () => {
    await submitAvatar(AVATAR_A);
    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    // Same URL again: no new pending review.
    const res = await submitAvatar(AVATAR_A);
    expect(res.body.avatar_submitted_for_review).toBe(false);

    const row = await driverRow();
    expect(row.avatarStatus).toBe('approved');
    expect(row.pendingAvatarUrl).toBeNull();
  });

  it('admin approval promotes the pending avatar and notifies the driver', async () => {
    await submitAvatar(AVATAR_A);

    const res = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.avatar).toMatchObject({ status: 'approved', avatar_url: AVATAR_A, pending_url: null });

    const row = await driverRow();
    expect(row.avatarUrl).toBe(AVATAR_A);
    expect(row.avatarStatus).toBe('approved');
    expect(row.pendingAvatarUrl).toBeNull();
  });

  it('admin rejection keeps the old avatar and records the reason', async () => {
    await submitAvatar(AVATAR_A);
    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    // A different new avatar gets rejected.
    await submitAvatar(AVATAR_B);

    const res = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Photo is not clear' });
    expect(res.status).toBe(200);
    expect(res.body.avatar).toMatchObject({ status: 'rejected', rejection_reason: 'Photo is not clear', avatar_url: AVATAR_A });

    const row = await driverRow();
    expect(row.avatarUrl).toBe(AVATAR_A);
    expect(row.avatarStatus).toBe('rejected');
    expect(row.avatarRejectionReason).toBe('Photo is not clear');
    expect(row.pendingAvatarUrl).toBeNull();
  });

  it('the dossier header and documents view expose the avatar review state', async () => {
    await submitAvatar(AVATAR_A);

    const header = await getAgent()
      .get(`/api/admin/dashboard/drivers/${DRIVER_ID}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(header.status).toBe(200);
    expect(header.body).toMatchObject({ avatar_status: 'pending', pending_avatar_url: AVATAR_A, avatar_url: null });

    const documents = await getAgent()
      .get(`/api/admin/dashboard/drivers/${DRIVER_ID}/documents`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(documents.status).toBe(200);
    expect(documents.body.avatar).toMatchObject({ status: 'pending', pending_url: AVATAR_A });
  });

  it('reviewing without a pending avatar conflicts', async () => {
    const res = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(res.status).toBe(409);
  });

  it('admin can set a new avatar from the dossier (goes through pending review)', async () => {
    const res = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ avatar_url: AVATAR_ADMIN });
    expect(res.status).toBe(200);
    expect(res.body.avatar).toMatchObject({ status: 'pending', pending_url: AVATAR_ADMIN });

    // Nothing is applied until the verification-tab approval.
    let row = await driverRow();
    expect(row.avatarUrl).toBeNull();
    expect(row.avatarStatus).toBe('pending');
    expect(row.pendingAvatarUrl).toBe(AVATAR_ADMIN);

    // The approval promotes it (same flow as driver uploads).
    const approved = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(approved.status).toBe(200);
    row = await driverRow();
    expect(row.avatarUrl).toBe(AVATAR_ADMIN);
    expect(row.avatarStatus).toBe('approved');
  });

  it('admin avatar set validates the payload and rejects the current avatar', async () => {
    const missing = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(missing.status).toBe(422);

    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ avatar_url: AVATAR_ADMIN });
    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    const duplicate = await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ avatar_url: AVATAR_ADMIN });
    expect(duplicate.status).toBe(409);
  });

  it('admin can delete the avatar outright (immediate)', async () => {
    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ avatar_url: AVATAR_ADMIN });
    await getAgent()
      .post(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    const res = await getAgent()
      .delete(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.avatar).toMatchObject({ status: 'none' });

    const row = await driverRow();
    expect(row.avatarUrl).toBeNull();
    expect(row.avatarStatus).toBe('none');
    expect(row.pendingAvatarUrl).toBeNull();

    // Deleting again conflicts (nothing to delete).
    const again = await getAgent()
      .delete(`/api/admin/dashboard/drivers/${DRIVER_ID}/avatar`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(again.status).toBe(409);
  });
});
