export const ROLES = {
  PASSENGER: 'passenger',
  DRIVER: 'driver',
  ADMIN: 'admin',
  SUPPORT: 'support',
  MODERATOR: 'moderator',
} as const;
export type Role = (typeof ROLES)[keyof typeof ROLES];

export const USER_STATUS = {
  ACTIVE: 'active',
  WARNED: 'warned',
  SUSPENDED: 'suspended',
  BANNED: 'banned',
} as const;
export type UserStatus = (typeof USER_STATUS)[keyof typeof USER_STATUS];

// A warning is not permanent: it lifts itself after this many days (or earlier
// when an admin removes it manually from the dashboard). Admins are notified
// about both paths when the warning is issued.
export const WARNING_EXPIRY_DAYS = 7;

export const GENDER = {
  MALE: 'male',
  FEMALE: 'female',
} as const;
export type Gender = (typeof GENDER)[keyof typeof GENDER];

export const VEHICLE_TYPES = {
  SEDAN: 'sedan',
  SUV: 'suv',
  VAN: 'van',
  BUS: 'bus',
  HATCHBACK: 'hatchback',
} as const;
export type VehicleType = (typeof VEHICLE_TYPES)[keyof typeof VEHICLE_TYPES];

export const TRIP_STATUS = {
  PUBLISHED: 'published',
  FULL: 'full',
  IN_PROGRESS: 'in_progress',
  ONGOING: 'ongoing',
  COMPLETED: 'completed',
  ABANDONED: 'abandoned',
  CANCELLED: 'cancelled',
} as const;
export type TripStatus = (typeof TRIP_STATUS)[keyof typeof TRIP_STATUS];

/**
 * Assumed duration of a trip for driver overlap detection (hours). A driver
 * cannot publish another trip whose [departure, departure + duration) window
 * overlaps an existing active trip's window.
 * 
 * Set to 1 to enforce a 1-hour minimum gap between trip departures.
 * (Previously 0 which silently disabled the overlap guard.)
 */
export const TRIP_DURATION_HOURS = 1;

// Trip integrity / reminder tunables. Overridable per environment.
export const TRIP_ABANDON_WARN_MINUTES = Number(process.env.TRIP_ABANDON_WARN_MINUTES || 10);
export const TRIP_ABANDON_AFTER_MINUTES = Number(process.env.TRIP_ABANDON_AFTER_MINUTES || 20);
export const TRIP_REMINDER_LEAD_MINUTES = Number(process.env.TRIP_REMINDER_LEAD_MINUTES || 10);
export const REQUEST_TRIP_TIME_TOLERANCE_MINUTES = Number(
  process.env.REQUEST_TRIP_TIME_TOLERANCE_MINUTES || 15,
);



export const SEAT_TYPE = {
  DRIVER: 'driver',
  UNAVAILABLE: 'unavailable',
  AVAILABLE: 'available',
} as const;
export type SeatType = (typeof SEAT_TYPE)[keyof typeof SEAT_TYPE];

export const GENDER_PREFERENCE = {
  ALL: 'all',
  WOMEN_ONLY: 'women_only',
  MEN_ONLY: 'men_only',
} as const;
export type GenderPreference = (typeof GENDER_PREFERENCE)[keyof typeof GENDER_PREFERENCE];

export const BOOKING_STATUS = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  CANCELLED: 'cancelled',
  COMPLETED: 'completed',
  NO_SHOW: 'no_show',
} as const;
export type BookingStatus = (typeof BOOKING_STATUS)[keyof typeof BOOKING_STATUS];

export const PAYMENT_STATUS = {
  PENDING: 'pending',
  PAID_CASH: 'paid_cash',
  PAID_OTHER: 'paid_other',
  DISPUTED: 'disputed',
} as const;
export type PaymentStatus = (typeof PAYMENT_STATUS)[keyof typeof PAYMENT_STATUS];

