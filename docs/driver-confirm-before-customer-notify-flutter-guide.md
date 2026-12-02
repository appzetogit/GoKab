# GoKab — Customer is told about the driver only after the driver confirms

> **Audience:** Flutter developers of the **driver app** and the **user (customer) app**.
> **Status:** written against the backend in the working tree on 2026-12-02 (not yet committed). Check with the backend team that it is deployed before you ship against it.
> **Scope:** driver-created rides (`origin: "driver_created"`): the ride an owner creates for a customer and then assigns, publishes, or drives themselves. Normal customer bookings (`origin` is not `driver_created`) do not change at all.

---

## 1. What changed, in one paragraph

Before, the customer heard about the driver the moment the owner **assigned** the ride: push + in-app event for app users, SMS for customers without the app, all with the driver's name, vehicle and the pickup **OTP**. If the assigned driver then declined, or the owner reassigned, the customer had already been told about the wrong driver.

Now, when the owner hands the ride to **someone else** (a fleet driver or a saved contact), the customer hears nothing until that driver **confirms**. Until then the customer's app gets the ride **without** the driver, vehicle or OTP, plus a new flag `awaiting_driver_confirmation: true`.

---

## 2. When the customer is told

| How the ride got its driver | Customer told when | Why |
| --- | --- | --- |
| Owner assigned it to a **fleet driver** | Driver taps **Confirm** | The driver hasn't agreed yet |
| Owner assigned it to a **saved contact** | Driver taps **Confirm** | Same |
| Owner assigned it to **themselves** | Immediately | The owner is the driver, nobody to confirm |
| A driver **took it from the feed** (published ride) | Immediately | Taking it is the driver's own yes |
| Owner **approved a driver's request** for a published ride | Immediately | The driver asked for it |
| Ride **handed over** to a team driver (`/drivers/ride-handover`) | Immediately (unchanged) | Customer was already confirmed earlier |

**Auto-confirm:** if an assigned driver never taps Confirm but moves the ride forward, that counts as a confirm. The backend confirms it for them and tells the owner and the customer before going on:

- **Go to pickup** (`POST /api/v1/rides/:rideId/en-route`)
- **Arrived** at pickup (live status `arriving`)

So the customer always has the OTP before the trip can start.

The customer is told **once per driver**. A Confirm and a Go to pickup arriving together, or a repeat Confirm, never sends the push/SMS twice.

---

## 3. Driver app

### 3.1 The Confirm button (required)

Without this button the customer only hears about the ride when the driver taps Go to pickup. Make sure the assigned driver can confirm.

```
POST /api/v1/drivers/network/rides/:rideId/acknowledge
Authorization: Bearer <driver token>
(no body)
```

Response: the network ride object (same shape as the network-rides list), with `assignment.acknowledged_at` set.

```json
{
  "success": true,
  "data": {
    "id": "6ab6...",
    "status": "accepted",
    "assignment": {
      "mode": "direct_assign",
      "acknowledged_at": "2026-12-02T10:15:04.112Z",
      "assigned_by": { "driver_id": "...", "name": "Ram", "phone": "98...", "org_name": "Ram Travels" }
    }
  }
}
```

- **Idempotent.** Calling it again returns the ride unchanged and notifies nobody a second time. Retrying on a network error is safe.
- **When to show it:** use `permissions.can_acknowledge` on the driver's ride lists (ride history / My Rides items carry a `permissions` object). On the network-rides list, show it when `assignment.acknowledged_at` is `null` and the ride is assigned to this driver. It is true only for the assigned driver (not the creator), while `status` is `accepted` and `assignment.acknowledged_at` is `null`. Hide the button once `acknowledged_at` is set.
- **Errors:**

| HTTP | `code` | Meaning | What to do |
| --- | --- | --- | --- |
| 403 | `NOT_RIDE_DRIVER` | The ride is not assigned to this driver (it was reassigned) | Refresh the list, remove the card |
| 404 | `RIDE_NOT_FOUND` | Ride gone or not a network ride | Refresh |
| 409 | `RIDE_NOT_OPEN` | Ride was cancelled / unassigned / already started while confirming | Refresh and show the current state |

**Suggested copy on the button / after tapping:**
- Button: **"Confirm ride"**
- After success: *"Confirmed. The customer has been sent your name, vehicle and the OTP."*

### 3.2 Decline (unchanged, but now cleaner for the customer)

```
POST /api/v1/drivers/network/rides/:rideId/reject-assignment
{ "reason": "optional text" }
```

If the driver declines **before** confirming, the customer was never told about them, so no wrong SMS sits on the customer's phone anymore.

### 3.3 Go to pickup (unchanged endpoint, new side effect)

```
POST /api/v1/rides/:rideId/en-route
```

If the driver had not confirmed, this now confirms first (owner gets "X confirmed the ride", customer gets the driver + OTP), then sends "on the way". Nothing to change in the app. You may want to tell the driver: *"Starting the trip also confirms it for the customer."*

### 3.4 Owner / publisher side

Nothing new to call. On confirm (manual or auto) the owner gets, as before:

- push with `data.type = "network_ride_acknowledged"` (title *"<driver> confirmed the ride"*)
- socket `org:ride:acknowledged` on the organisation room: `{ rideId, driverId, driverName }`

