import { Driver } from '../driver/models/Driver.js';
import { Owner } from '../admin/models/Owner.js';
import { User } from '../user/models/User.js';
import { Ride } from '../user/models/Ride.js';
import { sendPushNotificationToEntities } from './pushNotificationService.js';
import { resolveRideVehicle } from '../driver/services/rideVehicleService.js';
import {
  emitToRoom,
  getAdminRoom,
  getDriverRoom,
  getOrgRoom,
  getPublisherRoom,
  getUserRoom,
} from './dispatchService.js';

const safe = (value, fallback = '') => String(value ?? '').trim() || fallback;

const describeVehicle = (driver) =>
  [safe(driver?.vehicleMake), safe(driver?.vehicleModel)].filter(Boolean).join(' ') ||
  safe(driver?.vehicleType, 'Vehicle');

/**
 * Resolves the human-facing names a network notification needs: the
 * organisation the ride is sold under, the person who owns it, and the driver
 * who will actually turn up.
 */
export const buildNetworkRideContext = async (ride) => {
  const assignerId = ride.assignment?.assigned_by_driver_id || ride.created_by_driver_id || null;
  const assignerIsCreator = String(assignerId || '') === String(ride.created_by_driver_id || '');

  const [assignedDriver, creatorDriver, organization, separateAssignerDriver] = await Promise.all([
    ride.driverId
      ? Driver.findById(ride.driverId)
          .select('name phone profileImage rating vehicleNumber vehicleColor vehicleMake vehicleModel vehicleType assignedFleetVehicleId')
          .lean()
      : null,
    ride.created_by_driver_id
      ? Driver.findById(ride.created_by_driver_id).select('name phone owner_id').lean()
      : null,
    ride.organization_owner_id
      ? Owner.findById(ride.organization_owner_id).select('company_name owner_name name mobile').lean()
      : null,
    assignerId && !assignerIsCreator ? Driver.findById(assignerId).select('name phone').lean() : null,
  ]);

  const ownerName =
    safe(organization?.owner_name) || safe(organization?.name) || safe(creatorDriver?.name, 'Owner');
  // The vehicle chosen for this ride wins over the driver's own.
  const rideVehicle = resolveRideVehicle(ride, assignedDriver);

  return {
    assignedDriver,
    creatorDriver,
    organization,
    assignerId,
    assignerDriver: assignerIsCreator ? creatorDriver : separateAssignerDriver,
    orgName: safe(organization?.company_name, 'GoKab'),
    ownerName,
    driverName: safe(assignedDriver?.name, 'Driver'),
    vehicleNumber: safe(rideVehicle?.number || assignedDriver?.vehicleNumber),
    vehicleLabel: safe(rideVehicle?.model) || describeVehicle(assignedDriver),
    vehicleColor: safe(rideVehicle?.color || assignedDriver?.vehicleColor),
  };
};

/**
 * Shared shape for "who handed this ride to the driver" — used by the
 * `assigned_by` field on network-ride list/detail responses so the card can
 * show "From: Ram Travels · Ram" without a toast-only socket event being the
 * only place that info ever appeared. Deliberately reuses `ownerName`'s
 * precedence (org owner_name -> org name -> creator's own name) so the name
 * shown here always matches what `notifyNetworkAssignment`'s toast already
 * says, rather than drifting from it over time.
 */
export const buildAssignedByPayload = ({ assignerId, assignerDriver, organization, creatorDriver }) => {
  if (!assignerId) return null;

  return {
    driver_id: String(assignerId),
    name: safe(organization?.owner_name) || safe(organization?.name) || safe(creatorDriver?.name, 'Owner'),
    phone: safe(assignerDriver?.phone),
    org_name: safe(organization?.company_name),
  };
};

