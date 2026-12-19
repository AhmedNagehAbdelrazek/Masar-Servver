# Flutter Update Guide — Trip Filters, Subscription Balances, Proximity Prompts & Chat List

> Delta guide for the 2026-12-19 server update. It lists **everything the Flutter
> app needs to change or add**, with request/response shapes and socket events.
> Base docs: `docs/Flutter_Socket_Simple_Guide.md` (sockets),
> `docs/Driver_Home_Screen_API.md` (driver home), `docs/Passenger_Flow.md` (passenger flows).
>
> Postman: all new requests are in the root collection `postman/masar_api_collection.json`
> — Driver > Trip Management, Passenger > Trip Discovery, Passenger > Booking,
> User (common) > Communication.

---

## 1) What changed at a glance

| # | Change | Surface | Action needed |
|---|---|---|---|
| 1 | `today=true` filter | Driver my-trips, passenger search, passenger bookings | Add "Today" tab/filter |
| 2 | `requested=true` filter | Driver my-trips, passenger bookings | Add "Requested" tab/filter |
| 3 | Remaining plan money (`balance`, `active_plans[]`) | Driver home + subscription page | Update subscription models/UI |
| 4 | `tracking:driver_near_pickup` socket event | Passenger, live trip screen | Listen + show "confirm ride started" prompt |
| 5 | `tracking:near_dropoff` socket event | Passenger, live trip screen | Listen + show "confirm ride ended" prompt |
| 6 | `GET /chat/conversations` chat list page | Driver + passenger | New conversations screen |
| 7 | `chat:new_message` + mirrored `chat:read_ack` socket events | Chat list | Live reorder + unread badges |

All existing events/fields keep working — every change is additive except the
two noted breaking details in §2.3 (search) and §6.4 (read-ack mirror).

---

## 2) Trip filters (today + requested)

### 2.1 Driver — `GET /trips/driver/my-trips`

```http
GET /api/trips/driver/my-trips?today=true
GET /api/trips/driver/my-trips?requested=true
GET /api/trips/driver/my-trips?today=true&status=published
```

| Param | Values | Meaning |
|---|---|---|
| `today` | `true` \| `false` (`1/0/yes/no/on/off` also accepted) | Only trips running on the **current Jordan calendar day** (Asia/Amman). Recurrence-aware: a one-off trip departing today, or a recurring series that repeats on today's weekday and is still active. |
| `requested` | `true` \| `false` | Only trips that materialized from **accepted ride requests** (rows where `is_requested_trip` is true). |
| `status` | `published \| full \| in_progress \| ongoing \| completed \| abandoned \| cancelled` | Unchanged; combines with the two above. |

- Rows keep the existing shape (`trip_id`, `origin_city`, ..., `is_requested_trip`, `ride_request_ids[]`).
- Sending an invalid boolean (`today=maybe`) → `422`.

### 2.2 Passenger — `GET /trips/search/available`

```http
GET /api/trips/search/available?today=true&origin_city=Amman&destination_city=Irbid
```

- `today=true` restricts the whole search to the current Jordan day (one-off
  trips departing today **that are still in the future**, plus recurring series
  running today).
- **Breaking detail:** `today` cannot be combined with `date` — the server
  rejects it with `422` and code `VALIDATION_ERROR` (`TODAY_FILTER_CANNOT_BE_COMBINED_WITH_DATE`).
  Disable/hide the date picker when the "Today" chip is active.
- `return_date` still works on its own (round-trip search with a today outbound leg).

### 2.3 Passenger — `GET /bookings`

```http
GET /api/bookings?today=true
GET /api/bookings?requested=true
GET /api/bookings?today=true&requested=true
```

| Param | Meaning |
|---|---|
| `today` | Only bookings whose trip runs today (same Jordan-day rule as the driver filter). |
| `requested` | Only bookings that were created from **this passenger's accepted ride-request offers** (direct accept or attach-offer flow). |

- `status`, `trip_id`, `page`, `limit` combine as before.
- **Filtering happens before pagination** — `pagination.total` reflects the filtered set.

### 2.4 Suggested tabs