Use these to flip "Waiting for driver" to "Confirmed" on the owner's board.

---

## 4. User (customer) app

### 4.1 New flag: `awaiting_driver_confirmation`

Returned by both:

```
GET /api/v1/rides/:rideId
GET /api/v1/rides/active/me
```

While the assigned driver has not confirmed, for the **customer** (auth role `user`) only:

| Field | Value while waiting |
| --- | --- |
| `awaiting_driver_confirmation` | `true` |
| `driverId` (detail endpoint) / `driver` (active endpoint) | `null` |
| `otp` | `""` (empty string) |
| `vehicle` | `null` |
| `messages` | `[]` (chat opens after confirm) |
| `status` / `liveStatus` | unchanged (`accepted`); don't use them to detect this state |

Once confirmed, the flag is **absent** and every field is filled as before. Treat a missing flag as `false`:

```dart
final waiting = ride['awaiting_driver_confirmation'] == true;

if (waiting) {
  return const WaitingForDriverCard(
    title: 'Driver is being confirmed',
    subtitle: "We'll show your driver, vehicle and OTP as soon as they confirm.",
  );
}
final driver = ride['driver'] ?? ride['driverId'];
final otp = (ride['otp'] ?? '') as String;
```

Never show an empty OTP box or a blank driver card. Check the flag first.

Driver and owner apps calling the same endpoints are **not** affected; they always get the full ride.

### 4.2 How the app learns the driver confirmed

All three happen at the moment of confirm (manual or auto):

1. **Socket** on the user room, event `network:ride:assigned`. Before this change it fired on assign; now it fires on confirm:

```json
{
  "rideId": "6ab6...",
  "status": "accepted",
  "liveStatus": "accepted",
  "otp": "4821",
  "organization": { "name": "Ram Travels", "owner_name": "Ram" },
  "driver": {
    "id": "6ab7...",
    "name": "Ramesh",
    "phone": "98...",
    "rating": 4.8,
    "vehicle": { "number": "MP09AB1234", "label": "Maruti Dzire", "color": "White" }
  },
  "pickupAddress": "...",
  "dropAddress": "...",
  "scheduledAt": "2026-12-02T12:30:00.000Z",
  "fare": 450,
  "bookedBy": { "name": "Ram Travels", "phone": "98..." }
}
```

2. **Push** with `data.type = "network_ride_assigned"` and `data.rideId`. Title *"Your ride is confirmed"*, body *"Booked by Ram Travels. Driver Ramesh 98..., Maruti Dzire MP09AB1234."*
3. The ride becomes the user's **current ride** (`currentRideId`) if they have none. Before, this happened on assign.

**Recommended handling:** on either the socket event or the push (`network_ride_assigned`), refetch `GET /api/v1/rides/:rideId`. The flag is now gone, so render the driver card and OTP. If the app was closed, the refetch on open does the same thing.

### 4.3 Other customer events (unchanged)

| Event / push type | When |
| --- | --- |
| socket `network:ride:status` with `kind: "on_the_way"` + push `network_ride_on_the_way` | Driver tapped Go to pickup |
| socket `network:ride:driver-changed` | Owner removed/changed the driver: refetch. The ride may go back to waiting (`awaiting_driver_confirmation: true`) for the new driver |
| socket `network:ride:cancelled` | Ride cancelled |
| normal rider status pushes | Arrived / started / completed |

---

## 5. Customers without the app (SMS) — no app work

For information only. The same timing applies to the SMS: the customer gets

> Your GoKab ride with *Ram Travels* is confirmed. Driver: *Ramesh 98... MP09AB1234*. OTP and tracking: *4821* - GOKAB-BDGADA

when the driver confirms (or for the immediate cases in section 2), not on assign. If that SMS fails, a plain OTP SMS is sent instead. The tracking link is not in the SMS yet (waiting for a DLT template that allows a URL).

---

## 6. Old rides

Rides assigned **before** this backend was deployed don't have the new internal field and are shown exactly as before: no flag, driver and OTP visible. The app does not need any migration logic.

---

## 7. QA checklist

| # | Steps | Expected |
| --- | --- | --- |
| 1 | Owner creates a ride for an **app customer** and assigns a **fleet driver** | Customer app: ride shows `awaiting_driver_confirmation: true`, no driver/OTP; no push to customer |
| 2 | Fleet driver taps **Confirm** | Customer gets push `network_ride_assigned` + socket `network:ride:assigned`; refetch shows driver + OTP. Owner gets `network_ride_acknowledged` |
| 3 | Driver taps **Confirm** again | `200`, no second push to customer or owner |
| 4 | Assign, then driver **declines** before confirming | Customer never got anything about that driver |
| 5 | Assign, driver skips Confirm and taps **Go to pickup** | Customer gets "confirmed" (driver + OTP), then "on the way". Owner gets "confirmed" |
| 6 | Owner assigns the ride to **themselves** | Customer told immediately, no waiting flag |
| 7 | Publish ride → another driver **takes it from the feed** | Customer told immediately |
| 8 | Same as 1, but customer **has no app** | No SMS on assign; SMS with driver + OTP on Confirm |
| 9 | Owner **reassigns** to driver B before A confirmed | Customer waits again; told about B only when B confirms |
| 10 | Driver app and owner app open the same ride during step 1 | They see the full ride (flag only applies to the customer) |