export const RIDE_REQUEST_STATUS = {
  OPEN: 'open',
  OFFERED: 'offered',
  ACCEPTED: 'accepted',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;
export type RideRequestStatus = (typeof RIDE_REQUEST_STATUS)[keyof typeof RIDE_REQUEST_STATUS];

export const REQUEST_OFFER_STATUS = {
  SENT: 'sent',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  EXPIRED: 'expired',
} as const;
export type RequestOfferStatus = (typeof REQUEST_OFFER_STATUS)[keyof typeof REQUEST_OFFER_STATUS];

export const COMPLAINT_STATUS = {
  OPEN: 'open',
  REVIEWING: 'reviewing',
  RESOLVED: 'resolved',
  DISMISSED: 'dismissed',
} as const;
export type ComplaintStatus = (typeof COMPLAINT_STATUS)[keyof typeof COMPLAINT_STATUS];

export const PENALTY_TYPES = {
  WARNING: 'warning',
  SUSPENSION: 'suspension',
  BAN: 'ban',
} as const;
export type PenaltyType = (typeof PENALTY_TYPES)[keyof typeof PENALTY_TYPES];

export const TICKET_STATUS = {
  OPEN: 'open',
  IN_PROGRESS: 'in_progress',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
} as const;
export type TicketStatus = (typeof TICKET_STATUS)[keyof typeof TICKET_STATUS];

export const TICKET_PRIORITY = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  URGENT: 'urgent',
} as const;
export type TicketPriority = (typeof TICKET_PRIORITY)[keyof typeof TICKET_PRIORITY];

export const SUBSCRIPTION_TIER = {
  FREE: 'free',
  PRO_MONTHLY: 'pro_monthly',
  PRO_ANNUAL: 'pro_annual',
} as const;
export type SubscriptionTier = (typeof SUBSCRIPTION_TIER)[keyof typeof SUBSCRIPTION_TIER];

export const STOP_TYPE = {
  PICKUP: 'pickup',
  DROPOFF: 'dropoff',
  BOTH: 'both',
} as const;
export type StopType = (typeof STOP_TYPE)[keyof typeof STOP_TYPE];

export const SUBSCRIPTION_STATUS = {
  PENDING_APPROVAL: 'pending_approval',
  ACTIVE: 'active',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
} as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUS)[keyof typeof SUBSCRIPTION_STATUS];

export const PLAN_STATUS = {
  MOST_REQUESTED: 'most_requested',
  FREQUENT: 'frequent',
  POPULAR: 'popular',
} as const;
export type PlanStatus = (typeof PLAN_STATUS)[keyof typeof PLAN_STATUS];

export const PAYMENT_METHOD_TYPE = {
  BANK_ACCOUNT: 'bank_account',
  E_WALLET: 'e-wallet',
  MOBILE_MONEY: 'mobile_money',
} as const;
export type PaymentMethodType = (typeof PAYMENT_METHOD_TYPE)[keyof typeof PAYMENT_METHOD_TYPE];

export const VERIFICATION_STATUS = {
  UNVERIFIED: 'unverified',
  PENDING: 'pending',
  REJECTED: 'rejected',
  APPROVED: 'approved',
} as const;
export type VerificationStatus = (typeof VERIFICATION_STATUS)[keyof typeof VERIFICATION_STATUS];

export const VERIFICATION_FIELD_KEYS = [
  'national_id',
  'license',
  'personal_photo',
  'vehicle_registration',
  'vehicle_photo',
  'vehicle_details',
  'personal_details',
] as const;
export type VerificationFieldKey = (typeof VERIFICATION_FIELD_KEYS)[number];

export const FREE_OFFER_TYPE = {
  TRIPS: 'trips',
  CREDIT: 'credit',
} as const;
export type FreeOfferType = (typeof FREE_OFFER_TYPE)[keyof typeof FREE_OFFER_TYPE];

export const SOS_STATUS = {
  PENDING: 'pending',
  ACKNOWLEDGED: 'acknowledged',
  RESOLVED: 'resolved',
  CANCELLED: 'cancelled',
} as const;
export type SosStatus = (typeof SOS_STATUS)[keyof typeof SOS_STATUS];

export const SOS_URGENCY = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const;
export type SosUrgency = (typeof SOS_URGENCY)[keyof typeof SOS_URGENCY];

export const MESSAGE_TYPE = {
  TEXT: 'text',
  IMAGE: 'image',
  SYSTEM: 'system',
} as const;
export type MessageType = (typeof MESSAGE_TYPE)[keyof typeof MESSAGE_TYPE];

export const PENALTY_SEVERITY = {
  MINOR: 'minor',
  MODERATE: 'moderate',
  MAJOR: 'major',
} as const;
export type PenaltySeverity = (typeof PENALTY_SEVERITY)[keyof typeof PENALTY_SEVERITY];

