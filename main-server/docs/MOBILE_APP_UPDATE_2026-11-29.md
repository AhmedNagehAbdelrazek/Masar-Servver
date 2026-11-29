# Masar Mobile App Update — 2026-11-29

> For the Flutter team. Everything below is **server-side work that is already
> deployed to the Express API (`/api/v1`)** — no other server changes are
> needed for these features. The update is **backward compatible**: existing
> screens keep working; the new work below is what needs implementing in the
> app.
>
> Related reading: `ENDPOINTS_AND_FLOWS.md` (canonical endpoint reference),
> `Flutter_Socket_IO_Integration_Guide.md` (socket transport),
> `Driver_Subscription_Plans_Specification.md`.

Base URL: `{{base_url}}/api/v1` — auth: `Authorization: Bearer <access_token>`.
Success responses return the payload object **directly** (no envelope).
Errors use `{status, message, code}` with 4xx status codes.

---

## TL;DR — what to build

| # | Area | Work |
|---|------|------|
| 1 | Packages (الباقات) | Render the new plan `image_url` on plan cards |
| 2 | Passenger alerts (تنبيهات) | **New screen(s)**: penalties list + account standing — endpoints mirror the driver ones you already have |
| 3 | Support tickets | Live updates: REST replies now broadcast into the ticket room; listen for `support:updated`; handle 2 new notification types |
| 4 | Complaints (الشكاوى) | Status changes now notify both parties; optional `complaint:updated` socket event |
| 5 | Notifications | Handle the 2 new types: `TICKET_STATUS_UPDATED`, `COMPLAINT_STATUS_UPDATED` |

Nothing changes in auth, OTP, upload, subscription submission, booking chat,
SOS, or tracking.

---

## 1. Package images (الباقات)

`GET /plans` (driver) now returns an image for every plan.

**New fields on each plan object:**

```json
{
  "id": "…",
  "name": "Gold",
  "period_days": 30,
  "percentage_cut": 10,
  "cost": 25,
  "status": "popular",
  "features": ["…"],
  "is_free": false,
  "free_offer": null,
  "is_active": true,
  "image_id": 42,
  "image_url": "https://res.cloudinary.com/…/plan.jpg"
}
```

- `image_url` is an **absolute URL** (already prefixed) or `null` when the plan
  has no image. `image_id` is the uploaded-image row id (informational).
- Images can be replaced or removed by admins at any time — **do not cache
  plan images for long** (the catalog response itself is server-cached ~60s).

**To implement:** display the image on the plan card (circle/cover avatar,
placeholder when `image_url` is null). No request changes.

**Watch out:** free plans are still excluded from `GET /plans` (they are
auto-assigned at signup) and remain unsubscribable via `POST /subscriptions`
(`FREE_PLAN_NOT_SUBSCRIBABLE`) — unchanged.

---

## 2. Passenger alerts screen (تنبيهات) — NEW

The driver side already has the "alerts" flow (`GET /driver/penalties`,
`GET /driver/account-status`). The passenger side now has exact mirrors —
build the same two screens for passengers.

### 2.1 `GET /api/v1/profile/passenger/penalties` — passenger

Penalties issued against the signed-in passenger.

**Request:** query `{active: "true"|"false" (optional), page (≥1, default 1), limit (1–100, default 20)}`.
`active=true` filters to penalties inside their `starts_at`…`ends_at` window.

**Response:**

```json
{
  "data": [
    {
      "id": "…",
      "type": "warning",            // warning | suspension | ban
      "reason": "Rude behavior",
      "starts_at": "2026-11-28T10:00:00.000Z",
      "ends_at": null,               // null = open-ended
      "is_appealed": false,
      "enforcement_state": "warned"  // users.status snapshot
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 2, "total_pages": 1 }
}
```

**Errors:** `403` for non-passenger tokens (drivers keep `/driver/penalties`).

### 2.2 `GET /api/v1/profile/passenger/account-status` — passenger

Account standing overview (shape mirrors the driver endpoint).

**Response:**