- Driver "My Trips": `All` / `Today` (`today=true`) / `Requested` (`requested=true`) / status chips.
- Passenger "My Trips/Bookings": `All` / `Today` (`today=true`) / `Requested` (`requested=true`).
- Passenger search: add a "Today" chip that sends `today=true` and clears `date`.

---

## 3) Subscription remaining amounts (driver)

`GET /api/driver/home` → `subscription`, and `GET /api/driver/subscription` →
`subscription` now carry the money left **per subscribed plan**:

```json
{
  "subscription": {
    "tier": "pro",
    "price": 16,
    "currency": "JOD",
    "expires_at": "2026-08-30T23:59:59.000Z",
    "days_remaining": 19,
    "free_trips": { "max": 5, "used": 1, "remaining": 4 },
    "is_active": true,
    "balance": 12.4,
    "plan_name": "Pro",
    "active_plans": [
      {
        "subscription_id": "s_1",
        "plan_name": "Pro",
        "period_days": 30,
        "percentage_cut": 8,
        "balance": 12.4,
        "currency": "JOD",
        "expires_at": "2026-08-30T23:59:59.000Z",
        "days_remaining": 19,
        "free_trips": null,
        "is_current": true
      },
      {
        "subscription_id": "s_2",
        "plan_name": "Free",
        "period_days": 7,
        "percentage_cut": 15,
        "balance": 5,
        "currency": "JOD",
        "expires_at": "2026-08-20T23:59:59.000Z",
        "days_remaining": 9,
        "free_trips": null,
        "is_current": false
      }
    ]
  }
}
```

Model changes:

```dart
class SubscriptionSection {
  // existing fields...
  final double balance;          // remaining money on the CURRENT plan
  final String? planName;        // current plan name
  final List<ActivePlan> activePlans; // every active plan in queue order
}

class ActivePlan {
  final String subscriptionId;
  final String planName;
  final int periodDays;
  final double percentageCut;
  final double balance;      // remaining money on THIS plan
  final String currency;
  final DateTime? expiresAt;
  final int daysRemaining;
  final FreeTrips? freeTrips; // null when the plan has no free-trips offer
  final bool isCurrent;
}
```

- `active_plans` is ordered like the FIFO commission queue (free plan first, then
  shortest period, then oldest submission). `is_current: true` marks the plan the
  server deducts from first.
- No active plan → `subscription.tier == 'free'`, `balance == 0`, `active_plans == []`.
- `GET /subscriptions/current` and `GET /subscriptions` already returned per-plan
  `balance` — no change needed there.

---

## 4) Socket event — driver is close, passenger can confirm ride start

`tracking:driver_near_pickup` — **passenger, personal room (no join needed)**.

When: while the trip is `in_progress`, the driver shares a location within
~1 km (`PROXIMITY_NEAR_METERS`, default 1000 m) of **this passenger's pickup**
and the passenger has **not** confirmed boarding yet. Fires **once per booking**
(server-side Redis dedupe) and is accompanied by the
`driver_nearby_confirm_start` in-app/push notification.

```json
{
  "trip_id": "3f1a...",
  "booking_id": "a1b2...",
  "distance_m": 940,
  "eta_minutes": 2,
  "action": "confirm_ride_start",
  "screen": "booking_details",
  "timestamp": 1766123456789
}
```

```dart
socket.on('tracking:driver_near_pickup', (data) {
  // Show "Your driver is ~${(data['distance_m'] / 1000).toStringAsFixed(1)} km away.
  // Confirm the ride started?" on the booking/trip screen.
  // Confirm action -> POST /api/bookings/{booking_id}/ride/start
});
```

Notes:
- If the passenger already confirmed (tapped Start Ride, or the driver confirmed
  for them), the server never sends this event — no client-side dedupe needed.
- The existing `tracking:proximity` (`near`/`arrived`) events still fire; their
  payload now **also** includes `distance_m` and `eta_minutes` (additive).
- Register the listener on the live-trip screen (or globally in your socket
  service) using the same access-token socket from the simple guide.

---

## 5) Socket event — passenger approaching the drop point

`tracking:near_dropoff` — **passenger, personal room (no join needed)**.

