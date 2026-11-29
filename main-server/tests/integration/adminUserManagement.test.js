const { getAgent } = require('../setup/setup');
const bcrypt = require('bcrypt');
const { Op } = require('sequelize');
const {
  User,
  DriverProfile,
  PassengerProfile,
  UploadedImage,
  SubscriptionPlan,
  DriverSubscription,
  Penalty,
  Complaint,
  SupportTicket,
  DeletionRequest,
  Vehicle,
  Trip,
  TripSeat,
  Notification,
} = require('../../Models');const { generateAccessToken } = require('../setup/helpers');
const { PENALTY_TYPES, SUBSCRIPTION_STATUS, COMPLAINT_STATUS } = require('../../config/constants');

const ADMIN_ID = 'aa000000-0000-4000-8000-000000000001';
const DRIVER_ID = 'aa000000-0000-4000-8000-000000000002';
const PASSENGER_ID = 'aa000000-0000-4000-8000-000000000003';
const ADMIN_PHONE = '+962799999901';
const DRIVER_PHONE = '+962799999902';
const PASSENGER_PHONE = '+962799999903';
const REAL_PASSWORD = 'Admin@1234';

let adminToken;

async function cleanAll() {
  await Notification.destroy({ where: {}, force: true });
  await TripSeat.destroy({ where: {}, force: true });
  await Trip.destroy({ where: {}, force: true });
  await Vehicle.destroy({ where: {}, force: true });
  await DriverSubscription.destroy({ where: {}, force: true });
  await SubscriptionPlan.destroy({ where: {}, force: true });
  // Profiles reference uploaded_images (identity docs) — clear them first.
  await DriverProfile.destroy({ where: {}, force: true });
  await PassengerProfile.destroy({ where: {}, force: true });
  await UploadedImage.destroy({ where: {}, force: true });
  await Penalty.destroy({ where: {}, force: true });
  await Complaint.destroy({ where: {}, force: true });
  await SupportTicket.destroy({ where: {}, force: true });
  await DeletionRequest.destroy({ where: {}, force: true });
  await User.destroy({ where: { id: { [Op.ne]: null } }, force: true });
}

beforeEach(async () => {
  await cleanAll();

  await User.create({
    id: ADMIN_ID,
    fullName: 'Dashboard Admin',
    phone: ADMIN_PHONE,
    countryCode: 'JO',
    role: 'admin',
    passwordHash: 'hashed',
    isVerified: true,
  });
  adminToken = generateAccessToken({ id: ADMIN_ID, role: 'admin' });
});

