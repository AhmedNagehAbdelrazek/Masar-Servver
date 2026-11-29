import { body, query, param, ValidationChain } from 'express-validator';
import { ROLES, USER_STATUS } from '../../config/constants';
import V from '../../config/messages/validation-keys';

export const adminUserListValidation: ValidationChain[] = [
  query('role')
    .optional()
    .isIn(Object.values(ROLES)).withMessage(V.ROLE_MUST_BE_ONE_OF_PASSENGER_DRIVER_ADMIN_SUPPORT_MODERATOR),
  query('status')
    .optional()
    .isIn(Object.values(USER_STATUS)).withMessage(V.STATUS_MUST_BE_ONE_OF_ACTIVE_WARNED_SUSPENDED_BANNED),
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage(V.PAGE_MUST_BE_A_POSITIVE_INTEGER),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }).withMessage(V.LIMIT_MUST_BE_AN_INTEGER_BETWEEN_1_AND_100),
];

export const updateUserStatusValidation: ValidationChain[] = [
  param('user_id').isUUID().withMessage(V.USER_ID_MUST_BE_A_VALID_UUID),
  body('status')
    .notEmpty().withMessage(V.STATUS_IS_REQUIRED)
    .isIn(Object.values(USER_STATUS)).withMessage(V.STATUS_MUST_BE_ONE_OF_ACTIVE_WARNED_SUSPENDED_BANNED),
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

export const deleteUserValidation: ValidationChain[] = [
  param('user_id').isUUID().withMessage(V.USER_ID_MUST_BE_A_VALID_UUID),
];

export const adminUserIdValidation: ValidationChain[] = [
  param('user_id').isUUID().withMessage(V.USER_ID_MUST_BE_A_VALID_UUID),
];

export const updateAdminUserValidation: ValidationChain[] = [
  ...adminUserIdValidation,
  body('full_name')
    .optional()
    .trim()
    .isLength({ min: 3, max: 120 }).withMessage(V.FULL_NAME_MUST_BE_3_120_CHARACTERS),
  body('phone')
    .optional()
    .trim()
    .matches(/^\+?[0-9]{8,15}$/).withMessage(V.PHONE_NUMBER_MUST_BE_A_VALID_INTERNATIONAL_NUMBER),
  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isEmail().withMessage(V.EMAIL_MUST_BE_A_VALID_EMAIL_ADDRESS)
    .normalizeEmail(),
  body('age')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 18, max: 100 }).withMessage(V.AGE_MUST_BE_AN_INTEGER_BETWEEN_18_AND_100),
  body('gender')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(['male', 'female']).withMessage(V.GENDER_MUST_BE_MALE_OR_FEMALE),
  body('role')
    .optional()
    .isIn(['passenger', 'driver']).withMessage(V.ROLE_MUST_BE_PASSENGER_OR_DRIVER),
  body('status')
    .optional()
    .isIn(Object.values(USER_STATUS)).withMessage(V.STATUS_MUST_BE_ONE_OF_ACTIVE_WARNED_SUSPENDED_BANNED),
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