When: the passenger is onboard (`picked_up`, ride not ended) and the driver is
within ~1 km (`PROXIMITY_DROPOFF_METERS`, default 1000 m) of the passenger's
drop point (the booking's custom drop-off, else the trip destination). Fires
**once per booking**, with the `near_dropoff` in-app/push notification.

```json
{
  "trip_id": "3f1a...",
  "booking_id": "a1b2...",
  "distance_m": 720,
  "eta_minutes": 1,
  "action": "confirm_ride_end",
  "screen": "booking_details",
  "timestamp": 1766123456789
}
```

```dart
socket.on('tracking:near_dropoff', (data) {
  // Show "You are about to arrive. Confirm the ride ended?"
  // Confirm action -> POST /api/bookings/{booking_id}/ride/end
});
```

Both events respect the passenger's notification-settings toggles (they are in
the **Trips** group of `GET /settings/notifications/grouped` — the new types are
`driver_nearby_confirm_start` and `near_dropoff`; grouped settings already
return their localized labels).

---

## 6) Chat list page (drivers + passengers)

### 6.1 REST — `GET /api/chat/conversations`

```http
GET /api/chat/conversations?page=1&limit=30
GET /api/chat/conversations?type=booking
GET /api/chat/conversations?type=support
```

Returns **every** conversation the user can open, **newest activity first**
(`last_message_at`, falling back to the row's `created_at`):

```json
{
  "data": [
    {
      "conversation_type": "booking",
      "is_support": false,
      "chat_id": "a1b2...",          // id to open: booking_id
      "booking_id": "a1b2...",
      "trip_id": "3f1a...",
      "chat_open": true,             // false => read-only (trip completed/cancelled)
      "booking_status": "confirmed",
      "reference_code": "MSR-FLTODAY1",
      "seats_booked": 1,
      "other_participant": {         // "who"
        "id": "8b1c...",
        "full_name": "Ahmad Al",
        "avatar_url": null,
        "role": "driver"
      },
      "trip": {                      // "what trip"
        "trip_id": "3f1a...",
        "origin_city": "Amman",
        "origin_area": null,
        "destination_city": "Irbid",
        "destination_area": null,
        "departure_time": "2026-12-19T14:00:00.000Z",
        "trip_status": "published"
      },
      "unread_count": 2,
      "last_message": {
        "id": "m_001",
        "sender_id": "8b1c...",
        "sender_name": "Ahmad Al",
        "is_mine": false,
        "message": "I am close to the pickup point",
        "message_type": "text",
        "created_at": "2026-12-19T12:00:00.000Z"
      },
      "last_message_at": "2026-12-19T12:00:00.000Z",
      "created_at": "2026-12-18T10:00:00.000Z"
    },
    {
      "conversation_type": "support",
      "is_support": true,
      "chat_id": "d4e5...",          // id to open: support_ticket_id
      "support_ticket_id": "d4e5...",
      "booking_id": null,
      "trip_id": null,
      "chat_open": true,
      "ticket_status": "open",
      "subject": "Need help with my account",
      "category": "general",
      "priority": "medium",
      "reference_code": "TKT-000001",
      "other_participant": null,
      "unread_count": 1,
      "last_message": { "...": "same shape" },
      "last_message_at": "2026-12-17T08:00:00.000Z",
      "created_at": "2026-12-16T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 30, "total": 2, "total_pages": 1 }
}
```

Behavior:

- **Booking chats** include every booking the user is part of — as passenger
  (other party = trip driver) and as driver (other party = passenger), past and
  present. `chat_open` mirrors the existing chat rules: `confirmed` booking +
  trip not `completed`/`cancelled`. Closed chats keep full history read-only
  (`GET /chat/bookings/{booking_id}/messages`).
- **Support chats**: drivers and passengers see their own tickets; staff roles
  (admin/support/moderator) see tickets assigned to them, with the ticket owner
  in `other_participant`. `chat_open` is false for `resolved`/`closed` tickets.
- Use `chat_id` + `conversation_type` to open the thread; `is_support` decides
  the header (subject/ticket vs. participant + trip).

### 6.2 Socket — keep the list live

Listen on the **personal room** (no `chat:join` needed) from the chat list screen:

**`chat:new_message`** — emitted to **both parties** on every sent message,
no matter which transport (socket chat or the support-ticket REST reply):

```json
{
  "conversation_type": "booking",      // booking | support
  "booking_id": "a1b2...",             // booking chats only
  "support_ticket_id": "d4e5...",      // support chats only
  "trip_id": "3f1a...",                // booking chats only
  "message": { "id": "m_001", "sender_id": "...", "message": "...", "created_at": "..." },
  "last_message_at": "2026-12-19T12:00:00.000Z",
  "created_at": "2026-12-19T12:00:00.000Z",
  "timestamp": 1766123456789
}
```

```dart
socket.on('chat:new_message', (data) {
  // 1) Find the conversation by (conversation_type + booking_id | support_ticket_id)
  //    — if it is not loaded yet, ignore (it appears on next refresh).
  // 2) Update last_message / last_message_at = data['last_message_at'].
  // 3) If data['message']['sender_id'] != me -> unread_count += 1.
  // 4) Re-sort the list by last_message_at desc (newer on top) and re-render.
});
```

**`chat:read_ack`** — unchanged in the chat room, **now also mirrored to the
reader's own personal room** with `conversation_type`, so the list on other
screens/devices can zero the badge:

```json
{
  "message_id": null,
  "booking_id": "a1b2...",
  "support_ticket_id": null,
  "read_by": "f0e1...",
  "read_at": "2026-12-19T10:00:00.000Z",
  "conversation_type": "booking"
}
```

```dart
socket.on('chat:read_ack', (data) {
  if (data['read_by'] != myUserId) return;   // only the reader's own badge resets
  // Set unread_count = 0 for that conversation (booking_id / support_ticket_id).
});
```

### 6.3 Sending a message (unchanged)

Opening and sending still use the existing flow: `chat:join` → `chat:send`
(with `booking_id` or `support_ticket_id`) → `chat:receive`. The only new
requirement is refreshing the list order/badges from `chat:new_message`.

### 6.4 Notifications (deep-linking)

The `new_message` notification already fires for every chat message
(in-app + push, respects the user's settings) and its `data` identifies the
conversation for deep-linking:

```json
{
  "conversation_type": "booking",
  "booking_id": "a1b2...",
  "trip_id": "3f1a...",
  "message_id": "m_001",
  "sender_id": "...",
  "sender_name": "Ahmad Al",
  "created_at": "2026-12-19T12:00:00.000Z"
}
```

Support messages carry `conversation_type: "support"` + `support_ticket_id`.
Handle both in your push/in-app tap handler to land on the right thread.

### 6.5 Follow-up (2026-12-19 round 2)

- **Driver avatar now requires admin approval**: after `PUT /driver/personal-data { avatar_url }`
  the app should read `personal_data.avatar_status` / `pending_avatar_url`
  (`pending` = awaiting approval, `approved` = applied, `rejected` = denied with
  `avatar_rejection_reason`) and keep showing the CURRENT `avatar_url` until an
  approval lands. The update response also carries
  `avatar_submitted_for_review: true`.
- **Password rule checklist** (dashboard parity): the same
  `^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$` rule
  applies to every password change — show the live per-rule checklist under the
  password field everywhere the driver app changes passwords too.

---

## 7) QA checklist

- [ ] Driver trips: `today=true` shows only today's trips (incl. recurring series running today); `requested=true` shows only trips from accepted requests; both combine with `status`.
- [ ] Passenger search: `today=true` returns only today's trips; `today=true&date=...` returns 422 and the UI prevents it.
- [ ] Passenger bookings: `today=true`, `requested=true`, and both combined filter before pagination (`pagination.total` matches).
- [ ] Driver home + subscription page render `balance`, `plan_name`, `active_plans[]` (multiple stacked plans, `is_current` highlighted).
- [ ] Live trip: driver within 1 km → passenger receives `tracking:driver_near_pickup` once → confirm dialog → `POST /bookings/{id}/ride/start`.
- [ ] Onboard passenger: driver within 1 km of the drop point → passenger receives `tracking:near_dropoff` once → confirm dialog → `POST /bookings/{id}/ride/end`.
- [ ] Chat list: shows booking + support chats, newest first; support rows show subject/ticket, booking rows show participant + trip; `chat_open` false rows open read-only.
- [ ] Chat list live: new message (from the other device) moves the row to top and bumps the badge; marking read zeroes the badge on all screens.
- [ ] Push tap on a `new_message` notification deep-links into the correct thread.