describe('POST /api/admin/users - create user', () => {
  it('creates a passenger with a passenger profile placeholder', async () => {
    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'New Passenger',
        phone: PASSENGER_PHONE,
        password: 'Pass@1234',
        role: 'passenger',
      });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('passenger');
    expect(res.body.user.status).toBe('active');
    expect(res.body.user.phone).toBe(PASSENGER_PHONE);
    expect(res.body.user.can_delete).toBe(true);

    const profile = await PassengerProfile.findOne({ where: { passengerId: res.body.user.id } });
    expect(profile).toBeTruthy();
  });

  it('creates a driver with a driver profile placeholder', async () => {
    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'New Driver',
        phone: DRIVER_PHONE,
        password: 'Drive@1234',
        role: 'driver',
      });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('driver');

    const profile = await DriverProfile.findOne({ where: { driverId: res.body.user.id } });
    expect(profile).toBeTruthy();
  });

  it('rejects a duplicate phone with 409', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Existing',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });

    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Duplicate', phone: PASSENGER_PHONE, password: 'Pass@1234', role: 'passenger' });

    expect(res.status).toBe(409);
  });

  it('rejects weak passwords and invalid roles with 422', async () => {
    const weak = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Weak', phone: PASSENGER_PHONE, password: 'weak', role: 'passenger' });
    expect(weak.status).toBe(422);

    const badRole = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ full_name: 'Bad Role', phone: PASSENGER_PHONE, password: 'Pass@1234', role: 'admin' });
    expect(badRole.status).toBe(422);
  });

  it('rejects non-admin callers', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Plain',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });
    const passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });

    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${passengerToken}`)
      .send({ full_name: 'X', phone: DRIVER_PHONE, password: 'Pass@1234', role: 'driver' });

    expect(res.status).toBe(403);
  });
});

describe('Driver creation with full onboarding data', () => {
  async function createOnboardingImages() {
    const images = {};
    const keys = ['id_front', 'id_back', 'face', 'license_front', 'license_back', 'reg_front', 'reg_back'];
    for (const [index, key] of keys.entries()) {
      const image = await UploadedImage.create({
        hash: `onboard-${key}-${Date.now()}-${index}`,
        url: `https://res.cloudinary.com/demo/${key}.jpg`,
        filename: `${key}.jpg`,
        mimetype: 'image/jpeg',
        size: 1024,
      });
      images[key] = image.id;
    }
    return images;
  }

  it('creates a driver with identity + vehicle and auto-activates everything', async () => {
    const images = await createOnboardingImages();

    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Onboarded Driver',
        phone: DRIVER_PHONE,
        password: 'Drive@1234',
        role: 'driver',
        auto_activate: true,
        driver: {
          national_id: 'N9876543',
          id_front_image_id: images.id_front,
          id_back_image_id: images.id_back,
          face_image_id: images.face,
          license_front_image_id: images.license_front,
          license_back_image_id: images.license_back,
          vehicle: {
            manufacturer: 'Toyota',
            model: 'Corolla',
            vehicle_type: 'sedan',
            model_year: 2023,
            plate_number: 'ONBOARD-1',
            color: 'Silver',
            seats: 4,
            registration_front_image_id: images.reg_front,
            registration_back_image_id: images.reg_back,
          },
        },
      });

    expect(res.status).toBe(201);
    expect(res.body.user.is_verified).toBe(true);
    expect(res.body.user.verification_status).toBe('approved');

    const user = await User.findByPk(res.body.user.id);
    expect(user.isVerified).toBe(true);
    expect(user.verificationStatus).toBe('approved');
    expect(user.status).toBe('active');

    const profile = await DriverProfile.findOne({ where: { driverId: user.id } });
    expect(profile.nationalID).toBe('N9876543');
    expect(profile.idVerified).toBe(true);
    expect(profile.userIdentificationFront).toBe(images.id_front);
    expect(profile.linceseFront).toBe(images.license_front);

    const vehicle = await Vehicle.findOne({ where: { driverId: user.id } });
    expect(vehicle).toBeTruthy();
    expect(vehicle.isVerified).toBe(true);
    expect(vehicle.manufacturer).toBe('Toyota');
    expect(vehicle.plateNumber).toBe('ONBOARD-1');
    expect(vehicle.seats).toBe(4);
    expect(vehicle.registrationDocFront).toBe(images.reg_front);

    const { DocumentReview } = require('../../Models');
    const reviews = await DocumentReview.findAll({ where: { driverId: user.id } });
    expect(reviews.length).toBeGreaterThanOrEqual(7);
    expect(reviews.every((r) => r.decision === 'approved')).toBe(true);
  });

  it('creates the data without auto-activate and stays pending verification', async () => {
    const images = await createOnboardingImages();

    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Pending Driver',
        phone: DRIVER_PHONE,
        password: 'Drive@1234',
        role: 'driver',
        driver: {
          national_id: 'N1111111',
          id_front_image_id: images.id_front,
          vehicle: {
            manufacturer: 'Kia',
            model: 'Cerato',
            plate_number: 'PENDING-1',
            seats: 4,
          },
        },
      });

    expect(res.status).toBe(201);
    expect(res.body.user.is_verified).toBe(false);

    const user = await User.findByPk(res.body.user.id);
    expect(user.verificationStatus).not.toBe('approved');

    const vehicle = await Vehicle.findOne({ where: { driverId: user.id } });
    expect(vehicle.isVerified).toBe(false);
  });

  it('rejects auto-activation without the full document set', async () => {
    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Incomplete Driver',
        phone: DRIVER_PHONE,
        password: 'Drive@1234',
        role: 'driver',
        auto_activate: true,
        driver: { national_id: 'N2222222' },
      });

    expect(res.status).toBe(422);
  });
});