```json
{
  "status": "suspended",             // active | warned | suspended | banned
  "verification_status": "approved",
  "is_verified": true,
  "is_suspended": true,
  "is_banned": false,
  "suspension_details": {            // null when no active suspension
    "reason": "Fraud report",
    "starts_at": "…",
    "ends_at": "…"
  },
  "active_penalties": [
    { "id": "…", "type": "suspension", "reason": "…", "created_at": "…", "expires_at": "…" }
  ],
  "is_deletion_requested": false,
  "can_delete": true,
  "can_logout": true
}
```

**Errors:** `403` for non-passenger tokens.

### Suggested UI

- **Alerts list screen**: cards per penalty — type badge (تحذير / تعليق / حظر),
  reason, date range, `is_appealed` flag. "الكل / النشطة" toggle using
  `active=true`.
- **Account status screen**: status banner (active/warned/suspended/banned),
  suspension reason + window, active penalties list, delete-account entry
  gated by `can_delete` / `is_deletion_requested`.
- Push/in-app notifications for penalties already fire automatically
  (see §5) — deep-link the alerts screen from them.

---

## 3. Support tickets — live updates

Three server-side changes make tickets feel live. The REST/socket contract
for sending is unchanged.

### 3.1 Staff REST replies now broadcast into the live room

When staff reply via REST (`POST /support-tickets/:id/messages`), the server
now broadcasts the same `chat:receive` event that socket-sent messages emit.
A passenger/driver with an open ticket chat (joined `support:{id}` via
`chat:join`) receives it in real time:

```json
{
  "id": 123,
  "ticket_id": "…",               // SupportTicketMessage row id
  "sender_id": "…",
  "sender_name": "Masar Support",
  "sender_role": "support",
  "message": "text",
  "message_type": "text",
  "booking_id": null,
  "support_ticket_id": "…",
  "created_at": "…",
  "timestamp": 1735500000000
}
```

Your existing `chat:receive` handler can consume this as-is (dedupe by `id`
as documented — own messages echo back).

### 3.2 New event: `support:updated` (server → client)

Emitted whenever a ticket is triaged or its status changes
(assigned_to / priority / category / resolution_notes / status), to:

- `user:{owner_id}` (the ticket owner — **this is the passenger/driver**),
- `support:{ticket_id}` room,
- `role:admin` (dashboard only).

**Payload:**

```json
{
  "ticket_id": "…",
  "reference_code": "TKTAB12CD",
  "status": "resolved",            // open | in_progress | resolved | closed
  "priority": "high",
  "assigned_to": "…",
  "resolution_notes": "Refunded",
  "updated_at": "…"
}
```

**To implement:** every authenticated socket is auto-joined to
`user:{your_id}` on connect (no extra join needed). Listen for
`support:updated` and:

- if the ticket detail/list screen is open → refetch or patch in place,
- otherwise → refresh the "my tickets" badge/count on next focus.

### 3.3 Status notifications to the owner

Every REST status change now also notifies the ticket owner:

- `resolved` → existing `TICKET_RESOLVED` (in-app + push),
- any other status → **new** `TICKET_STATUS_UPDATED` (in-app + push),
  `{ data: { support_ticket_id, status } }`.

---

## 4. Complaints (الشكاوى) — status updates for both parties

When an admin resolves / dismisses / reopens / closes a complaint, the server
now:

1. **Notifies both the reporter and the accused** in-app + push with the new
   `COMPLAINT_STATUS_UPDATED` type — `{ data: { complaint_id, status } }`.
2. Emits a new socket event **`complaint:updated`** to `user:{reporter}` and
   `user:{accused}`:

```json
{ "complaint_id": "…", "category": "no_show", "status": "resolved", "booking_id": "…", "updated_at": "…" }
```

**To implement (optional but nice):** listen for `complaint:updated` and
refresh any open complaint screen; at minimum handle the notification type
(§5) with a deep link to the complaint detail (passengers currently see
complaint counts in `GET /profile/passenger/account-summary`).

---

## 5. Notification types — what to handle

New template keys your notification list / push handler must render
(title/body are already localized server-side per user locale):