const notifyOfflineCustomerBySms = async (ride, context) => {
  const phone = safe(ride.offline_customer?.phone);
  if (!phone) return { sent: false, reason: 'no-phone' };

  try {
    // Fallback only: used when the ride-confirmed SMS was rejected. `sendOtpSms`
    // uses the OTP template, so this carries the ride OTP and nothing else.
    const { sendOtpSms } = await import('./smsService.js');
    await sendOtpSms({ phone, otp: safe(ride.otp), purpose: 'network_ride_assignment' });
    return { sent: true, detailsIncluded: false };
  } catch (error) {
    console.error('[networkNotification] SMS to offline customer failed:', error.message);
    return { sent: false, reason: error.message };
  }
};

/**
 * Whether the customer must wait for the assigned driver to confirm before
 * being told who is coming. Only a ride the owner handed to someone else (a
 * fleet driver or a saved contact) waits: taking a ride from the feed, or having
 * a request approved, is the driver's own yes, and an owner driving it
 * themselves has nobody to confirm.
 */
export const customerWaitsForDriverConfirm = (ride) =>
  ride?.origin === 'driver_created' &&
  ride?.assignment?.mode === 'direct_assign' &&
  ride?.assignment?.target_type !== 'self' &&
  Boolean(ride?.driverId) &&
  String(ride.driverId?._id || ride.driverId) !== String(ride.created_by_driver_id || '');

/**
 * True while the customer's app should not show the driver and OTP yet: the
 * driver has not confirmed and the customer was not told. Rides from before
 * `customer_confirmed_at` existed (undefined) are shown as before.
 */
export const isAwaitingDriverConfirm = (ride) =>
  ride?.origin === 'driver_created' &&
  Boolean(ride?.driverId) &&
  ride?.assignment?.customer_confirmed_at === null &&
  !ride?.assignment?.acknowledged_at;

/**
 * Tells the customer their ride is confirmed: who booked it, the driver, the
 * vehicle and the OTP (app push + in-app event, or SMS without the app). Sent
 * once per driver: the claim on `customer_confirmed_at` stops a repeat confirm,
 * or a confirm racing "Go to pickup", from texting the customer twice.
 */
export const notifyCustomerRideConfirmed = async (ride, context = null) => {
  const driverId = ride?.driverId?._id || ride?.driverId;
  if (!driverId) return false;
  const claimed = await Ride.findOneAndUpdate(
    { _id: ride._id, driverId, 'assignment.customer_confirmed_at': null },
    { $set: { 'assignment.customer_confirmed_at': new Date() } },
    { new: true },
  );
  if (!claimed) return false;

  await sendCustomerConfirmation(claimed, context || (await buildNetworkRideContext(claimed)));
  return true;
};

const sendCustomerConfirmation = async (ride, context) => {
  const customerPayload = {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
    otp: safe(ride.otp),
    organization: { name: context.orgName, owner_name: context.ownerName },
    driver: context.assignedDriver
      ? {
          id: String(context.assignedDriver._id),
          name: context.driverName,
          phone: safe(context.assignedDriver.phone),
          rating: context.assignedDriver.rating || 0,
          vehicle: {
            number: context.vehicleNumber,
            label: context.vehicleLabel,
            color: context.vehicleColor,
          },
        }
      : null,
    pickupAddress: safe(ride.pickupAddress),
    dropAddress: safe(ride.dropAddress),
    scheduledAt: ride.scheduledAt,
    fare: ride.fare,
  };

  const { notifyCustomer, loadPublisherInfo } = await import('./networkTripService.js');
  const publisher = await loadPublisherInfo(ride);
  customerPayload.bookedBy = { name: publisher.businessName, phone: publisher.contactPhone };

  if (ride.userId) {
    emitToRoom(getUserRoom(ride.userId), 'network:ride:assigned', customerPayload);
    // The ride shows on the customer's home as their current ride, if they have none.
    await User.updateOne(
      { _id: ride.userId, $or: [{ currentRideId: null }, { currentRideId: { $exists: false } }] },
      { $set: { currentRideId: ride._id } },
    ).catch(() => {});
    await notifyCustomer(ride, 'assigned');
  } else {
    // No app account: the ride-confirmed SMS (who booked it, driver, OTP, tracking
    // link). If the provider rejects it, the plain OTP SMS still gets the OTP through.
    const confirmed = await notifyCustomer(ride, 'assigned').catch((error) => {
      console.error('[networkNotification] ride confirmed SMS failed:', error.message);
      return { sent: false };
    });
    if (!confirmed?.sent) await notifyOfflineCustomerBySms(ride, context);
  }
};