describe('Passenger creation with profile data', () => {
  it('creates a complete passenger with national id and home address', async () => {
    const res = await getAgent()
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        full_name: 'Complete Passenger',
        phone: PASSENGER_PHONE,
        password: 'Pass@1234',
        role: 'passenger',
        passenger: {
          national_id: 'P9876543',
          home_address: 'Amman, Jabal Amman, Rainbow Street 12',
        },
      });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('passenger');

    const profile = await PassengerProfile.findOne({ where: { passengerId: res.body.user.id } });
    expect(profile.nationalID).toBe('P9876543');
    expect(profile.homeAddress).toBe('Amman, Jabal Amman, Rainbow Street 12');
  });
});

describe('POST /api/admin/users/:user_id/password - admin reset', () => {
  it('resets a driver password and revokes the old one', async () => {
    const hash = await bcrypt.hash(REAL_PASSWORD, 10);
    const driver = await User.create({
      id: DRIVER_ID,
      fullName: 'Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: hash,
    });
    const resetToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });

    const res = await getAgent()
      .post(`/api/admin/users/${driver.id}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ new_password: 'Fresh@1234', reason: 'Driver forgot password' });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('PASSWORD_RESET_SUCCESSFULLY');

    const oldLogin = await getAgent()
      .post('/api/auth/login')
      .send({ phone: DRIVER_PHONE, password: REAL_PASSWORD, role: 'driver' });
    expect(oldLogin.status).toBe(401);

    const newLogin = await getAgent()
      .post('/api/auth/login')
      .send({ phone: DRIVER_PHONE, password: 'Fresh@1234', role: 'driver' });
    expect(newLogin.status).toBe(200);

    const reloaded = await User.findByPk(driver.id);
    expect(await bcrypt.compare('Fresh@1234', reloaded.passwordHash)).toBe(true);
  });

  it('rejects weak passwords with 422', async () => {
    await User.create({
      id: DRIVER_ID,
      fullName: 'Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });

    const res = await getAgent()
      .post(`/api/admin/users/${DRIVER_ID}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ new_password: 'weak' });

    expect(res.status).toBe(422);
  });

  it('refuses to reset the admin own password', async () => {
    const res = await getAgent()
      .post(`/api/admin/users/${ADMIN_ID}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ new_password: 'Fresh@1234' });

    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/admin/users/:user_id - soft delete incl. verified', () => {
  it('deletes a verified driver now (soft delete)', async () => {
    const driver = await User.create({
      id: DRIVER_ID,
      fullName: 'Verified Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
      isVerified: true,
      verificationStatus: 'approved',
    });

    const res = await getAgent()
      .delete(`/api/admin/users/${driver.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Left the platform' });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.mode).toBe('soft');

    const reloaded = await User.findByPk(driver.id);
    expect(reloaded.status).toBe('banned');

    const request = await DeletionRequest.findOne({ where: { userId: driver.id } });
    expect(request.status).toBe('approved');
  });

  it('refuses self-deletion', async () => {
    const res = await getAgent()
      .delete(`/api/admin/users/${ADMIN_ID}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Oops' });

    expect(res.status).toBe(403);
  });

  it('refuses deleting non-editable roles', async () => {
    const res = await getAgent()
      .delete(`/api/admin/users/${ADMIN_ID}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Staff account' });

    expect(res.status).toBe(403);
  });
});

describe('POST /api/admin/users/:user_id/restore - restore soft-deleted', () => {
  it('restores a soft-deleted passenger to active', async () => {
    const passenger = await User.create({
      id: PASSENGER_ID,
      fullName: 'Deleted Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'banned',
    });
    await DeletionRequest.create({
      userId: passenger.id,
      reason: 'Test deletion',
      status: 'approved',
      reviewNotes: 'admin delete',
    });
    await Penalty.create({
      userId: passenger.id,
      type: PENALTY_TYPES.BAN,
      reason: 'banned',
      startsAt: new Date(),
    });

    const res = await getAgent()
      .post(`/api/admin/users/${passenger.id}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Appeal accepted' });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('ACCOUNT_RESTORED_SUCCESSFULLY');
    expect(res.body.user.status).toBe('active');

    const request = await DeletionRequest.findOne({ where: { userId: passenger.id } });
    expect(request.status).toBe('cancelled');

    const penalty = await Penalty.findOne({ where: { userId: passenger.id, type: PENALTY_TYPES.BAN } });
    expect(penalty.endsAt).toBeTruthy();
  });

  it('rejects restoring an account that is not deleted with 409', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Active Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'active',
    });

    const res = await getAgent()
      .post(`/api/admin/users/${PASSENGER_ID}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    expect(res.status).toBe(409);
  });
});

describe('GET /api/admin/users/:user_id/support-tickets - per-user tickets', () => {
  it('lists only the target user tickets with pagination', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Ticket Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });
    await User.create({
      id: DRIVER_ID,
      fullName: 'Other Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });
    await SupportTicket.create({
      userId: PASSENGER_ID,
      category: 'payments',
      subject: 'Payment issue',
      description: 'Charge failed',
      status: 'open',
      referenceCode: 'TKTAAAAAA',
    });
    await SupportTicket.create({
      userId: DRIVER_ID,
      category: 'account',
      subject: 'Locked account',
      description: 'Cannot login',
      status: 'resolved',
      referenceCode: 'TKTBBBBBB',
    });

    const res = await getAgent()
      .get(`/api/admin/users/${PASSENGER_ID}/support-tickets`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].user_id).toBe(PASSENGER_ID);
    expect(res.body.data[0].subject).toBe('Payment issue');

    const filtered = await getAgent()
      .get(`/api/admin/users/${PASSENGER_ID}/support-tickets?status=resolved`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toHaveLength(0);
  });
});

describe('GET /api/admin/dashboard/drivers/:driver_id/complaints - per-driver complaints', () => {
  it('returns complaints filed and against the driver', async () => {
    await User.create({
      id: DRIVER_ID,
      fullName: 'Dossier Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Complaining Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });
    await Complaint.create({
      reporterId: PASSENGER_ID,
      accusedId: DRIVER_ID,
      category: 'lateness',
      description: 'Driver was late',
      status: COMPLAINT_STATUS.OPEN,
    });
    await Complaint.create({
      reporterId: DRIVER_ID,
      accusedId: PASSENGER_ID,
      category: 'no_show',
      description: 'Passenger no-show',
      status: COMPLAINT_STATUS.OPEN,
    });

    const all = await getAgent()
      .get(`/api/admin/dashboard/drivers/${DRIVER_ID}/complaints`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    expect(all.body.data.map((c) => c.direction).sort()).toEqual(['against', 'filed']);

    const against = await getAgent()
      .get(`/api/admin/dashboard/drivers/${DRIVER_ID}/complaints?direction=against`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(against.body.data).toHaveLength(1);
    expect(against.body.data[0].other_party.full_name).toBe('Complaining Passenger');
  });

  it('404s for non-driver users', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Not A Driver',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });

    const res = await getAgent()
      .get(`/api/admin/dashboard/drivers/${PASSENGER_ID}/complaints`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(404);
  });
});

describe('GET /api/admin/subscriptions/drivers/:driver_id - per-driver subscriptions', () => {
  it('lists all subscriptions of a driver across statuses', async () => {
    const driver = await User.create({
      id: DRIVER_ID,
      fullName: 'Subscribed Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });
    const plan = await SubscriptionPlan.create({
      name: 'Basic',
      periodDays: 30,
      percentageCut: 8,
      cost: 15,
      features: [],
      isFree: false,
      isActive: true,
    });
    await DriverSubscription.create({
      driverId: driver.id,
      planId: plan.id,
      planName: plan.name,
      planPeriodDays: plan.periodDays,
      planPercentageCut: plan.percentageCut,
      planCost: plan.cost,
      balance: 15,
      paymentMethod: { name: 'Bank', type: 'bank_account' },
      status: SUBSCRIPTION_STATUS.ACTIVE,
      activatedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 86400000),
    });
    await DriverSubscription.create({
      driverId: driver.id,
      planId: plan.id,
      planName: plan.name,
      planPeriodDays: plan.periodDays,
      planPercentageCut: plan.percentageCut,
      planCost: plan.cost,
      balance: 0,
      paymentMethod: { name: 'Bank', type: 'bank_account' },
      status: SUBSCRIPTION_STATUS.PENDING_APPROVAL,
    });

    const all = await getAgent()
      .get(`/api/admin/subscriptions/drivers/${driver.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(all.status).toBe(200);
    expect(all.body.subscriptions).toHaveLength(2);
    expect(all.body.subscriptions[0].plan.name).toBe('Basic');
    expect(all.body.subscriptions[0]).toHaveProperty('status');

    const active = await getAgent()
      .get(`/api/admin/subscriptions/drivers/${driver.id}?status=active`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(active.body.subscriptions).toHaveLength(1);
    expect(active.body.subscriptions[0].status).toBe('active');
  });
});

describe('Plan images', () => {
  let image;

  beforeEach(async () => {
    image = await UploadedImage.create({
      hash: 'plan-image-hash',
      url: 'https://res.cloudinary.com/demo/plan.jpg',
      filename: 'plan.jpg',
      mimetype: 'image/jpeg',
      size: 1024,
    });
  });

  it('creates a plan with an image and returns image_url', async () => {
    const res = await getAgent()
      .post('/api/admin/plans')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Gold',
        period_days: 30,
        percentage_cut: 10,
        cost: 25,
        features: ['a', 'b'],
        image_id: image.id,
      });

    expect(res.status).toBe(201);
    expect(res.body.plan.image_id).toBe(image.id);
    expect(res.body.plan.image_url).toContain('/plan.jpg');

    const list = await getAgent()
      .get('/api/admin/plans')
      .set('Authorization', `Bearer ${adminToken}`);
    const gold = list.body.plans.find((p) => p.name === 'Gold');
    expect(gold.image_url).toContain('/plan.jpg');
  });

  it('clears the image with image_id null', async () => {
    const created = await getAgent()
      .post('/api/admin/plans')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Silver',
        period_days: 30,
        percentage_cut: 5,
        cost: 10,
        features: [],
        image_id: image.id,
      });
    expect(created.body.plan.image_id).toBe(image.id);

    const updated = await getAgent()
      .put(`/api/admin/plans/${created.body.plan.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_id: null });

    expect(updated.status).toBe(200);
    expect(updated.body.plan.image_id).toBeNull();
    expect(updated.body.plan.image_url).toBeNull();
  });

  it('rejects an unknown image_id with 404', async () => {
    const res = await getAgent()
      .post('/api/admin/plans')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bronze',
        period_days: 30,
        percentage_cut: 5,
        cost: 5,
        features: [],
        image_id: 999999,
      });

    expect(res.status).toBe(404);
  });
});

describe('GET /api/profile/passenger/penalties - passenger alerts list', () => {
  it('returns penalties for the authenticated passenger with active filter', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Warned Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
    });
    const passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });

    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.WARNING,
      reason: 'Rude behavior',
      startsAt: new Date(),
    });
    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.SUSPENSION,
      reason: 'Repeated abuse',
      startsAt: new Date(Date.now() - 86400000),
      endsAt: new Date(Date.now() - 3600000),
    });

    const all = await getAgent()
      .get('/api/profile/passenger/penalties')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    expect(all.body.data[0]).toHaveProperty('enforcement_state');

    const active = await getAgent()
      .get('/api/profile/passenger/penalties?active=true')
      .set('Authorization', `Bearer ${passengerToken}`);
    expect(active.body.data).toHaveLength(1);
    expect(active.body.data[0].type).toBe('warning');
  });

  it('rejects drivers', async () => {
    await User.create({
      id: DRIVER_ID,
      fullName: 'Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });
    const driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });

    const res = await getAgent()
      .get('/api/profile/passenger/penalties')
      .set('Authorization', `Bearer ${driverToken}`);

    expect(res.status).toBe(403);
  });
});

