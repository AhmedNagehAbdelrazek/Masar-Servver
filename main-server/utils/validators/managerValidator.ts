import { body, param, query, ValidationChain } from 'express-validator';
import {
  STAFF_ROLES,
  PERMISSION_RESOURCES,
  PERMISSION_ACTIONS,
  USER_STATUS,
} from '../../config/constants';
import V from '../../config/messages/validation-keys';

const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
const STAFF_ROLE_LIST = Object.values(STAFF_ROLES);
const RESOURCE_KEYS = Object.values(PERMISSION_RESOURCES);
const ACTION_KEYS = Object.values(PERMISSION_ACTIONS);

const permissionsValidation: ValidationChain[] = [
  body('permissions')
    .optional({ nullable: true })
    .isArray().withMessage(V.PERMISSIONS_MUST_BE_AN_ARRAY),
  body('permissions.*.resource')
    .isString().withMessage(V.INVALID_PERMISSION_RESOURCE)
    .isIn(RESOURCE_KEYS).withMessage(V.INVALID_PERMISSION_RESOURCE),
  body('permissions.*.actions')
    .isArray({ min: 1 }).withMessage(V.PERMISSION_ACTIONS_MUST_BE_A_NON_EMPTY_ARRAY),
  body('permissions.*.actions.*')
    .isString().withMessage(V.INVALID_PERMISSION_ACTION)
    .isIn(ACTION_KEYS).withMessage(V.INVALID_PERMISSION_ACTION),
];

export const managerMatrixValidation: ValidationChain[] = [];

export const managerListValidation: ValidationChain[] = [
  query('status')
    .optional()
    .isIn(['active', 'warned', 'suspended']).withMessage(V.STATUS_MUST_BE_ONE_OF_ACTIVE_WARNED_SUSPENDED_BANNED),
  query('search')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 120 }).withMessage(V.SEARCH_TERM_MUST_BE_AT_MOST_120_CHARACTERS),
];

export const createManagerValidation: ValidationChain[] = [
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
    .matches(PASSWORD_REGEX)
    .withMessage(V.PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND as string),
  body('role')
    .notEmpty().withMessage(V.ROLE_IS_REQUIRED)
    .isIn(STAFF_ROLE_LIST).withMessage(V.ROLE_MUST_BE_SUPPORT_OR_MODERATOR),
  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isEmail().withMessage(V.EMAIL_MUST_BE_A_VALID_EMAIL_ADDRESS),
  ...permissionsValidation,
  body('reason')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 1000 }).withMessage(V.REASON_MUST_BE_AT_MOST_1000_CHARACTERS),
];

export const managerIdValidation: ValidationChain[] = [
  param('user_id')
    .isUUID().withMessage(V.USER_ID_MUST_BE_A_VALID_UUID),
];

export const updateManagerValidation: ValidationChain[] = [
  ...managerIdValidation,
  body('full_name')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ min: 3, max: 120 }).withMessage(V.FULL_NAME_MUST_BE_3_120_CHARACTERS),
  body('phone')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .matches(/^\+?[0-9]{8,15}$/).withMessage(V.PHONE_NUMBER_MUST_BE_A_VALID_INTERNATIONAL_NUMBER),
  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isEmail().withMessage(V.EMAIL_MUST_BE_A_VALID_EMAIL_ADDRESS),
  body('status')
    .optional({ nullable: true, checkFalsy: true })
    .isIn([USER_STATUS.ACTIVE, USER_STATUS.SUSPENDED]).withMessage(V.STATUS_MUST_BE_ACTIVE_OR_SUSPENDED),
  ...permissionsValidation,
  body('reason')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 1000 }).withMessage(V.REASON_MUST_BE_AT_MOST_1000_CHARACTERS),
];

export const managerPasswordResetValidation: ValidationChain[] = [
  ...managerIdValidation,
  body('new_password')
    .notEmpty().withMessage(V.NEW_PASSWORD_IS_REQUIRED)
    .matches(PASSWORD_REGEX)
    .withMessage(V.PASSWORD_MUST_BE_AT_LEAST_8_CHARACTERS_WITH_UPPERCASE_LOWERCASE_NUMBER_AND as string),
  body('reason')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 1000 }).withMessage(V.REASON_MUST_BE_AT_MOST_1000_CHARACTERS),
];

export const deleteManagerValidation: ValidationChain[] = [
  ...managerIdValidation,
  body('reason')
    .optional({ nullable: true, checkFalsy: true })
    .isString().trim().isLength({ max: 1000 }).withMessage(V.REASON_MUST_BE_AT_MOST_1000_CHARACTERS),
];

const _exported = { managerMatrixValidation, managerListValidation, createManagerValidation, managerIdValidation, updateManagerValidation, managerPasswordResetValidation, deleteManagerValidation };
export default _exported;

// CommonJS interop
// @ts-ignore
if (typeof module !== 'undefined' && module.exports) {
  // @ts-ignore
  module.exports = _exported;
  // @ts-ignore
  module.exports.default = _exported;
}