export const PENALTY_CATEGORY = {
  GENERAL: 'general',
  TRIP_CANCELLATION: 'trip_cancellation',
  NO_SHOW: 'no_show',
  MISCONDUCT: 'misconduct',
  FRAUD: 'fraud',
} as const;
export type PenaltyCategory = (typeof PENALTY_CATEGORY)[keyof typeof PENALTY_CATEGORY];

export const CANCELLATION_ESCALATION = {
  WARNING_MIN: 3,
  WARNING_MAX: 4,
  SUSPENSION_7D_MIN: 5,
  SUSPENSION_7D_MAX: 6,
  SUSPENSION_30D_MIN: 7,
} as const;
export type CancellationEscalation = typeof CANCELLATION_ESCALATION;

export const NOTIFICATION_TYPE = {
  BOOKING_CONFIRMED: 'booking_confirmed',
  BOOKING_CANCELLED: 'booking_cancelled',
  TRIP_REMINDER: 'trip_reminder',
  TRIP_CANCELLED: 'trip_cancelled',
  TRIP_ABANDONED: 'trip_abandoned',
  TRIP_ABANDON_WARNING: 'trip_abandon_warning',
  DRIVER_OFFER: 'driver_offer',
  RIDE_REQUEST_REPLY: 'ride_request_reply',
  NEW_MESSAGE: 'new_message',
  RATING_RECEIVED: 'rating_received',
  DELAY_REPORT: 'delay_report',
  SOS_ALERT: 'sos_alert',
  ENFORCEMENT_ACTION: 'enforcement_action',
  SUBSCRIPTION_EXPIRING: 'subscription_expiring',
  SUBSCRIPTION_PAYMENT: 'subscription_payment',
  PAYMENT_CONFIRMED: 'payment_confirmed',
  SYSTEM_ANNOUNCEMENT: 'system_announcement',
  PICKUP_ADDED: 'pickup_added',
  PICKUP_CHANGED: 'pickup_changed',
  PICKUP_CANCELLED: 'pickup_cancelled',
  ROUTE_UPDATED: 'route_updated',
  DRIVER_NEARBY: 'driver_nearby',
  DRIVER_ARRIVED: 'driver_arrived',
  PICKUP_MISSED: 'pickup_missed',
  NEXT_PICKUP: 'next_pickup',
  PASSENGER_RIDE_START_PROMPT: 'passenger_ride_start_prompt',
  PASSENGER_RIDE_END_PROMPT: 'passenger_ride_end_prompt',
  DRIVER_CONFIRM_PASSENGERS: 'driver_confirm_passengers',
  DRIVER_NEARBY_CONFIRM_START: 'driver_nearby_confirm_start',
  NEAR_DROPOFF: 'near_dropoff',
  AVATAR_APPROVED: 'avatar_approved',
  AVATAR_REJECTED: 'avatar_rejected',
} as const;
export type NotificationType = (typeof NOTIFICATION_TYPE)[keyof typeof NOTIFICATION_TYPE];

// Grouped notification settings categories for the driver settings screen
// (spec 010). Each category lists its member NOTIFICATION_TYPE values.
export const NOTIFICATION_CATEGORIES = {
  bookings: {
    label: { ar: 'الحجوزات', en: 'Bookings' },
    types: [
      NOTIFICATION_TYPE.BOOKING_CONFIRMED,
      NOTIFICATION_TYPE.BOOKING_CANCELLED,
      NOTIFICATION_TYPE.NEW_MESSAGE,
    ],
  },
  trips: {
    label: { ar: 'الرحلات', en: 'Trips' },
    types: [
      NOTIFICATION_TYPE.TRIP_REMINDER,
      NOTIFICATION_TYPE.TRIP_CANCELLED,
      NOTIFICATION_TYPE.TRIP_ABANDONED,
      NOTIFICATION_TYPE.TRIP_ABANDON_WARNING,
      NOTIFICATION_TYPE.DELAY_REPORT,
      NOTIFICATION_TYPE.PICKUP_ADDED,
      NOTIFICATION_TYPE.PICKUP_CHANGED,
      NOTIFICATION_TYPE.PICKUP_CANCELLED,
      NOTIFICATION_TYPE.ROUTE_UPDATED,
      NOTIFICATION_TYPE.DRIVER_NEARBY,
      NOTIFICATION_TYPE.DRIVER_ARRIVED,
      NOTIFICATION_TYPE.PICKUP_MISSED,
      NOTIFICATION_TYPE.PASSENGER_RIDE_START_PROMPT,
      NOTIFICATION_TYPE.PASSENGER_RIDE_END_PROMPT,
      NOTIFICATION_TYPE.DRIVER_CONFIRM_PASSENGERS,
      NOTIFICATION_TYPE.DRIVER_NEARBY_CONFIRM_START,
      NOTIFICATION_TYPE.NEAR_DROPOFF,
      NOTIFICATION_TYPE.AVATAR_APPROVED,
      NOTIFICATION_TYPE.AVATAR_REJECTED,
    ],
  },
  subscriptions: {
    label: { ar: 'الباقات والاشتراك', en: 'Subscriptions' },
    types: [
      NOTIFICATION_TYPE.SUBSCRIPTION_PAYMENT,
      NOTIFICATION_TYPE.PAYMENT_CONFIRMED,
      NOTIFICATION_TYPE.SUBSCRIPTION_EXPIRING,
    ],
  },
} as const;