/**
 * Tells everyone who needs to know that a driver-created ride now has a driver:
 * the driver (pickup + who assigned it), the organisation's live board, and the
 * customer (org + owner + driver + OTP). The customer is told now only when the
 * driver already said yes (feed claim, approved request, owner driving it);
 * otherwise that waits for the driver's confirm (acknowledgeAssignment).
 */
export const notifyNetworkAssignment = async (ride) => {
  const context = await buildNetworkRideContext(ride);

  // A new driver on the ride: whatever the customer was told about an earlier
  // driver no longer counts.
  if (ride.driverId) {
    await Ride.updateOne(
      { _id: ride._id, driverId: ride.driverId?._id || ride.driverId },
      { $set: { 'assignment.customer_confirmed_at': null } },
    );
    if (ride.assignment) ride.assignment.customer_confirmed_at = null;
  }
  if (!customerWaitsForDriverConfirm(ride) || ride.assignment?.acknowledged_at) {
    await notifyCustomerRideConfirmed(ride, context);
  }

  if (ride.driverId) {
    const driverPayload = {
      rideId: String(ride._id),
      status: ride.status,
      liveStatus: ride.liveStatus,
      assignedBy: { name: context.ownerName, org_name: context.orgName },
      pickup: {
        address: safe(ride.pickupAddress),
        coordinates: ride.pickupLocation?.coordinates || [],
      },
      drop: {
        address: safe(ride.dropAddress),
        coordinates: ride.dropLocation?.coordinates || [],
      },
      customer: {
        name: safe(ride.offline_customer?.name),
        phone: safe(ride.offline_customer?.phone),
      },
      scheduledAt: ride.scheduledAt,
      amount: ride.publish?.driver_payout || ride.fare,
      // The vehicle to bring for this ride.
      vehicle: { number: context.vehicleNumber, label: context.vehicleLabel, color: context.vehicleColor },
    };

    if (ride.userId) {
      const rider = await User.findById(ride.userId).select('name phone').lean();
      driverPayload.customer = { name: safe(rider?.name), phone: safe(rider?.phone) };
    }

    emitToRoom(getDriverRoom(ride.driverId), 'network:ride:assigned', driverPayload);
    if (ride.assignment?.mode !== 'published') {
      await sendPushNotificationToEntities({
        driverIds: [String(ride.driverId)],
        title: `New ride assigned by ${context.ownerName}`,
        body:
          `${context.orgName} · Pickup: ${safe(ride.pickupAddress, 'see app')}` +
          (context.vehicleNumber ? ` · Vehicle: ${context.vehicleLabel} (${context.vehicleNumber})` : ''),
        data: { type: 'network_ride_assigned', rideId: String(ride._id) },
      }).catch((error) => console.error('[networkNotification] driver push failed:', error.message));
    }
  }

  if (ride.organization_owner_id) {
    emitToRoom(getOrgRoom(ride.organization_owner_id), 'org:ride:assigned', {
      rideId: String(ride._id),
      driverId: ride.driverId ? String(ride.driverId) : null,
      driverName: context.driverName,
      liveStatus: ride.liveStatus,
    });
  }

  return context;
};

/**
 * The assigned fleet driver confirmed the job: refresh the owner's board and
 * tell whoever created/assigned the ride, so "Waiting for driver" can flip to
 * "Confirmed" without the owner reopening the list.
 */
