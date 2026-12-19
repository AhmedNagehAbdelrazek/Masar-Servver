import { body, param, query, ValidationChain, Meta } from 'express-validator';
import { GENDER_PREFERENCE, BOOKING_STATUS, VEHICLE_TYPES, TRIP_STATUS } from '../../config/constants';
import V from '../../config/messages/validation-keys';
import { hasTimezoneOffset } from '../time';

// GET /trips/driver/my-trips filters: lifecycle status, "today trips" and
// "requested trips" (trips materialized from accepted ride requests).
export const driverTripsValidation: ValidationChain[] = [
  query('status')
    .optional()
    .isIn(Object.values(TRIP_STATUS)).withMessage(V.STATUS_MUST_BE_ONE_OF_PUBLISHED_FULL_IN_PROGRESS_ONGOING_COMPLETED_ABANDONED_CANCELLED),
  query('today')
    .optional()
    .isIn(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']).withMessage(V.TODAY_MUST_BE_A_BOOLEAN),
  query('requested')
    .optional()
    .isIn(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']).withMessage(V.REQUESTED_MUST_BE_A_BOOLEAN),
];

export const createTripValidation: ValidationChain[] = [
  body('origin_city')
    .trim()
    .notEmpty().withMessage(V.ORIGIN_CITY_IS_REQUIRED_2)
    .isLength({ max: 100 }).withMessage(V.ORIGIN_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  body('origin_area')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.ORIGIN_AREA_MUST_BE_AT_MOST_120_CHARACTERS),

  body('origin_lat')
    .optional()
    .isDecimal().withMessage(V.ORIGIN_LATITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lat = parseFloat(String(value));
      if (lat < -90 || lat > 90) throw new Error(V.ORIGIN_LATITUDE_MUST_BE_BETWEEN_90_AND_90);
      return true;
    }),

  body('origin_lng')
    .optional()
    .isDecimal().withMessage(V.ORIGIN_LONGITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lng = parseFloat(String(value));
      if (lng < -180 || lng > 180) throw new Error(V.ORIGIN_LONGITUDE_MUST_BE_BETWEEN_180_AND_180);
      return true;
    }),

  body('destination_city')
    .trim()
    .notEmpty().withMessage(V.DESTINATION_CITY_IS_REQUIRED_2)
    .isLength({ max: 100 }).withMessage(V.DESTINATION_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  body('destination_area')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.DESTINATION_AREA_MUST_BE_AT_MOST_120_CHARACTERS),

  body('destination_lat')
    .optional()
    .isDecimal().withMessage(V.DESTINATION_LATITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lat = parseFloat(String(value));
      if (lat < -90 || lat > 90) throw new Error(V.DESTINATION_LATITUDE_MUST_BE_BETWEEN_90_AND_90);
      return true;
    }),

  body('destination_lng')
    .optional()
    .isDecimal().withMessage(V.DESTINATION_LONGITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lng = parseFloat(String(value));
      if (lng < -180 || lng > 180) throw new Error(V.DESTINATION_LONGITUDE_MUST_BE_BETWEEN_180_AND_180);
      return true;
    }),

  body('waypoints')
    .optional()
    .isArray().withMessage(V.WAYPOINTS_MUST_BE_AN_ARRAY),
  body('waypoints.*.stop_name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('waypoints.*.name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('waypoints.*.stop_lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('waypoints.*.lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('waypoints.*.stop_lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('waypoints.*.lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),

  // Pickup / Drop-off points created with the trip (TripStop rows with name + lat/lng)
  body('pickup_point')
    .optional()
    .isObject().withMessage(V.STOPS_MUST_BE_AN_ARRAY),
  body('pickup_point.name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('pickup_point.stop_name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('pickup_point.lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('pickup_point.stop_lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('pickup_point.lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('pickup_point.stop_lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('pickup_point.city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.STOP_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  body('dropoff_point')
    .optional()
    .isObject().withMessage(V.STOPS_MUST_BE_AN_ARRAY),
  body('dropoff_point.name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('dropoff_point.stop_name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('dropoff_point.lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('dropoff_point.stop_lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('dropoff_point.lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('dropoff_point.stop_lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('dropoff_point.city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.STOP_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  // Full stops array (alternative to waypoints + pickup/dropoff) — same shape as updateTrip
  body('stops')
    .optional()
    .isArray().withMessage(V.STOPS_MUST_BE_AN_ARRAY),
  body('stops.*.name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('stops.*.stop_name')
    .optional()
    .trim()
    .isLength({ max: 120 }).withMessage(V.STOP_NAME_MUST_BE_AT_MOST_120_CHARACTERS),
  body('stops.*.city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.STOP_CITY_MUST_BE_AT_MOST_100_CHARACTERS),
  body('stops.*.address')
    .optional()
    .trim()
    .isLength({ max: 255 }).withMessage(V.STOP_ADDRESS_MUST_BE_AT_MOST_255_CHARACTERS),
  body('stops.*.lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.stop_lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.stop_lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.stop_type')
    .optional()
    .isIn(['pickup', 'dropoff', 'both']).withMessage(V.STOP_TYPE_MUST_BE_PICKUP_DROPOFF_OR_BOTH),
  body('stops.*.stop_order')
    .optional()
    .isInt({ min: 1 }).withMessage(V.STOP_ORDER_MUST_BE_A_POSITIVE_INTEGER),

  body('departure_time')
    .notEmpty().withMessage(V.DEPARTURE_TIME_IS_REQUIRED)
    .isISO8601().withMessage(V.DEPARTURE_TIME_MUST_BE_A_VALID_ISO_8601_DATETIME)
    .custom((value: unknown) => {
      if (!hasTimezoneOffset(value)) throw new Error(V.DATETIME_MUST_INCLUDE_TIMEZONE);
      if (new Date(String(value)) <= new Date()) throw new Error(V.DEPARTURE_TIME_MUST_BE_IN_THE_FUTURE);
      return true;
    }),

  body('type_of_trip')
    .notEmpty().withMessage(V.TRIP_TYPE_IS_REQUIRED)
    .isIn(['once', 'repeated']).withMessage(V.TRIP_TYPE_MUST_BE_ONCE_OR_REPEATED),

  body('repeated_days')
    .if(body('type_of_trip').equals('repeated'))
    .notEmpty().withMessage(V.REPEATED_DAYS_ARE_REQUIRED_FOR_RECURRING_TRIPS)
    .isArray({ min: 1 }).withMessage(V.AT_LEAST_ONE_DAY_MUST_BE_SELECTED)
    .custom((days: unknown) => {
      if (!Array.isArray(days) || !(days as number[]).every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        throw new Error(V.REPEATED_DAYS_MUST_BE_INTEGERS_BETWEEN_0_SUNDAY_AND_6_SATURDAY);
      }
      return true;
    }),

  body('repeated_end_date')
    .if(body('type_of_trip').equals('repeated'))
    .notEmpty().withMessage(V.END_DATE_IS_REQUIRED_FOR_RECURRING_TRIPS)
    .isDate().withMessage(V.END_DATE_MUST_BE_A_VALID_DATE)
    .custom((value: unknown, { req }: Meta) => {
      // Calendar dates are Jordan days: compare Jordan midnight
      // against the timezone-aware departure instant.
      const endDate = new Date(`${String(value)}T00:00:00+03:00`);
      const departure = new Date(String((req as unknown as { body: Record<string, unknown> }).body.departure_time));
      if (Number.isNaN(endDate.getTime()) || Number.isNaN(departure.getTime())) {
        throw new Error(V.END_DATE_MUST_BE_A_VALID_DATE);
      }
      if (endDate <= departure) throw new Error(V.END_DATE_MUST_BE_AFTER_DEPARTURE_DATE);
      return true;
    }),

  body('allowed_type')
    .optional()
    .isIn(Object.values(GENDER_PREFERENCE)).withMessage(V.ALLOWED_TYPE_MUST_BE_ONE_OF_ALL_WOMEN_ONLY_MEN_ONLY),

  body('fare_per_seat')
    .notEmpty().withMessage(V.FARE_PER_SEAT_IS_REQUIRED)
    .isDecimal({ decimal_digits: '1,2' }).withMessage(V.FARE_MUST_BE_A_DECIMAL_WITH_UP_TO_2_DECIMAL_PLACES)
    .custom((value: unknown) => {
      if (parseFloat(String(value)) < 0) throw new Error(V.FARE_CANNOT_BE_NEGATIVE);
      return true;
    }),

  body('seats')
    .notEmpty().withMessage(V.SEATS_CONFIGURATION_IS_REQUIRED)
    .isArray({ min: 1 }).withMessage(V.AT_LEAST_ONE_SEAT_MUST_BE_CONFIGURED),
  body('seats.*.seat_number')
    .isInt({ min: 1 }).withMessage(V.SEAT_NUMBER_MUST_BE_A_POSITIVE_INTEGER),
  body('seats.*.type')
    .isIn(['driver', 'available', 'unavailable']).withMessage(V.SEAT_TYPE_MUST_BE_DRIVER_AVAILABLE_OR_UNAVAILABLE),

  body('instructions')
    .optional()
    .isArray({ min: 1 }).withMessage(V.INSTRUCTIONS_MUST_BE_A_NON_EMPTY_ARRAY)
    .custom((arr: unknown) => {
      if (!Array.isArray(arr) || !(arr as unknown[]).every((item) => typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 1000)) {
        throw new Error(V.EACH_INSTRUCTION_MUST_BE_A_NON_EMPTY_STRING_OF_AT_MOST_1000);
      }
      return true;
    })
    .customSanitizer((arr: unknown) => (arr as string[]).map((s) => s.trim())),

  body('additional_instructions')
    .optional()
    .trim()
    .isLength({ max: 1000 }).withMessage(V.ADDITIONAL_INSTRUCTIONS_MUST_BE_AT_MOST_1000_CHARACTERS),
];

export const searchAvailableTripsValidation: ValidationChain[] = [
  query('origin_city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.ORIGIN_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  query('destination_city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.DESTINATION_CITY_MUST_BE_AT_MOST_100_CHARACTERS),

  // Optional proximity search (spec 013 P1). Coordinates take precedence over
  // city strings; the city values remain as the fallback when coordinates are
  // missing.
  query('origin_lat')
    .optional()
    .isDecimal().withMessage(V.ORIGIN_LATITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lat = parseFloat(String(value));
      if (lat < -90 || lat > 90) throw new Error(V.ORIGIN_LATITUDE_MUST_BE_BETWEEN_90_AND_90);
      return true;
    }),

  query('origin_lng')
    .optional()
    .isDecimal().withMessage(V.ORIGIN_LONGITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lng = parseFloat(String(value));
      if (lng < -180 || lng > 180) throw new Error(V.ORIGIN_LONGITUDE_MUST_BE_BETWEEN_180_AND_180);
      return true;
    }),

  query('destination_lat')
    .optional()
    .isDecimal().withMessage(V.DESTINATION_LATITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lat = parseFloat(String(value));
      if (lat < -90 || lat > 90) throw new Error(V.DESTINATION_LATITUDE_MUST_BE_BETWEEN_90_AND_90);
      return true;
    }),

  query('destination_lng')
    .optional()
    .isDecimal().withMessage(V.DESTINATION_LONGITUDE_MUST_BE_A_DECIMAL)
    .custom((value: unknown) => {
      const lng = parseFloat(String(value));
      if (lng < -180 || lng > 180) throw new Error(V.DESTINATION_LONGITUDE_MUST_BE_BETWEEN_180_AND_180);
      return true;
    }),

  query('origin_radius_m')
    .optional()
    .isInt({ min: 100, max: 10000 }).withMessage(V.SEARCH_ORIGIN_RADIUS_MUST_BE_AN_INTEGER_BETWEEN_100_AND_10000),

  query('destination_radius_m')
    .optional()
    .isInt({ min: 100, max: 10000 }).withMessage(V.SEARCH_DESTINATION_RADIUS_MUST_BE_AN_INTEGER_BETWEEN_100_AND_10000),

  query('include_enroute')
    .optional()
    .isIn(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']).withMessage(V.SEARCH_INCLUDE_ENROUTE_MUST_BE_A_BOOLEAN),

  // "Today trips" filter: restrict the search to the current Jordan day.
  query('today')
    .optional()
    .isIn(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']).withMessage(V.TODAY_MUST_BE_A_BOOLEAN),

  query('sort')
    .optional()
    .isIn(['best_match', 'departure_time', 'distance']).withMessage(V.SEARCH_SORT_MUST_BE_ONE_OF_BEST_MATCH_DEPARTURE_TIME_DISTANCE),

  // query('date')
  //   .optional()
  //   .isDate().withMessage(V.DATE_MUST_BE_A_VALID_DATE_YYYY_MM_DD)
  //   .custom((value: unknown) => {
  //     const date = new Date(`${String(value)}T00:00:00`);
  //     const today = new Date();
  //     today.setHours(0, 0, 0, 0);
  //     if (date < today) throw new Error(V.DATE_CANNOT_BE_IN_THE_PAST);
  //     return true;
  //   }),

  query('gender_preference')
    .optional()
    .isIn(Object.values(GENDER_PREFERENCE)).withMessage(V.GENDER_PREFERENCE_MUST_BE_ONE_OF_ALL_WOMEN_ONLY_MEN_ONLY),

  query('time_from')
    .optional()
    .matches(/^([01]\d|2[0-3]):([0-5]\d)$/).withMessage(V.DEPARTURE_TIME_MUST_BE_IN_HH_MM_FORMAT),

  query('time_to')
    .optional()
    .matches(/^([01]\d|2[0-3]):([0-5]\d)$/).withMessage(V.DEPARTURE_TIME_MUST_BE_IN_HH_MM_FORMAT)
    .custom((value: unknown, { req }: Meta) => {
      if ((req as unknown as { query: Record<string, unknown> }).query.time_from && String(value) < String((req as unknown as { query: Record<string, unknown> }).query.time_from)) {
        throw new Error(V.TIME_FROM_AFTER_TIME_TO);
      }
      return true;
    }),

  query('vehicle_type')
    .optional()
    .isIn(Object.values(VEHICLE_TYPES)).withMessage(V.VEHICLE_TYPE_MUST_BE_ONE_OF_SEDAN_SUV_VAN_BUS_HATCHBACK),

  query('seats')
    .optional()
    .isInt({ min: 1 }).withMessage(V.SEATS_MUST_BE_POSITIVE_INTEGER),
];

export const tripParamValidation: ValidationChain[] = [
  param('trip_id')
    .isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
];

export const tripPassengersValidation: ValidationChain[] = [
  ...tripParamValidation,
  query('status')
    .optional()
    .isIn(Object.values(BOOKING_STATUS)).withMessage(V.STATUS_MUST_BE_ONE_OF_PENDING_CONFIRMED_CANCELLED_COMPLETED_NO_SHOW),
];

export const lockSeatValidation: ValidationChain[] = [
  param('trip_id')
    .isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  body('seat_number')
    .optional()
    .isInt({ min: 1 }).withMessage(V.SEAT_NUMBER_MUST_BE_A_POSITIVE_INTEGER),
  body('seat_numbers')
    .optional()
    .isArray({ min: 1 }).withMessage(V.SEAT_NUMBERS_MUST_BE_A_NON_EMPTY_ARRAY)
    .custom((arr: unknown) => {
      if (!Array.isArray(arr) || !(arr as unknown[]).every((n) => Number.isInteger(Number(n)) && Number(n) >= 1)) {
        throw new Error(V.SEAT_NUMBERS_MUST_BE_POSITIVE_INTEGERS);
      }
      return true;
    }),
  body()
    .custom((_: unknown, { req }: Meta) => {
      const hasSingle = (req as unknown as { body: Record<string, unknown> }).body.seat_number !== undefined
        && (req as unknown as { body: Record<string, unknown> }).body.seat_number !== null;
      const hasMulti = (req as unknown as { body: Record<string, unknown> }).body.seat_numbers !== undefined
        && (req as unknown as { body: Record<string, unknown> }).body.seat_numbers !== null;
      if ((hasSingle && hasMulti) || (!hasSingle && !hasMulti)) {
        throw new Error(V.PROVIDE_SEAT_NUMBER_OR_SEAT_NUMBERS_NOT_BOTH);
      }
      return true;
    }),
];

export const releaseSeatLockValidation: ValidationChain[] = [
  param('trip_id')
    .isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  param('seat_number')
    .isInt({ min: 1 }).withMessage(V.SEAT_NUMBER_MUST_BE_A_POSITIVE_INTEGER),
];

const TRIP_ATTR_KEYS = ['smoking_allowed', 'women_only', 'ac', 'pets', 'luggage', 'music'];

export const updateTripValidation: ValidationChain[] = [
  param('trip_id')
    .isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),

  body('fare_per_seat')
    .optional()
    .isDecimal({ decimal_digits: '1,2' }).withMessage(V.FARE_MUST_BE_A_DECIMAL_WITH_UP_TO_2_DECIMAL_PLACES)
    .custom((value: unknown) => {
      if (parseFloat(String(value)) < 0) throw new Error(V.FARE_CANNOT_BE_NEGATIVE);
      return true;
    }),

  body('departure_time')
    .optional()
    .isISO8601().withMessage(V.DEPARTURE_TIME_MUST_BE_A_VALID_ISO_8601_DATETIME)
    .custom((value: unknown) => {
      if (!hasTimezoneOffset(value)) throw new Error(V.DATETIME_MUST_INCLUDE_TIMEZONE);
      if (new Date(String(value)) <= new Date()) throw new Error(V.DEPARTURE_TIME_MUST_BE_IN_THE_FUTURE);
      return true;
    }),

  body('arrival_time')
    .optional()
    .isISO8601().withMessage(V.ARRIVAL_TIME_MUST_BE_A_VALID_ISO_8601_DATETIME)
    .custom((value: unknown) => {
      if (!hasTimezoneOffset(value)) throw new Error(V.DATETIME_MUST_INCLUDE_TIMEZONE);
      return true;
    }),

  body('gender_preference')
    .optional()
    .isIn(Object.values(GENDER_PREFERENCE)).withMessage(V.GENDER_PREFERENCE_MUST_BE_ONE_OF_ALL_WOMEN_ONLY_MEN_ONLY),

  body('driver_instructions')
    .optional()
    .isArray().withMessage(V.DRIVER_INSTRUCTIONS_MUST_BE_AN_ARRAY)
    .custom((arr: unknown) => {
      if (!Array.isArray(arr) || !(arr as unknown[]).every((item) => typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 1000)) {
        throw new Error(V.EACH_INSTRUCTION_MUST_BE_A_NON_EMPTY_STRING_OF_AT_MOST_1000);
      }
      return true;
    })
    .customSanitizer((arr: unknown) => (arr as string[]).map((s) => s.trim())),

  body('additional_instructions')
    .optional()
    .trim()
    .isLength({ max: 1000 }).withMessage(V.ADDITIONAL_INSTRUCTIONS_MUST_BE_AT_MOST_1000_CHARACTERS),

  body('attributes')
    .optional()
    .isArray().withMessage(V.ATTRIBUTES_MUST_BE_AN_ARRAY),
  body('attributes.*.attr_key')
    .optional()
    .isIn(TRIP_ATTR_KEYS).withMessage(V.ATTRIBUTE_KEY_MUST_BE_ONE_OF_SMOKING_ALLOWED_WOMEN_ONLY_AC_PETS),
  body('attributes.*.attr_value')
    .optional()
    .isIn(['true', 'false', 'yes', 'no']).withMessage(V.ATTRIBUTE_VALUE_MUST_BE_TRUE_FALSE_YES_NO),

  body('stops')
    .optional()
    .isArray().withMessage(V.STOPS_MUST_BE_AN_ARRAY),
  body('stops.*.city')
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage(V.STOP_CITY_MUST_BE_AT_MOST_100_CHARACTERS),
  body('stops.*.address')
    .optional()
    .trim()
    .isLength({ max: 255 }).withMessage(V.STOP_ADDRESS_MUST_BE_AT_MOST_255_CHARACTERS),
  body('stops.*.lat')
    .optional()
    .isDecimal().withMessage(V.STOP_LATITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.lng')
    .optional()
    .isDecimal().withMessage(V.STOP_LONGITUDE_MUST_BE_A_DECIMAL),
  body('stops.*.stop_type')
    .optional()
    .isIn(['pickup', 'dropoff', 'both']).withMessage(V.STOP_TYPE_MUST_BE_PICKUP_DROPOFF_OR_BOTH),
  body('stops.*.stop_order')
    .optional()
    .isInt({ min: 1 }).withMessage(V.STOP_ORDER_MUST_BE_A_POSITIVE_INTEGER),
  body('stops.*.estimated_arrival')
    .optional()
    .isISO8601().withMessage(V.ESTIMATED_ARRIVAL_MUST_BE_A_VALID_ISO_8601_DATETIME)
    .custom((value: unknown) => {
      if (!hasTimezoneOffset(value)) throw new Error(V.DATETIME_MUST_INCLUDE_TIMEZONE);
      return true;
    }),
];

export const cancelTripValidation: ValidationChain[] = [
  param('trip_id').isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  body('reason')
    .trim()
    .notEmpty().withMessage(V.CANCELLATION_REASON_IS_REQUIRED)
    .isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_AT_MOST_500_CHARACTERS),
  body('note')
    .optional()
    .trim()
    .isLength({ max: 500 }).withMessage(V.NOTE_MUST_BE_AT_MOST_500_CHARACTERS),
];

export const abandonTripValidation: ValidationChain[] = [
  param('trip_id').isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  body('reason')
    .optional()
    .trim()
    .isLength({ max: 500 }).withMessage(V.REASON_MUST_BE_AT_MOST_500_CHARACTERS),
];




export const confirmPassengersValidation: ValidationChain[] = [
  param('trip_id').isUUID().withMessage(V.TRIP_ID_MUST_BE_A_VALID_UUID),
  body('passengers')
    .isArray({ min: 1 }).withMessage('PASSENGERS_MUST_BE_A_NON_EMPTY_ARRAY')
    .custom((value: unknown) => {
      if (!Array.isArray(value) || value.length === 0) {
        throw new Error('PASSENGERS_MUST_BE_A_NON_EMPTY_ARRAY');
      }
      if (value.length > 100) throw new Error('PASSENGERS_MUST_CONTAIN_AT_MOST_100_ITEMS');
      const ids = new Set<string>();
      for (const item of value as Array<Record<string, unknown>>) {
        const id = item && item.booking_id;
        if (typeof id !== 'string' || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)) {
          throw new Error('EACH_PASSENGER_MUST_HAVE_A_VALID_BOOKING_ID');
        }
        if (typeof item.was_on_trip !== 'boolean') {
          throw new Error('WAS_ON_TRIP_MUST_BE_A_BOOLEAN');
        }
        if (ids.has(id)) throw new Error('DUPLICATE_BOOKING_ID');
        ids.add(id);
      }
      return true;
    }),
];


const _exported = { createTripValidation, searchAvailableTripsValidation, lockSeatValidation, releaseSeatLockValidation, updateTripValidation, tripParamValidation, tripPassengersValidation, cancelTripValidation, abandonTripValidation, confirmPassengersValidation, driverTripsValidation };
export default _exported;

// CommonJS interop
// @ts-ignore
if (typeof module !== 'undefined' && module.exports) {
  // @ts-ignore
  module.exports = { createTripValidation, searchAvailableTripsValidation, lockSeatValidation, releaseSeatLockValidation, updateTripValidation, tripParamValidation, tripPassengersValidation, cancelTripValidation, abandonTripValidation, confirmPassengersValidation, driverTripsValidation };
  // @ts-ignore
  module.exports.createTripValidation = createTripValidation;
  // @ts-ignore
  module.exports.searchAvailableTripsValidation = searchAvailableTripsValidation;
  // @ts-ignore
  module.exports.lockSeatValidation = lockSeatValidation;
  // @ts-ignore
  module.exports.releaseSeatLockValidation = releaseSeatLockValidation;
  // @ts-ignore
  module.exports.updateTripValidation = updateTripValidation;
  // @ts-ignore
  module.exports.tripParamValidation = tripParamValidation;
  // @ts-ignore
  module.exports.tripPassengersValidation = tripPassengersValidation;
  // @ts-ignore
  module.exports.cancelTripValidation = cancelTripValidation;
  // @ts-ignore
  module.exports.abandonTripValidation = abandonTripValidation;
  // @ts-ignore
  module.exports.confirmPassengersValidation = confirmPassengersValidation;
  // @ts-ignore
  module.exports.default = _exported;
}