// Screen labels for grouped notification settings per type (spec 010).
export const NOTIFICATION_GROUP_LABELS = {
  ar: {
    booking_confirmed: 'حجوزات جديدة',
    booking_cancelled: 'إلغاء الحجز',
    new_message: 'رسائل الركاب',
    trip_reminder: 'تذكير الرحلات القادمة',
    trip_cancelled: 'تحديثات الرحلة',
    trip_abandoned: 'الرحلات المتوقفة',
    trip_abandon_warning: 'تنبيه استمرار الرحلة',
    delay_report: 'إشعارات عدم الحضور',
    subscription_payment: 'الباقات',
    payment_confirmed: 'اعتماد الدفع',
    subscription_expiring: 'انتهاء الباقة',
    pickup_added: 'نقطة صعود جديدة',
    pickup_changed: 'تغيير نقطة الصعود',
    pickup_cancelled: 'إلغاء نقطة الصعود',
    route_updated: 'تحديث المسار',
    driver_nearby: 'السائق قريب',
    driver_arrived: 'وصل السائق',
    pickup_missed: 'تفويت الصعود',
    passenger_ride_start_prompt: 'تأكيد بدء الرحلة',
    passenger_ride_end_prompt: 'تأكيد نهاية الرحلة',
    driver_confirm_passengers: 'تأكيد الركاب',
    driver_nearby_confirm_start: 'السائق قريب لتأكيد البدء',
    near_dropoff: 'قرب نقطة النزول',
    avatar_approved: 'اعتماد الصورة الشخصية',
    avatar_rejected: 'رفض الصورة الشخصية',
  },
  en: {
    booking_confirmed: 'New bookings',
    booking_cancelled: 'Booking cancelled',
    new_message: 'Passenger messages',
    trip_reminder: 'Upcoming trip reminders',
    trip_cancelled: 'Trip updates',
    trip_abandoned: 'Abandoned trips',
    trip_abandon_warning: 'Trip still active',
    delay_report: 'Absence alerts',
    subscription_payment: 'Plans',
    payment_confirmed: 'Payment confirmed',
    subscription_expiring: 'Plan expiring',
    pickup_added: 'New pickup',
    pickup_changed: 'Pickup changed',
    pickup_cancelled: 'Pickup cancelled',
    route_updated: 'Route updated',
    driver_nearby: 'Driver nearby',
    driver_arrived: 'Driver arrived',
    pickup_missed: 'Pickup missed',
    passenger_ride_start_prompt: 'Confirm ride start',
    passenger_ride_end_prompt: 'Confirm ride end',
    driver_confirm_passengers: 'Confirm passengers',
    driver_nearby_confirm_start: 'Driver close to confirm start',
    near_dropoff: 'Near drop-off',
    avatar_approved: 'Avatar approved',
    avatar_rejected: 'Avatar rejected',
  },
} as const;