export const notifyAssignmentAcknowledged = async ({ ride, driver }) => {
  const driverId = String(driver?._id || ride.driverId || '');
  const driverName = safe(driver?.name, 'Driver');

  if (ride.organization_owner_id) {
    emitToRoom(getOrgRoom(ride.organization_owner_id), 'org:ride:acknowledged', {
      rideId: String(ride._id),
      driverId,
      driverName,
    });
  }

  const ownerDriverIds = [ride.created_by_driver_id, ride.assignment?.assigned_by_driver_id]
    .filter(Boolean)
    .map(String)
    .filter((id, index, list) => list.indexOf(id) === index && id !== driverId);

  if (ownerDriverIds.length) {
    await sendPushNotificationToEntities({
      driverIds: ownerDriverIds,
      title: `${driverName} confirmed the ride`,
      body: `Pickup: ${safe(ride.pickupAddress, 'see app')}`,
      data: { type: 'network_ride_acknowledged', rideId: String(ride._id) },
    }).catch((error) => console.error('[networkNotification] acknowledge push failed:', error.message));
  }
};

/**
 * Someone took a ride off the feed. The socket event refreshes an open
 * publisher app; the push is the only way a publisher with the app closed
 * finds out their lead is gone.
 */
export const notifyPublishedRideTaken = async ({ ride, acceptorDriverId, held = 0, isSecure = true, push = true }) => {
  const acceptor = await Driver.findById(acceptorDriverId).select('name phone vehicleNumber').lean();
  const acceptorName = safe(acceptor?.name, 'A driver');
  import('./publishedAlertService.js').then((m) => m.closePublishedAlerts(ride, 'taken')).catch(() => {});

  emitToRoom(getPublisherRoom(ride.created_by_driver_id), 'network:ride:taken', {
    rideId: String(ride._id),
    driverId: String(acceptorDriverId),
    held,
    is_secure: isSecure,
    acceptor: {
      id: String(acceptorDriverId),
      name: safe(acceptor?.name),
      phone: safe(acceptor?.phone),
      vehicleNumber: safe(acceptor?.vehicleNumber),
    },
  });

  if (!push) return;
  await sendPushNotificationToEntities({
    driverIds: [String(ride.created_by_driver_id)],
    title: 'Your ride was accepted',
    body: `${acceptorName} accepted ${safe(ride.pickupAddress, 'Pickup')} → ${safe(ride.dropAddress, 'Drop')}`,
    data: {
      type: 'network_ride_taken',
      rideId: String(ride._id),
      acceptorDriverId: String(acceptorDriverId),
      acceptorName,
      isSecure: String(isSecure),
    },
  }).catch((error) => console.error('[networkNotification] ride taken push failed:', error.message));
};

/** A published ride reached its expiry with no taker. */
export const notifyPublishedRideExpired = async (ride) => {
  import('./publishedAlertService.js').then((m) => m.closePublishedAlerts(ride, 'expired')).catch(() => {});
  emitToRoom(getPublisherRoom(ride.created_by_driver_id), 'network:ride:expired', {
    rideId: String(ride._id),
  });

  await sendPushNotificationToEntities({
    driverIds: [String(ride.created_by_driver_id)],
    title: 'Your published ride expired',
    body: 'Your published ride expired with no taker. Republish or assign it.',
    data: { type: 'network_ride_expired', rideId: String(ride._id) },
  }).catch((error) => console.error('[networkNotification] ride expired push failed:', error.message));
};

const formatPickupTime = (date) =>
  new Date(date).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

// Who counts as "the owner" of a driver-created ride: whoever created it and
// whoever last assigned it — minus the assigned driver themselves, who must
// not be told "your driver hasn't confirmed" about their own job.
export const resolveRideOwnerDriverIds = (ride) =>
  [ride.created_by_driver_id, ride.assignment?.assigned_by_driver_id]
    .filter(Boolean)
    .map(String)
    .filter((id, index, list) => list.indexOf(id) === index && id !== String(ride.driverId || ''));

export const notifyScheduledRideReminder = async (ride) => {
  if (!ride.driverId) return;

  await sendPushNotificationToEntities({
    driverIds: [String(ride.driverId)],
    title: 'Upcoming scheduled ride',
    body: `Pickup at ${formatPickupTime(ride.scheduledAt)} · ${safe(ride.pickupAddress, 'see app')}`,
    data: { type: 'scheduled_ride_reminder', rideId: String(ride._id) },
  });
};

