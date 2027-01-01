# Mobile: Live Tracking Reconnect + Push (Locked Phone) — Fix & Required Changes

**Date:** 2026-12-31 (server change)  
**Scope:** live trip tracking (socket) + push notifications for live-trip events  
**Server status:** fix deployed in code (tracking socket + push channel). Mobile changes below are required to fully resolve the reported symptoms.

---

## 1) Symptoms reported

1. When the app is closed/backgrounded and the user comes back, **the socket "doesn't work"** (live map/position stops updating). The mobile team reports they "try to connect", but the user still sees it broken.
2. When the **phone is locked**, the app **does not receive foreground/live notifications** (which trip event was not specified).

Both are most visible during a live trip (map position + trip prompts like “driver near pickup / near dropoff / trip started”).

---

## 2) Root cause (server-side)

### 2.1 Live map stops after resume (socket)
- Socket.IO room membership is **per socket connection**. The server puts the client in `trip:{tripId}` only when the client emits `tracking:join`.
- When the app is backgrounded/killed and resumed, the app creates a **new socket connection**. The new connection is **not** in `trip:{tripId}` anymore, so it receives **no** `tracking:update` / `tracking:proximity` / `tracking:driver_near_pickup` / `tracking:near_dropoff` / `tracking:ended` events.
- Before this fix the server did **not** auto-rejoin the client to the active trip room on reconnect, and `tracking:join` did **not** return the current driver position. So even if the client re-joined, the map stayed empty until the next driver location point arrived (and if the client never re-joined, it stayed broken forever).

### 2.2 Push not received while phone is locked (iOS)
- The server sent FCM with `android.priority = "high"` and `apns.headers["apns-priority"] = "10"`, but **did not** set `aps.content-available = 1` in the APNs payload. On iOS, `content-available` is required for reliable delivery/wake in background/locked scenarios (and for the app to process the push when not foregrounded).
- Android high-priority was already set (kept as-is).

> Note: server push is best-effort and depends on a valid, current FCM token registered for the user. If the token is stale/rotated and not re-registered after resume, pushes will not reach the device.

---

## 3) What the server changed (behavior contract)

### 3.1 Auto-rejoin on (re)connect (NEW)
On every **authenticated** socket connection (including a fresh reconnect after the app was closed), the server now best-effort:
- **driver:** finds the driver’s active `IN_PROGRESS` trip and joins the socket to `trip:{tripId}`.
- **passenger:** finds a `confirmed` booking on an `IN_PROGRESS` trip and joins `trip:{tripId}`.
- emits to that socket: `tracking:reconnected` with `{ trip_id, auto: true }`.

This means a plain reconnect recovers room membership even if the client forgets to re-join. (It is best-effort and never breaks the connection.)

### 3.2 `tracking:join` now returns the latest location (CHANGED)
Event: client emits `tracking:join` with `{ trip_id }`.

Ack (success) is now:
```json
{ "ok": true, "data": { "room": "trip:<tripId>", "latest": <latestPointOrNull> } }
```
- `latest` is the last stored driver location for the trip (same shape as the tracking point: `trip_id, driver_lat, driver_lng, speed, heading, status, eta_minutes, timestamp`) or `null` if none yet.
- **Use `latest` to render the map marker immediately** after (re)joining — do not wait for the next `tracking:update`.

Errors/guards unchanged: only trip members; only `IN_PROGRESS` trips (`TRACKING_IS_ONLY_AVAILABLE_FOR_ACTIVE_TRIPS`).

### 3.3 New `tracking:rebind` event (NEW, recommended for resume)
Purpose: an explicit, idempotent “I’m back, put me back on the live trip” call the app makes on resume.

Client emits: `tracking:rebind` with `{ trip_id }` (you may omit `trip_id` to reuse the server-remembered trip for this socket session).

Ack (success):
```json
{ "ok": true, "data": { "room": "trip:<tripId>", "reconnected": true, "latest": <latestPointOrNull> } }
```
Server also emits: `tracking:reconnected` with `{ trip_id, latest }`.

Errors: `TRIP_ID_IS_REQUIRED` (if no trip_id and none remembered), `YOU_ARE_NOT_A_MEMBER_OF_THIS_TRIP`, `TRACKING_IS_ONLY_AVAILABLE_FOR_ACTIVE_TRIPS`.

### 3.4 Push payload (CHANGED, iOS)
APNs payload now includes:
```json
{ "aps": { "content-available": 1, "sound": "default" } }
```
and keeps `apns-priority: 10`. Android keeps `priority: "high"`. No change to message `title/body/data` or to the in-app notification record.

### 3.5 Events relevant to a live trip (reference)
- `tracking:update` (room `trip:{id}` and also per-passenger `user:{id}`) — live driver position/ETA.
- `tracking:reconnected` (to the user socket) — server confirms tracking room was (re)bound; contains `trip_id` (+ `latest`/`auto` depending on path).
- `tracking:proximity` / `tracking:driver_near_pickup` / `tracking:near_dropoff` — proximity prompts (also mirrored as push + in-app notifications).
- `tracking:ended` — trip completed/abandoned.
- `tracking:next_pickup` (to driver) — next pickup guidance.

(Booking/trip status events continue to emit as before; this fix is specifically about the tracking room + push delivery.)

---

## 4) What the mobile app MUST change