export const NOTIFICATION_TYPE_LABELS = {
  ar: {
    booking_confirmed: 'تأكيد الحجز',
    booking_cancelled: 'إلغاء الحجز',
    trip_reminder: 'تذكير الرحلة',
    trip_cancelled: 'إلغاء الرحلة',
    trip_abandoned: 'إيقاف الرحلة',
    trip_abandon_warning: 'تنبيه استمرار الرحلة',
    driver_offer: 'عرض السائق',
    ride_request_reply: 'رد على طلب الرحلة',
    new_message: 'رسائل جديدة',
    rating_received: 'تقييم جديد',
    delay_report: 'بلاغ تأخير',
    sos_alert: 'تنبيه طوارئ',
    enforcement_action: 'إجراء إنضباطي',
    subscription_expiring: 'اشتراك ينتهي قريباً',
    subscription_payment: 'الباقات',
    payment_confirmed: 'اعتماد الدفع',
    system_announcement: 'إعلانات النظام',
    pickup_added: 'نقطة صعود جديدة',
    pickup_changed: 'تغيير نقطة الصعود',
    pickup_cancelled: 'إلغاء نقطة الصعود',
    route_updated: 'تحديث المسار',
    driver_nearby: 'السائق قريب',
    driver_arrived: 'وصل السائق',
    pickup_missed: 'تفويت الصعود',
    next_pickup: 'الصعود التالي',
    driver_nearby_confirm_start: 'السائق قريب لتأكيد البدء',
    near_dropoff: 'قرب نقطة النزول',
    avatar_approved: 'اعتماد الصورة الشخصية',
    avatar_rejected: 'رفض الصورة الشخصية',
  },
  en: {
    booking_confirmed: 'Booking confirmed',
    booking_cancelled: 'Booking cancelled',
    trip_reminder: 'Trip reminder',
    trip_cancelled: 'Trip cancelled',
    trip_abandoned: 'Trip abandoned',
    trip_abandon_warning: 'Trip still active',
    driver_offer: 'Driver offer',
    ride_request_reply: 'Ride request reply',
    new_message: 'New message',
    rating_received: 'Rating received',
    delay_report: 'Delay report',
    sos_alert: 'SOS alert',
    enforcement_action: 'Enforcement action',
    subscription_expiring: 'Subscription expiring',
    subscription_payment: 'Subscription payment',
    payment_confirmed: 'Payment confirmed',
    system_announcement: 'System announcement',
    pickup_added: 'New pickup',
    pickup_changed: 'Pickup changed',
    pickup_cancelled: 'Pickup cancelled',
    route_updated: 'Route updated',
    driver_nearby: 'Driver nearby',
    driver_arrived: 'Driver arrived',
    pickup_missed: 'Pickup missed',
    next_pickup: 'Next pickup',
    passenger_ride_start_prompt: 'Confirm ride start',
    passenger_ride_end_prompt: 'Confirm ride end',
    driver_confirm_passengers: 'Confirm passengers',
    driver_nearby_confirm_start: 'Driver close to confirm start',
    near_dropoff: 'Near drop-off',
    avatar_approved: 'Avatar approved',
    avatar_rejected: 'Avatar rejected',
  },
} as const;

// How long a ride-request offer stays decidable before it auto-expires.
export const REQUEST_OFFER_TTL_HOURS: number = 24;

// THE RESOURCES AND ACTIONS THAT THE ADMIN CAN GIVE THEM WITH EACH ROLE LIKE [{resource: 'trip', actions: ['create', 'read', 'update', 'delete']}];
// CAN BE GIVEN TO A ROLE OF RIDER, AS A PERMISSION LIST OF RIDER
export const ADMIN_RESOURCES: readonly string[] = ["trip", "reservation"] as const;

export const ADMIN_ACTIONS: readonly string[] = ['create', 'read', 'update', 'delete'] as const;

// ===== Dashboard staff (managers) + permission matrix =====
// Managers are staff users with the `support` or `moderator` role. The role
// only opens the door; every admin route also runs the permission guard, and
// each manager holds a per-resource action set (users.permissions JSONB).
// Role `admin` is the super admin and always bypasses permission checks.
export const STAFF_ROLES = {
  SUPPORT: ROLES.SUPPORT,
  MODERATOR: ROLES.MODERATOR,
} as const;

export const PERMISSION_RESOURCES = {
  DASHBOARD: 'dashboard',
  DRIVERS: 'drivers',
  PASSENGERS: 'passengers',
  TRIPS: 'trips',
  BOOKINGS: 'bookings',
  RIDE_REQUESTS: 'ride_requests',
  PAYMENTS: 'payments',
  VERIFICATION: 'verification',
  COMPLAINTS: 'complaints',
  TICKETS: 'tickets',
  CONVERSATIONS: 'conversations',
  DELETION_REQUESTS: 'deletion_requests',
  USERS: 'users',
  SOS: 'sos',
  MANAGERS: 'managers',
} as const;