export const deleteAdminUserValidation: ValidationChain[] = [
  ...adminUserIdValidation,
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

// Dashboard: create a passenger/driver account with an initial password.
export const createAdminUserValidation: ValidationChain[] = [
  body('full_name')
    .trim()
    .notEmpty().withMessage(V.FULL_NAME_IS_REQUIRED)
    .isLength({ min: 3, max: 120 }).withMessage(V.FULL_NAME_MUST_BE_3_120_CHARACTERS),
  body('phone')
    .trim()
    .notEmpty().withMessage(V.PHONE_NUMBER_IS_REQUIRED)
    .matches(/^\+?[0-9]{8,15}$/).withMessage(V.PHONE_NUMBER_MUST_BE_A_VALID_INTERNATIONAL_NUMBER),
  body('password')
    .notEmpty().withMessage(V.PASSWORD_IS_REQUIRED)
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/)
    .withMessage(V.PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND as string),
  body('role')
    .notEmpty().withMessage(V.ROLE_IS_REQUIRED)
    .isIn(['passenger', 'driver']).withMessage(V.ROLE_MUST_BE_PASSENGER_OR_DRIVER),
  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isEmail().withMessage(V.EMAIL_MUST_BE_A_VALID_EMAIL_ADDRESS)
    .normalizeEmail(),
  body('age')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 18, max: 100 }).withMessage(V.AGE_MUST_BE_AN_INTEGER_BETWEEN_18_AND_100),
  body('gender')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(['male', 'female']).withMessage(V.GENDER_MUST_BE_MALE_OR_FEMALE),
  body('locale')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(['ar', 'en']).withMessage('LOCALE_MUST_BE_AR_OR_EN'),
  // Dashboard driver onboarding payload (optional; driver role only).
  body('auto_activate')
    .optional()
    .isBoolean().withMessage('AUTO_ACTIVATE_MUST_BE_A_BOOLEAN')
    .toBoolean(),
  body('driver')
    .optional({ nullable: true })
    .isObject().withMessage('DRIVER_MUST_BE_AN_OBJECT'),
  // Dashboard passenger onboarding payload (optional; passenger role only).
  body('passenger')
    .optional({ nullable: true })
    .isObject().withMessage('PASSENGER_MUST_BE_AN_OBJECT'),
  body('passenger.national_id')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 30 }).withMessage('NATIONAL_ID_MUST_BE_AT_MOST_30_CHARACTERS'),
  body('passenger.home_address')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 500 }).withMessage('HOME_ADDRESS_MUST_BE_AT_MOST_500_CHARACTERS'),
  body('driver.national_id')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 30 }).withMessage('NATIONAL_ID_MUST_BE_AT_MOST_30_CHARACTERS'),
  body('driver.id_front_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.id_back_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.face_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.license_front_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.license_back_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.vehicle')
    .optional({ nullable: true })
    .isObject().withMessage('VEHICLE_MUST_BE_AN_OBJECT'),
  body('driver.vehicle.manufacturer')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 80 }).withMessage('VEHICLE_MAKE_MUST_BE_AT_MOST_80_CHARACTERS'),
  body('driver.vehicle.model')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 80 }).withMessage('VEHICLE_MODEL_MUST_BE_AT_MOST_80_CHARACTERS'),
  body('driver.vehicle.vehicle_type')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(['sedan', 'suv', 'van', 'bus', 'hatchback']).withMessage('VEHICLE_TYPE_MUST_BE_ONE_OF_SEDAN_SUV_VAN_BUS_HATCHBACK'),
  body('driver.vehicle.model_year')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1990, max: 2100 }).withMessage('MODEL_YEAR_MUST_BE_A_VALID_YEAR'),
  body('driver.vehicle.plate_number')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 20 }).withMessage('PLATE_NUMBER_MUST_BE_AT_MOST_20_CHARACTERS'),
  body('driver.vehicle.color')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 30 }).withMessage('VEHICLE_COLOR_MUST_BE_AT_MOST_30_CHARACTERS'),
  body('driver.vehicle.seats')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1, max: 30 }).withMessage('SEATS_MUST_BE_AN_INTEGER_BETWEEN_1_AND_30'),
  body('driver.vehicle.registration_front_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.vehicle.registration_back_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.vehicle.photo_front_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('driver.vehicle.photo_back_image_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('IMAGE_ID_MUST_BE_A_POSITIVE_INTEGER'),
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

// Dashboard: admin resets another user's password.
export const adminPasswordResetValidation: ValidationChain[] = [
  ...adminUserIdValidation,
  body('new_password')
    .notEmpty().withMessage(V.NEW_PASSWORD_IS_REQUIRED)
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/)
    .withMessage(V.PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND as string),
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

// Dashboard: restore a soft-deleted account.
export const restoreAdminUserValidation: ValidationChain[] = [
  ...adminUserIdValidation,
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];

export const deletionRequestListValidation: ValidationChain[] = [
  query('status')
    .optional()
    .isIn(['all', 'pending', 'approved', 'rejected', 'cancelled'])
    .withMessage(V.STATUS_MUST_BE_ONE_OF_PENDING_APPROVED_REJECTED_CANCELLED_2),
  query('search')
    .optional()
    .isString().withMessage(V.SEARCH_MUST_BE_A_STRING)
    .trim()
    .isLength({ max: 100 }).withMessage(V.SEARCH_MUST_BE_AT_MOST_100_CHARACTERS),
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage(V.PAGE_MUST_BE_A_POSITIVE_INTEGER),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }).withMessage(V.LIMIT_MUST_BE_AN_INTEGER_BETWEEN_1_AND_100),
];

