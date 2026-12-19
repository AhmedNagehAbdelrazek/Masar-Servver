# Realtime Events (Socket.IO)

Spec 009 documents the realtime tracking contract for trip progress and user
notifications. The transport is Socket.IO over the same origin as the API.

## Connection

```
wss://<host>/socket.io?token=<JWT>
```

- `token` is the same JWT issued by `POST /api/auth/login`.
- Connections without a valid token are rejected during the handshake.
- On connect the socket auto-joins the personal room `user:{userId}`.

## Rooms

| Room | Purpose |
| --- | --- |
| `user:{userId}` | Personal delivery room; joined automatically on connect. |
| `trip:{tripId}` | Trip broadcast room for live tracking updates. |

## Server -> Client events

### `notification`
Payload emitted via `notificationService.sendToUser(...)` (which fans out to
`emitToUser(userId, event, data)`). Delivered to room `user:{userId}`.

```json
{
  "id": "<notification uuid>",
  "type": "OFFER_RECEIVED",
  "title": "New offer on your request",
  "body": "Driver Layla offered 15.50 JOD for your ride request.",
  "data": {},
  "created_at": "2026-08-22T10:00:00.000Z"
}
```

### `tracking:update`
Broadcast to room `trip:{tripId}` while a driver is en route.

```json
{
  "trip_id": "<trip uuid>",
  "lat": 31.95,
  "lng": 35.91,
  "heading": 45,
  "updated_at": "2026-08-22T10:00:00.000Z"
}
```

### `tracking:ride_status`
Broadcast to room `trip:{tripId}` when a booking's ride state changes: a
passenger confirms boarding/leaving, **or the trip's driver confirms it on
their behalf**, or the driver sends the post-trip attendance confirmation.

```json
{
  "trip_id": "<trip uuid>",
  "booking_id": "<booking uuid>",
  "state": "started",            // started | ended | driver_confirmed
  "booking_status": "confirmed",
  "confirmed_by": "passenger",   // passenger | driver
  "ride_status": "in_progress",  // not_started | in_progress | awaiting_end | completed | no_show | cancelled
  "passenger_started_at": "2026-11-10T12:00:00.000Z",
  "passenger_ended_at": null,
  "driver_confirmed_at": null,
  "driver_confirmed_on_trip": null,
  "passenger_can_rate": true,
  "driver_can_rate": true
}
```

- `state: "started"` — boarding confirmed (passenger app **Start Ride**, or the
  driver's **Confirm Passenger Boarded**).
- `state: "ended"` — the passenger finished the ride (passenger app **End
  Ride**, or the driver's **Confirm Passenger Finished Ride**). The booking is
  `completed` and paid.
- `state: "driver_confirmed"` — driver post-trip attendance confirmation
  (`was_on_trip` true/false); `true` also sets `passenger_ended_at`.

### `tracking:proximity` (one-time per booking)
Emitted to room `user:{passengerId}` while the driver moves toward a pending
pickup. `state: "near"` fires once inside 1 km of the pickup, `state:
"arrived"` once inside 150 m. The payload also carries `distance_m` and
`eta_minutes` when an ETA is computable. Each state sends the matching
`driver_nearby` / `driver_arrived` notification once.

```json
{
  "trip_id": "<trip uuid>",
  "booking_id": "<booking uuid>",
  "state": "near",          // near | arrived
  "distance_m": 940,
  "eta_minutes": 2
}
```

### `tracking:driver_near_pickup` (one-time per booking)
Emitted to room `user:{passengerId}` when the driver is within ~1 km of the
passenger's pickup and the passenger has **not** confirmed boarding yet. It
prompts the passenger to confirm that the ride started (same action as the
`passenger_ride_start_prompt` notification, which is sent together with it).

```json
{
  "trip_id": "<trip uuid>",
  "booking_id": "<booking uuid>",
  "distance_m": 940,
  "eta_minutes": 2,
  "action": "confirm_ride_start",
  "screen": "booking_details",
  "timestamp": 1766123456789
}
```

### `tracking:near_dropoff` (one-time per booking)
Emitted to room `user:{passengerId}` while the passenger is onboard
(`picked_up`, ride not ended) and the driver is within ~1 km of the
passenger's drop point (the booking drop-off, else the trip destination). It
prompts the passenger to confirm the ride end.

```json
{
  "trip_id": "<trip uuid>",
  "booking_id": "<booking uuid>",
  "distance_m": 720,
  "eta_minutes": 1,
  "action": "confirm_ride_end",
  "screen": "booking_details",
  "timestamp": 1766123456789
}
```

### `chat:new_message` (chat list pages)
Emitted to room `user:{userId}` of **both** conversation parties whenever a
message is sent (booking chat or support chat, socket or REST transport).
Clients use it to move the conversation to the top of the chat list and
re-badge unread counts without joining the chat room.

```json
{
  "conversation_type": "booking",   // booking | support
  "booking_id": "<booking uuid>",   // booking chats
  "support_ticket_id": "<ticket uuid>", // support chats
  "trip_id": "<trip uuid>",
  "message": { "id": "...", "sender_id": "...", "message": "...", "created_at": "..." },
  "last_message_at": "2026-12-19T10:00:00.000Z",
  "created_at": "2026-12-19T10:00:00.000Z",
  "timestamp": 1766123456789
}
```

### `chat:read_ack`
Broadcast to the chat room on reads (existing behaviour) **and** mirrored to
the reader's own `user:{userId}` room with `conversation_type`, so the chat
list on other devices/screens can zero that conversation's unread badge.

```json
{
  "message_id": null,
  "booking_id": "<booking uuid>",
  "support_ticket_id": null,
  "read_by": "<user uuid>",
  "read_at": "2026-12-19T10:00:00.000Z",
  "conversation_type": "booking"
}
```

## Client -> Server events

### `trip:join`
Join a trip broadcast room. Passengers join trips they hold bookings on;
drivers join their own trips.

```json
{ "trip_id": "<trip uuid>" }
```

### `trip:leave`
Leave a previously joined trip room.

```json
{ "trip_id": "<trip uuid>" }
```

### `tracking:location` (drivers only)
Drivers emit this event while a trip is `in_progress`; the server validates
ownership, then rebroadcasts a `tracking:update` to `trip:{tripId}` and
throttles persistence of the latest coordinate.

```json
{ "trip_id": "<trip uuid>", "lat": 31.95, "lng": 35.91, "heading": 45 }
```

## Delivery guarantees

- In-app notifications are always persisted first (`notifications` table), then
  emitted; if the socket is disconnected clients recover history through
  `GET /api/notifications`.
- Tracking updates are transient and not persisted as notifications.