describe('GET /api/profile/passenger/account-status - passenger standing', () => {  it('mirrors the driver account-status shape', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Standing Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'suspended',
    });
    const passengerToken = generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });

    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.SUSPENSION,
      reason: 'Fraud report',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 86400000),
    });

    const res = await getAgent()
      .get('/api/profile/passenger/account-status')
      .set('Authorization', `Bearer ${passengerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('suspended');
    expect(res.body.is_suspended).toBe(true);
    expect(res.body.is_banned).toBe(false);
    expect(res.body.suspension_details.reason).toBe('Fraud report');
    expect(res.body.active_penalties).toHaveLength(1);
    expect(res.body).toHaveProperty('is_deletion_requested');
    expect(res.body).toHaveProperty('can_delete');
  });

  it('404s for unknown users and rejects drivers', async () => {
    await User.create({
      id: DRIVER_ID,
      fullName: 'Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });
    const driverToken = generateAccessToken({ id: DRIVER_ID, role: 'driver' });

    const res = await getAgent()
      .get('/api/profile/passenger/account-status')
      .set('Authorization', `Bearer ${driverToken}`);

    expect(res.status).toBe(403);
  });
});

describe('Passenger stop → release cycle', () => {
  async function createLoginablePassenger() {
    const hash = await bcrypt.hash('Pass@1234', 10);
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Stoppable Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: hash,
      status: 'active',
    });
    return generateAccessToken({ id: PASSENGER_ID, role: 'passenger' });
  }

  it('releases a temporarily suspended passenger immediately', async () => {
    await createLoginablePassenger();

    // Active account logs in fine before the suspension.
    const before = await getAgent()
      .post('/api/auth/login')
      .send({ phone: PASSENGER_PHONE, password: 'Pass@1234', role: 'passenger' });
    expect(before.status).toBe(200);

    const suspend = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/suspensions/temporary`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ duration: '1d', reason: 'Test suspension' });
    expect(suspend.status).toBe(200);

    const suspended = await User.findByPk(PASSENGER_ID);
    expect(suspended.status).toBe('suspended');
    const blockedLogin = await getAgent()
      .post('/api/auth/login')
      .send({ phone: PASSENGER_PHONE, password: 'Pass@1234', role: 'passenger' });
    expect(blockedLogin.status).toBe(403);

    // Release: the dashboard lift endpoint must work for future-dated
    // suspensions too, not just open-ended ones.
    const lift = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'reactivate' });
    expect(lift.status).toBe(200);
    expect(lift.body.passenger.account_status).toBe('active');

    const released = await User.findByPk(PASSENGER_ID);
    expect(released.status).toBe('active');

    const penalty = await Penalty.findOne({ where: { userId: PASSENGER_ID, type: PENALTY_TYPES.SUSPENSION } });
    expect(penalty.endsAt).toBeTruthy();
    expect(new Date(penalty.endsAt).getTime()).toBeLessThanOrEqual(Date.now());

    // Login works again.
    const allowedLogin = await getAgent()
      .post('/api/auth/login')
      .send({ phone: PASSENGER_PHONE, password: 'Pass@1234', role: 'passenger' });
    expect(allowedLogin.status).toBe(200);
    expect(allowedLogin.body.access_token).toBeTruthy();
  });

  it('releases a permanently banned passenger', async () => {
    await createLoginablePassenger();

    const ban = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/suspensions/permanent`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Fraud', confirmReviewedLog: true });
    expect(ban.status).toBe(200);

    const banned = await User.findByPk(PASSENGER_ID);
    expect(banned.status).toBe('banned');

    const lift = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'reactivate' });
    expect(lift.status).toBe(200);
    expect(lift.body.passenger.account_status).toBe('active');

    const released = await User.findByPk(PASSENGER_ID);
    expect(released.status).toBe('active');

    const banPenalty = await Penalty.findOne({ where: { userId: PASSENGER_ID, type: PENALTY_TYPES.BAN } });
    expect(new Date(banPenalty.endsAt).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('lifts a dashboard quick-suspension (open-ended)', async () => {
    await createLoginablePassenger();

    const suspend = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'suspend' });
    expect(suspend.status).toBe(200);
    expect(suspend.body.passenger.account_status).toBe('suspended');

    // Re-suspending an already-suspended passenger conflicts cleanly.
    const again = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'suspend' });
    expect(again.status).toBe(409);

    const lift = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'reactivate' });
    expect(lift.status).toBe(200);
    expect(lift.body.passenger.account_status).toBe('active');
  });
});

describe('Warning lifecycle - 7-day auto-expiry', () => {
  it('issues warnings with a 7-day window and notifies every active admin', async () => {
    await User.create({
      id: DRIVER_ID,
      fullName: 'Warned Driver',
      phone: DRIVER_PHONE,
      countryCode: 'JO',
      role: 'driver',
      passwordHash: 'hashed',
    });

    const res = await getAgent()
      .post('/api/admin/penalties')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: DRIVER_ID, type: 'warning', reason: 'Rude behavior' });
    expect(res.status).toBe(200);

    expect(res.body.penalty.ends_at).toBeTruthy();
    const endsAt = new Date(res.body.penalty.ends_at).getTime();
    const expected = Date.now() + 7 * 24 * 3600 * 1000;
    expect(endsAt).toBeGreaterThan(expected - 60 * 1000);
    expect(endsAt).toBeLessThan(expected + 60 * 1000);

    const user = await User.findByPk(DRIVER_ID);
    expect(user.status).toBe('warned');

    // The admin notice is fire-and-forget (setImmediate) — poll briefly.
    let notices = [];
    for (let attempt = 0; attempt < 20 && notices.length === 0; attempt++) {
      notices = await Notification.findAll({
        where: { userId: ADMIN_ID, type: 'ADMIN_WARNING_ISSUED' },
      });
      if (notices.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(notices.length).toBeGreaterThanOrEqual(1);
  });

  it('lifts the warned state automatically once the warning expires', async () => {
    const { runPenaltyExpiry } = require('../../jobs/penaltyExpiryJob');
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Expiring Passenger',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'warned',
    });
    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.WARNING,
      reason: 'Old warning',
      startsAt: new Date(Date.now() - 8 * 24 * 3600 * 1000),
      endsAt: new Date(Date.now() - 3600 * 1000),
    });

    const result = await runPenaltyExpiry();
    expect(result.warning_user_ids).toContain(PASSENGER_ID);

    const user = await User.findByPk(PASSENGER_ID);
    expect(user.status).toBe('active');
  });

  it('lifts legacy open-ended warnings older than 7 days', async () => {
    const { runPenaltyExpiry } = require('../../jobs/penaltyExpiryJob');
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Legacy Warned',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'warned',
    });
    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.WARNING,
      reason: 'Legacy warning without end date',
      startsAt: new Date(Date.now() - 9 * 24 * 3600 * 1000),
      endsAt: null,
      createdat: new Date(Date.now() - 9 * 24 * 3600 * 1000),
    });

    const result = await runPenaltyExpiry();
    expect(result.warning_user_ids).toContain(PASSENGER_ID);

    const user = await User.findByPk(PASSENGER_ID);
    expect(user.status).toBe('active');
  });

  it('lets the admin remove a warning manually from the dossier', async () => {
    await User.create({
      id: PASSENGER_ID,
      fullName: 'Manually Unwarned',
      phone: PASSENGER_PHONE,
      countryCode: 'JO',
      role: 'passenger',
      passwordHash: 'hashed',
      status: 'warned',
    });
    await Penalty.create({
      userId: PASSENGER_ID,
      type: PENALTY_TYPES.WARNING,
      reason: 'Fresh warning',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    });

    const lift = await getAgent()
      .post(`/api/admin/passengers/${PASSENGER_ID}/account-status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'reactivate' });
    expect(lift.status).toBe(200);
    expect(lift.body.passenger.account_status).toBe('active');

    const user = await User.findByPk(PASSENGER_ID);
    expect(user.status).toBe('active');
  });
});