export const notifyScheduledRideReminderOwner = async (ride, driverName = 'Your driver') => {
  const driverIds = resolveRideOwnerDriverIds(ride);
  if (!driverIds.length) return;

  await sendPushNotificationToEntities({
    driverIds,
    title: 'Scheduled ride not confirmed yet',
    body: `${driverName} hasn't confirmed the ${formatPickupTime(ride.scheduledAt)} pickup at ${safe(ride.pickupAddress, 'see app')}`,
    data: { type: 'scheduled_ride_reminder_owner', rideId: String(ride._id) },
  });
};

export const notifyAssignmentUnacknowledged = async (ride, driverName = 'Your driver') => {
  const driverIds = resolveRideOwnerDriverIds(ride);
  if (!driverIds.length) return;

  await sendPushNotificationToEntities({
    driverIds,
    title: 'Driver has not confirmed',
    body: `${driverName} hasn't confirmed the ride from ${safe(ride.pickupAddress, 'the pickup')}. Check Network Rides.`,
    data: { type: 'network_ride_unacknowledged', rideId: String(ride._id) },
  });
};

export const notifyVehicleDocumentExpiring = async ({ driverIds, vehicle, key, expiresAt, daysLeft }) => {
  if (!driverIds?.length) return;

  const when = daysLeft <= 0 ? 'today' : `in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;

  await sendPushNotificationToEntities({
    driverIds: driverIds.map(String),
    title: 'Vehicle document expiring',
    body: `${safe(vehicle.license_plate_number, 'A vehicle')}: ${key.replace(/_/g, ' ')} expires ${when}. Renew it to keep the vehicle active.`,
    data: {
      type: 'vehicle_document_expiring',
      vehicle_id: String(vehicle._id),
      key,
      expires_at: new Date(expiresAt).toISOString(),
    },
  });
};

export const notifyAssignmentRemoved = async ({ ride, removedDriverId, reason = '' }) => {
  if (removedDriverId) {
    emitToRoom(getDriverRoom(removedDriverId), 'network:ride:unassigned', {
      rideId: String(ride._id),
      reason,
    });
    await sendPushNotificationToEntities({
      driverIds: [String(removedDriverId)],
      title: 'Ride assignment removed',
      body: reason || 'The owner has reassigned this ride.',
      data: { type: 'network_ride_unassigned', rideId: String(ride._id) },
    }).catch(() => {});
  }

  if (ride.userId) {
    emitToRoom(getUserRoom(ride.userId), 'network:ride:driver-changed', {
      rideId: String(ride._id),
      status: ride.status,
      liveStatus: ride.liveStatus,
    });
  }
};

export const notifyAssignmentRejected = async ({ ride, driverId, reason = '' }) => {
  const driver = await Driver.findById(driverId).select('name').lean();

  if (ride.created_by_driver_id) {
    emitToRoom(getPublisherRoom(ride.created_by_driver_id), 'network:ride:rejected', {
      rideId: String(ride._id),
      driverId: String(driverId),
      driverName: safe(driver?.name, 'Driver'),
      reason,
    });
    await sendPushNotificationToEntities({
      driverIds: [String(ride.created_by_driver_id)],
      title: `${safe(driver?.name, 'Your driver')} declined a ride`,
      body: reason || 'Assign it to someone else or publish it to the network.',
      data: { type: 'network_ride_rejected', rideId: String(ride._id) },
    }).catch(() => {});
  }
};

export const notifyNetworkRideCancelled = async ({ ride, reason = '' }) => {
  const payload = { rideId: String(ride._id), reason, status: ride.status };

  if (ride.driverId) emitToRoom(getDriverRoom(ride.driverId), 'network:ride:cancelled', payload);
  if (ride.userId) emitToRoom(getUserRoom(ride.userId), 'network:ride:cancelled', payload);
  if (ride.organization_owner_id) {
    emitToRoom(getOrgRoom(ride.organization_owner_id), 'org:ride:cancelled', payload);
  }

  const driverIds = [ride.driverId, ride.created_by_driver_id]
    .filter(Boolean)
    .map(String)
    .filter((id, index, list) => list.indexOf(id) === index);

  if (driverIds.length) {
    await sendPushNotificationToEntities({
      driverIds,
      title: 'Ride cancelled',
      body: reason || 'This ride has been cancelled.',
      data: { type: 'network_ride_cancelled', rideId: String(ride._id) },
    }).catch(() => {});
  }
};

/**
 * Tells both sides how a published ride settled, and gives the publisher the
 * window in which they can dispute it. Without this the dispute feature is
 * effectively undiscoverable — the publisher never learns what the driver
 * claimed about who took the cash.
 */
export const notifyEscrowSettled = async ({ ride, collectedBy, disputeUntil }) => {
  const publisherId = ride?.escrow?.publisher_driver_id;
  const acceptorId = ride?.escrow?.acceptor_driver_id;
  if (!publisherId || !acceptorId) return;

  const publisherHold = Number(ride.escrow.publisher_hold || 0);
  const acceptorHold = Number(ride.escrow.acceptor_hold || 0);

  const describe = {
    publisher: 'You collected the fare',
    driver: 'The driver collected the fare',
    platform: 'The fare was paid in the app',
  }[collectedBy] || 'Settled';

  const payload = {
    rideId: String(ride._id),
    collected_by: collectedBy,
    publisher_hold: publisherHold,
    acceptor_hold: acceptorHold,
    dispute_until: disputeUntil || null,
  };

  emitToRoom(getPublisherRoom(publisherId), 'escrow:settled', { ...payload, can_dispute: true });
  emitToRoom(getDriverRoom(acceptorId), 'escrow:settled', { ...payload, can_dispute: false });
  emitToRoom(getDriverRoom(publisherId), 'wallet:updated', { rideId: String(ride._id) });
  emitToRoom(getDriverRoom(acceptorId), 'wallet:updated', { rideId: String(ride._id) });

  await sendPushNotificationToEntities({
    driverIds: [String(publisherId)],
    title: 'Ride settled',
    body: `${describe}. You can dispute this within the review window.`,
    data: { type: 'escrow_settled', rideId: String(ride._id), collected_by: String(collectedBy) },
  }).catch(() => {});

  await sendPushNotificationToEntities({
    driverIds: [String(acceptorId)],
    title: 'Ride settled',
    body: `${describe}. Your wallet has been updated.`,
    data: { type: 'escrow_settled', rideId: String(ride._id), collected_by: String(collectedBy) },
  }).catch(() => {});
};

export const notifyEscrowDisputed = async ({ ride, reason = '' }) => {
  const acceptorId = ride?.escrow?.acceptor_driver_id;
  const payload = { rideId: String(ride._id), reason };

  if (acceptorId) {
    emitToRoom(getDriverRoom(acceptorId), 'escrow:disputed', payload);
    await sendPushNotificationToEntities({
      driverIds: [String(acceptorId)],
      title: 'A settlement was disputed',
      body: reason || 'The ride owner has raised a dispute. Support will review it.',
      data: { type: 'escrow_disputed', rideId: String(ride._id) },
    }).catch(() => {});
  }

  emitToRoom(getAdminRoom(), 'escrow:disputed', payload);
};

export const notifyEscrowDisputeResolved = async ({ ride, collectedBy }) => {
  const payload = { rideId: String(ride._id), collected_by: collectedBy };

  for (const driverId of [ride?.escrow?.publisher_driver_id, ride?.escrow?.acceptor_driver_id]) {
    if (!driverId) continue;
    emitToRoom(getDriverRoom(driverId), 'escrow:resolved', payload);
    emitToRoom(getDriverRoom(driverId), 'wallet:updated', { rideId: String(ride._id) });
  }

  const driverIds = [ride?.escrow?.publisher_driver_id, ride?.escrow?.acceptor_driver_id]
    .filter(Boolean)
    .map(String);

  if (driverIds.length) {
    await sendPushNotificationToEntities({
      driverIds,
      title: 'Dispute resolved',
      body: 'Support has corrected the settlement. Check your wallet for the updated balance.',
      data: { type: 'escrow_resolved', rideId: String(ride._id) },
    }).catch(() => {});
  }
};

/**
 * Category lifecycle: upgrades, downgrades, and the warning that a broken
 * vehicle rule is about to cost the driver their plan.
 */
export const notifyCategoryChanged = async ({ driverId, category, previousCategory, reason = '' }) => {
  if (!driverId || category === previousCategory) return;

  const rank = { lower: 1, middle: 2, prime: 3 };
  const upgraded = (rank[category] || 0) > (rank[previousCategory] || 0);

  const body = upgraded
    ? `Your plan is now ${category.toUpperCase()}. New features are unlocked in the app.`
    : reason === 'vehicle_rule_broken'
      ? 'Your plan ended because the commercial + private vehicle requirement was not met.'
      : reason === 'prime_slot_revoked_by_admin'
        ? 'Your Prime slot was released by support. You are now on the Lower plan.'
        : 'Your plan has expired. You are now on the Basic plan. Driver Network services are paused, and your team and routes stay saved. Renew to turn them back on.';

  emitToRoom(getDriverRoom(driverId), 'driver:category:updated', {
    category,
    previous_category: previousCategory,
    reason,
  });

  await sendPushNotificationToEntities({
    driverIds: [String(driverId)],
    title: upgraded ? 'Plan upgraded' : reason === 'subscription_expired' ? 'Your plan has expired' : 'Plan changed',
    body,
    data: { type: 'driver_category_changed', category, reason },
  }).catch(() => {});
};

export const notifyVehicleRuleGraceStarted = async ({ driverId, graceEndsAt, days }) => {
  if (!driverId) return;

  emitToRoom(getDriverRoom(driverId), 'driver:category:grace', {
    grace_ends_at: graceEndsAt,
  });

  await sendPushNotificationToEntities({
    driverIds: [String(driverId)],
    title: 'Action needed to keep your plan',
    body: `Add a commercial vehicle within ${days} days to keep your current category.`,
    data: { type: 'category_grace_started', grace_ends_at: String(graceEndsAt) },
  }).catch(() => {});
};

/**
 * A fleet vehicle being approved or rejected had no driver-facing signal at
 * all (updateFleetVehicle only ever saved the fields) — a driver who added a
 * vehicle to unlock Prime/Elite had no way to know it was reviewed short of
 * refreshing the vehicle list and noticing the status changed on its own.
 */
export const notifyVehicleStatusChanged = async ({ driverId, vehicleId, status, reason = '' }) => {
  if (!driverId || !vehicleId) return;

  const normalizedStatus = safe(status, 'pending').toLowerCase();
  const approved = normalizedStatus === 'approved';
  const rejected = normalizedStatus === 'rejected';
  if (!approved && !rejected) return;

  emitToRoom(getDriverRoom(driverId), 'driver:vehicle:status', {
    vehicle_id: String(vehicleId),
    status: normalizedStatus,
    reason,
  });

  await sendPushNotificationToEntities({
    driverIds: [String(driverId)],
    title: approved ? 'Vehicle approved' : 'Vehicle rejected',
    body: approved
      ? 'Your added vehicle has been approved and now counts toward your plan.'
      : reason
        ? `Your added vehicle was rejected: ${reason}`
        : 'Your added vehicle was rejected. Check the app for details.',
    data: { type: 'vehicle_status_changed', vehicle_id: String(vehicleId), status: normalizedStatus, reason },
  }).catch(() => {});
};

// ---------------------------------------------------------------------------
// Ride requests (a driver asks the publisher for a published ride)
// ---------------------------------------------------------------------------

const REQUEST_REJECTION_TEXT = {
  publisher_rejected: 'The publisher chose someone else.',
  ride_taken: 'The ride was given to another driver.',
  ride_expired: 'The ride expired before anyone was chosen.',
  ride_cancelled: 'The ride was cancelled.',
  insufficient_wallet: 'Your wallet did not have enough balance for the escrow hold.',
  driver_unavailable: 'Your account is not available to take rides right now.',
};

export const requestRejectionText = (reason) => REQUEST_REJECTION_TEXT[reason] || 'Your request was not accepted.';

const routeText = (ride) => `${safe(ride.pickupAddress, 'Pickup')} → ${safe(ride.dropAddress, 'Drop')}`;

/** Publisher: a driver asked for their published ride. */
export const notifyRideRequestReceived = async ({ ride, request, applicantsCount }) => {
  const snapshot = request.snapshot || {};
  const vehicle = snapshot.vehicle || {};
  const publisherId = String(ride.created_by_driver_id);

  emitToRoom(getDriverRoom(publisherId), 'feed:request:received', {
    rideId: String(ride._id),
    applicant: {
      driverId: String(request.driver_id),
      name: safe(snapshot.name),
      rating: snapshot.rating ?? null,
      vehicleModel: safe(vehicle.model),
      vehicleNumber: safe(vehicle.number),
    },
    note: safe(request.note),
    applicants_count: applicantsCount,
  });

  const details = [
    snapshot.rating ? `★ ${Number(snapshot.rating).toFixed(1)}` : '',
    [safe(vehicle.model), safe(vehicle.number)].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');

  await sendPushNotificationToEntities({
    driverIds: [publisherId],
    title: 'New request for your ride',
    body: `${safe(snapshot.name, 'A driver')}${details ? ` (${details})` : ''} wants your ${routeText(ride)} ride`,
    data: {
      type: 'ride_request_received',
      rideId: String(ride._id),
      driverId: String(request.driver_id),
      applicantsCount: String(applicantsCount),
    },
  }).catch((error) => console.error('[networkNotification] request received push failed:', error.message));
};

/** Publisher: a driver withdrew their pending request (badge refresh only). */
export const notifyRideRequestWithdrawn = ({ ride, driverId, applicantsCount }) => {
  emitToRoom(getDriverRoom(String(ride.created_by_driver_id)), 'feed:request:withdrawn', {
    rideId: String(ride._id),
    driverId: String(driverId),
    applicants_count: applicantsCount,
  });
};

/** Applicant: the publisher gave them the ride. */
export const notifyRideRequestApproved = async ({ ride, driverId, publisherName }) => {
  emitToRoom(getDriverRoom(String(driverId)), 'feed:request:approved', { rideId: String(ride._id) });

  await sendPushNotificationToEntities({
    driverIds: [String(driverId)],
    title: 'Request approved!',
    body: `${safe(publisherName, 'The publisher')} gave you the ${routeText(ride)} ride`,
    data: { type: 'ride_request_approved', rideId: String(ride._id) },
  }).catch((error) => console.error('[networkNotification] request approved push failed:', error.message));
};

/** Applicants: their pending request is over (rejected, ride taken/expired/cancelled). */
export const notifyRideRequestsRejected = async ({ ride, driverIds, reason, reasonText = '' }) => {
  const ids = [...new Set((driverIds || []).map(String))];
  if (!ids.length) return;

  const text = reasonText || requestRejectionText(reason);
  for (const id of ids) {
    emitToRoom(getDriverRoom(id), 'feed:request:rejected', {
      rideId: String(ride._id),
      reason,
      reason_text: text,
    });
  }

  await sendPushNotificationToEntities({
    driverIds: ids,
    title: 'Ride request not accepted',
    body: `Your request for ${routeText(ride)} wasn't accepted. ${text}`,
    data: { type: 'ride_request_rejected', rideId: String(ride._id), reason },
  }).catch((error) => console.error('[networkNotification] request rejected push failed:', error.message));
};