export const deletionRequestReviewValidation: ValidationChain[] = [
  param('request_id').isUUID().withMessage(V.REQUEST_ID_MUST_BE_A_VALID_UUID),
  body('status')
    .notEmpty().withMessage(V.STATUS_IS_REQUIRED)
    .isIn(['approved', 'rejected']).withMessage(V.STATUS_MUST_BE_ONE_OF_APPROVED_REJECTED),
  body('review_notes')
    .optional({ nullable: true })
    .isString().trim().isLength({ max: 2000 }).withMessage(V.REASON_MUST_BE_AT_MOST_2000_CHARACTERS),
];

export const moderateTripValidation: ValidationChain[] = [
  param('trip_id').isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  body('action')
    .notEmpty().withMessage(V.ACTION_IS_REQUIRED)
    .isIn(['unpublish', 'block', 'restore']).withMessage(V.ACTION_MUST_BE_ONE_OF_UNPUBLISH_BLOCK_RESTORE),
  body('reason')
    .optional()
    .isString().trim().isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_A_STRING_500_CHARACTERS),
];




const _exported = {
  adminUserListValidation,
  updateUserStatusValidation,
  deleteUserValidation,
  adminUserIdValidation,
  updateAdminUserValidation,
  deleteAdminUserValidation,
  createAdminUserValidation,
  adminPasswordResetValidation,
  restoreAdminUserValidation,
  deletionRequestListValidation,
  deletionRequestReviewValidation,
  moderateTripValidation,
};
export default _exported;

// CommonJS interop
// @ts-ignore
if (typeof module !== 'undefined' && module.exports) {
  // @ts-ignore
  module.exports = {
    adminUserListValidation,
    updateUserStatusValidation,
    deleteUserValidation,
    adminUserIdValidation,
    updateAdminUserValidation,
    deleteAdminUserValidation,
    createAdminUserValidation,
    adminPasswordResetValidation,
    restoreAdminUserValidation,
    deletionRequestListValidation,
    deletionRequestReviewValidation,
    moderateTripValidation,
  };
  // @ts-ignore
  module.exports.adminUserListValidation = adminUserListValidation;
  // @ts-ignore
  module.exports.updateUserStatusValidation = updateUserStatusValidation;
  // @ts-ignore
  module.exports.deleteUserValidation = deleteUserValidation;
  // @ts-ignore
  module.exports.adminUserIdValidation = adminUserIdValidation;
  // @ts-ignore
  module.exports.updateAdminUserValidation = updateAdminUserValidation;
  // @ts-ignore
  module.exports.deleteAdminUserValidation = deleteAdminUserValidation;
  // @ts-ignore
  module.exports.createAdminUserValidation = createAdminUserValidation;
  // @ts-ignore
  module.exports.adminPasswordResetValidation = adminPasswordResetValidation;
  // @ts-ignore
  module.exports.restoreAdminUserValidation = restoreAdminUserValidation;
  // @ts-ignore
  module.exports.deletionRequestListValidation = deletionRequestListValidation;
  // @ts-ignore
  module.exports.deletionRequestReviewValidation = deletionRequestReviewValidation;
  // @ts-ignore
  module.exports.moderateTripValidation = moderateTripValidation;
  // @ts-ignore
  module.exports.default = _exported;
}