### 4.1 Socket: reconnect & rebind on app resume (the main fix)
Treat **app resume/foreground** and **socket reconnect** as the same recovery case.

1. **On app launch AND on every resume to foreground (and on socket `connect`/`reconnect`):**
   - ensure the socket is connected with a valid auth token (re-auth if the token was refreshed).
   - if there is an active/ongoing trip (`IN_PROGRESS`) for the current user, emit **`tracking:rebind`** with `{ trip_id: <activeTripId> }`.
   - on ack success: (a) confirm joined, (b) if `data.latest` is non-null, **immediately render the driver marker/ETA from `latest`**; (c) subscribe/render live updates from then on.
   - also handle the server-pushed `tracking:reconnected` event by refreshing the map position from its `latest` (or by calling the latest-location endpoint) and ensuring the UI is in “live” state.

2. **Prefer `tracking:rebind` over a bare `tracking:join` on resume.** (`tracking:join` still works and now also returns `latest`; either is acceptable, but `rebind` is explicit and safe to call on every resume.)

3. **Do NOT wait for the next `tracking:update` to show the map.** Always seed the map from `latest` (ack) or from `GET` latest location on resume.

4. **On `tracking:ended` or when trip is no longer `IN_PROGRESS`**, stop tracking UI and do not rebind.

5. **Re-create the socket on auth/token change.** The socket auth uses the token at connect time; after a token refresh/re-login, reconnect the socket with the new token before rebinding.

6. **Idempotent.** It’s safe to call `tracking:rebind` multiple times; the server just (re)joins the room.

**Pseudo-flow (resume):**
```js
function onAppResume(activeTripId) {
  socket.connectIfNeeded(authToken);        // ensure connected
  if (!activeTripId) return;
  socket.emit('tracking:rebind', { trip_id: activeTripId }, (ack) => {
    if (ack?.ok) {
      renderLatest(ack.data.latest);         // <-- render immediately
      setLive(true);
    } else {
      // if TRACKING_IS_ONLY_AVAILABLE_FOR_ACTIVE_TRIPS -> trip ended; stop tracking
      // if auth error -> refresh token, reconnect socket, retry once
    }
  });
}

socket.on('connect', () => onAppResume(currentActiveTripId));
socket.on('tracking:reconnected', ({ latest }) => renderLatest(latest));
socket.on('tracking:update', (point) => renderLatest(point));
socket.on('tracking:ended', () => setLive(false));
```

### 4.2 Push: token registration & refresh (required for locked-phone delivery)
- **Register the FCM token with the server** (authenticated): `POST /api/notifications/device` body `{ "fcm_token": "<token>" }`.
- **When to register:**
  - on login / session restore,
  - on every app resume/foreground (tokens rotate),
  - whenever the FCM SDK reports a token refresh/onNewToken callback.
- **On logout:** `DELETE /api/notifications/device` body `{ "fcm_token": "<token>" }` (best-effort) so the old device doesn’t receive pushes.
- Handle the case where push permission is denied (prompt the user); without a valid registered token the server cannot push.

### 4.3 iOS (locked/background) client settings
Server now sends the correct APNs flags, but the iOS app must also:
- request notification permission (alert/sound/badge) and be registered for remote notifications.
- enable **Background Modes -> Remote notifications** (so `content-available` pushes are delivered while locked/backgrounded).
- implement the APNs/FCM background handler to update in-app state (e.g., refresh tracking/latest) when a data push arrives while not foregrounded.
- confirm foreground notification presentation is configured (so banners show when unlocked/foreground, per product expectation).

### 4.4 Android
- Keep the notification channel at high/importance suitable for trip alerts; ensure POST_NOTIFICATIONS (Android 13+) is granted.
- Battery optimization / OEM background restrictions can still suppress delivery on some devices — request exemption if needed for live-trip alerts.

---

## 5) How to verify (acceptance)

1. **Resume fixes map (the reported bug):**
   - Start an in-progress trip, open passenger live map (receiving `tracking:update`).
   - Background/kill the app for >10s, reopen.
   - Expected: socket reconnects, client emits `tracking:rebind` (or server auto-rejoins) and receives ack with `latest`; **map marker shows immediately** and keeps updating with subsequent `tracking:update`. No manual force-refresh needed.
2. **Driver resumes:** same as above from driver side; location publishing continues and passengers keep receiving updates.
3. **Trip ended:** after completion, rebind returns `TRACKING_IS_ONLY_AVAILABLE_FOR_ACTIVE_TRIPS` and no room is joined.
4. **Locked phone push (iOS):** lock device during an in-progress trip, trigger a proximity/trip push (e.g., driver approaches pickup). Expected: push is received on the lock screen; tapping opens the relevant screen. (Requires valid registered token + iOS background-remote-notifications enabled.)
5. **Token rotation:** force token refresh, confirm `POST /api/notifications/device` is called and pushes reach the device.

---

## 6) Notes / non-goals
- Server auto-rejoin is best-effort (covers the common case: a single active in-progress trip). The explicit `tracking:rebind` with `trip_id` is the authoritative recovery path and should be used by the app on resume.
- No DB migration. No change to tracking rate limits, auth, or who can join a trip room.
- Push remains best-effort and never blocks core trip actions; invalid FCM tokens are logged and should be refreshed client-side.
- Live location still depends on the driver actively publishing `tracking:location` points while the trip is `IN_PROGRESS`.