| type | meaning | data payload | suggested deep link |
|------|---------|--------------|---------------------|
| `TICKET_STATUS_UPDATED` *(new)* | Your support ticket status changed | `{support_ticket_id, status}` | Ticket detail |
| `COMPLAINT_STATUS_UPDATED` *(new)* | A complaint you're part of was decided | `{complaint_id, status}` | Complaint detail |
| `TICKET_RESOLVED` | Support ticket resolved | `TICKET_RESOLVED` in-app row includes `support_ticket_id` in data when sent from the new path | Ticket detail |
| `NEW_MESSAGE` | Chat message (incl. ticket chat from REST replies) | `{conversation_type: "support"\|"booking", support_ticket_id?/booking_id?, message_id, sender_id, sender_name, created_at}` | Chat screen |
| `ACCOUNT_WARNING` / `ACCOUNT_SUSPENDED` / `ACCOUNT_BANNED` | Enforcement (existing) | `{status?, reason?, deleted?}` | Alerts screen (§2) |
| `ACCOUNT_REACTIVATED` | Account restored/reactivated by admins (existing) | `{restored_by?}` | Home |
| `ADMIN_NOTICE` | Generic admin message (incl. welcome for admin-created accounts) | varies | Inbox |

Rendering fallback: unknown types should still render title/body and open the
inbox — don't crash on unrecognized keys.

---

## 6. Account lifecycle — behavior notes (no endpoint changes)

- **Admin password reset** (dashboard) revokes the target user's refresh
  tokens **and live sessions**. The app must handle a sudden `401` mid-session
  gracefully: clear stored tokens, return to login (standard flow — your
  refresh interceptor will fail once; don't loop retries).
- **Verified accounts can now be deleted by admins** (soft delete). The
  affected user gets `ACCOUNT_BANNED`-style notification and enforcement
  behaves exactly as before (suspended = read-only, banned = no access +
  `enforcement:revoke` / `force_disconnect`).
- **Restore**: a soft-deleted account can be brought back by admins; the user
  receives `ACCOUNT_REACTIVATED` and logs in normally again.
- **Admin-created accounts** receive a welcome `ADMIN_NOTICE` — nothing to
  integrate, just don't filter it out.

---

## 7. Unchanged (explicitly)

- Auth / OTP / refresh / change-password flows.
- `POST /upload` (multipart field **`file`**) — used for subscription
  screenshots and passenger avatars.
- Subscription submission (`POST /subscriptions` with `plan_id`,
  `payment_method_id`, `screenshot_id`, `resubmit`) and its gating.
- Booking chat, SOS, tracking socket flows.
- `GET /support-tickets` for end users (always your own tickets; the new
  `user_id` filter is staff-only and ignored for you).

---

## 8. QA checklist

- [ ] Plan cards show images; null-image plans render a placeholder.
- [ ] Passenger can open "التنبيهات" → penalties list loads (empty state too),
      `active` toggle works, pagination works.
- [ ] Passenger account-status screen matches driver equivalent (suspension
      banner, active penalties, delete gating).
- [ ] With a ticket chat open, a **REST** staff reply arrives via
      `chat:receive` without re-join.
- [ ] `support:updated` refreshes the ticket detail when staff change
      status/priority/assignment.
- [ ] `TICKET_STATUS_UPDATED` and `COMPLAINT_STATUS_UPDATED` notifications
      render and deep-link.
- [ ] Force-kill session via admin password reset → app returns to login
      without a crash or retry loop.
- [ ] Unknown notification types don't crash the inbox.

---

## Changelog (server, this release)

- `subscription_plans.image_id` + `image_url` on all plan DTOs (migration 039).
- `GET /profile/passenger/penalties`, `GET /profile/passenger/account-status`.
- `support:updated` / `complaint:updated` user-room events; `chat:receive`
  broadcast for REST ticket replies; owner notifications on ticket status and
  complaint decisions.
- New notification templates: `TICKET_STATUS_UPDATED`, `COMPLAINT_STATUS_UPDATED`.
- Admin surface (not consumed by the app): create user, reset password,
  restore account, per-user support tickets, per-driver complaints/subscriptions.