// Arabic labels for the dashboard permission matrix (locale 'ar' default).
export const PERMISSION_RESOURCE_LABELS: Readonly<Record<string, { ar: string; en: string }>> = {
  dashboard: { ar: 'لوحة التحكم', en: 'Dashboard' },
  drivers: { ar: 'السائقون', en: 'Drivers' },
  passengers: { ar: 'الركاب', en: 'Passengers' },
  trips: { ar: 'الرحلات', en: 'Trips' },
  bookings: { ar: 'الحجوزات', en: 'Bookings' },
  ride_requests: { ar: 'طلبات الرحلات', en: 'Ride requests' },
  payments: { ar: 'الباقات والمدفوعات', en: 'Payments & plans' },
  verification: { ar: 'التحقق من الوثائق', en: 'Verification' },
  complaints: { ar: 'الشكاوى', en: 'Complaints' },
  tickets: { ar: 'تذاكر الدعم', en: 'Support tickets' },
  conversations: { ar: 'المحادثات', en: 'Conversations' },
  deletion_requests: { ar: 'طلبات حذف الحساب', en: 'Deletion requests' },
  users: { ar: 'إدارة المستخدمين', en: 'User management' },
  sos: { ar: 'حالات الطوارئ', en: 'SOS events' },
  managers: { ar: 'إدارة المديرين', en: 'Managers' },
};

export const PERMISSION_ACTIONS = {
  READ: 'read',
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
} as const;

export const PERMISSION_ACTION_LABELS: Readonly<Record<string, { ar: string; en: string }>> = {
  read: { ar: 'قراءة', en: 'Read' },
  create: { ar: 'إنشاء', en: 'Create' },
  update: { ar: 'تعديل', en: 'Update' },
  delete: { ar: 'حذف', en: 'Delete' },
};

// Driver avatar review states (users.avatar_status).
export const AVATAR_STATUS = {
  NONE: 'none',
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
} as const;

export const PAGINATION = {
  DEFAULT_PAGE: 1,
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
} as const;

export const TEST_PHONES: readonly string[] = ['+962700000000', '+962711111111'] as const;
export const TEST_OTP: string = '000000';

// Dedicated developer accounts. These are intentionally separate from the
// legacy TEST_PHONES so they can be safely seeded in production and deleted
// through the admin-only purge endpoint.
export const DEV_DRIVER_PHONE: string =
  process.env.DEV_DRIVER_PHONE?.trim() || '+962700000001';
export const DEV_PASSENGER_PHONE: string =
  process.env.DEV_PASSENGER_PHONE?.trim() || '+962700000002';
export const DEV_PHONES: readonly string[] = [
  DEV_DRIVER_PHONE,
  DEV_PASSENGER_PHONE,
] as const;
export const DEV_ACCOUNT_PASSWORD: string =
  process.env.DEV_ACCOUNT_PASSWORD || 'Test@1234';
export const FIXED_OTP_PHONES: readonly string[] = [
  ...new Set([...TEST_PHONES, ...DEV_PHONES]),
] as const;

// Maps, tracking & journey (spec 013). Platform defaults live in config/maps.ts;
// these are the allowed enum values — never hardcode the strings elsewhere.
export const ROUTE_STATUS = {
  PENDING: 'pending',
  READY: 'ready',
  FAILED: 'failed',
} as const;
export type RouteStatus = (typeof ROUTE_STATUS)[keyof typeof ROUTE_STATUS];

export const PICKUP_TYPE = {
  STOP: 'stop',
  CUSTOM: 'custom',
} as const;
export type PickupType = (typeof PICKUP_TYPE)[keyof typeof PICKUP_TYPE];

export const PICKUP_STATUS = {
  PENDING: 'pending',
  ARRIVED: 'arrived',
  PICKED_UP: 'picked_up',
  DROPPED_OFF: 'dropped_off',
  MISSED: 'missed',
} as const;
export type PickupStatus = (typeof PICKUP_STATUS)[keyof typeof PICKUP_STATUS];

export const MAPS = {
  REGION_CODE: 'jo',
  WAYPOINT_LIMIT: 25,
  NAV_LINK_WAYPOINT_LIMIT: 9,
} as const;

export const TRACKING = {
  INTERVAL_SECONDS: 5,
  BATCH_MAX_POINTS: 60,
  MAX_POINT_AGE_SECONDS: 300,
} as const;
