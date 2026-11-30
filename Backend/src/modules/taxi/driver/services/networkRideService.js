import mongoose from 'mongoose';
import { ApiError } from '../../../../utils/ApiError.js';
import { normalizePoint } from '../../../../utils/geo.js';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../../constants/index.js';
import { Owner } from '../../admin/models/Owner.js';
import { ServiceLocation } from '../../admin/models/ServiceLocation.js';
import { Ride } from '../../user/models/Ride.js';
import { User } from '../../user/models/User.js';
import { Driver } from '../models/Driver.js';
import {
  createRideRecord,
  findDriverConflictingScheduledRide,
  isRideScheduledForFuture,
} from '../../services/rideService.js';
import {
  buildAssignedByPayload,
  buildNetworkRideContext,
  notifyAssignmentAcknowledged,
  notifyAssignmentRejected,
  notifyAssignmentRemoved,
  notifyNetworkAssignment,
  notifyNetworkRideCancelled,
} from '../../services/networkNotificationService.js';
import { getDriverPermissions } from '../../services/driverCategoryService.js';
import { emitToRoom, getFeedRoom } from '../../services/dispatchService.js';
import { buildPublisherCard, PUBLISHER_DRIVER_FIELDS } from './publisherCardService.js';
import { isSavedContact } from './contactService.js';
import { holdForPublishedRide, releasePublishedRide } from './escrowService.js';
import { parseIsSecure } from './feedService.js';
import { getWalletSnapshot } from './walletService.js';
import {
  resolveRideVehicle,
  resolveVehicleSelection,
  rideVehicleSetFields,
} from './rideVehicleService.js';
import { FleetVehicle } from '../../admin/models/FleetVehicle.js';

const ASSIGNABLE_STATUSES = new Set([RIDE_STATUS.SEARCHING]);

const toObjectId = (value, field) => {
  if (!value || !mongoose.isValidObjectId(value)) {
    throw new ApiError(400, `${field} is invalid`, null, 'INVALID_ID');
  }
  return new mongoose.Types.ObjectId(String(value));
};

/**
 * Every check that decides whether a driver may be handed a ride, shared by
 * `assignRide` and `createDriverRide`'s create+assign path — kept as one
 * function so the two can never drift apart. `ride` only needs to carry
 * whatever `isRideScheduledForFuture`/`findDriverConflictingScheduledRide`
 * actually read (`scheduledAt`, `estimatedDurationMinutes`); the create path
 * has no ride document yet, so it passes those two fields from the raw
 * payload instead of a real `Ride`.
 */
export const validateAssignTarget = async ({ permissions, driverId, targetDriverId, ride, excludeRideId = null }) => {
  const isSelfAssign = String(targetDriverId) === String(driverId);

  if (!isSelfAssign && !permissions.can_manage_fleet && !permissions.can_use_contacts) {
    throw new ApiError(
      403,
      'Your plan only allows taking the ride yourself or publishing it',
      { category: permissions.category },
      'CATEGORY_NOT_ALLOWED',
    );
  }

  const target = await Driver.findOne({
    _id: toObjectId(targetDriverId, 'driverId'),
    deletedAt: null,
    approve: true,
  });
  if (!target) throw new ApiError(404, 'Driver not found', null, 'DRIVER_NOT_FOUND');

  // A target is either the driver themselves, a member of their fleet (needs
  // can_manage_fleet), or one of their saved contacts (needs can_use_contacts).
  let targetType = 'self';
  if (!isSelfAssign) {
    const inFleet =
      permissions.can_manage_fleet &&
      Boolean(permissions.driver.owner_id) &&
      String(target.owner_id || '') === String(permissions.driver.owner_id);
    const isContact =
      !inFleet && permissions.can_use_contacts && (await isSavedContact(driverId, target._id));

    if (!inFleet && !isContact) {
      // Same codes as before contacts existed: without fleet rights it's the
      // plan that's the problem (the app shows an upgrade), with them it's the
      // target.
      if (!permissions.can_manage_fleet) {
        throw new ApiError(
          403,
          'Your plan only allows taking the ride yourself, publishing it, or assigning it to a saved contact',
          { category: permissions.category },
          'CATEGORY_NOT_ALLOWED',
        );
      }
      throw new ApiError(403, 'That driver is not in your fleet or saved contacts', null, 'DRIVER_NOT_IN_FLEET');
    }
    targetType = inFleet ? 'fleet' : 'contact';
  }

  const scheduledForLater = isRideScheduledForFuture(ride);
  if (!scheduledForLater && target.isOnRide) {
    throw new ApiError(409, 'That driver is already on a ride', null, 'DRIVER_BUSY');
  }

  const conflict = await findDriverConflictingScheduledRide({
    driverId: target._id,
    ride,
    excludeRideId,
  });
  if (conflict) {
    throw new ApiError(
      409,
      'That driver already has another trip in this time range',
      { conflictingRideId: String(conflict._id) },
      'DRIVER_BUSY',
    );
  }

  return { target, scheduledForLater, targetType };
};

/**
 * The guarded write that actually hands the ride to `target`. Returns null
 * (never throws) on a lost race so callers can decide what that means for
 * them: `assignRide` turns it into RIDE_NOT_OPEN/DRIVER_BUSY, create+assign
 * turns it into a compensating delete of the ride it just made.
 *
 * Two guards, not one:
 *  - `driverId: null` in the ride filter stops two simultaneous attempts on
 *    the *same* ride from both winning.
 *  - For an immediate (non-scheduled) ride, `isOnRide: false` on the driver
 *    claim below stops the same driver being handed two *different* rides at
 *    once — `validateAssignTarget`'s isOnRide read happens earlier and can go
 *    stale by the time this runs, so the actual guard has to be here, atomic,
 *    not back there. A scheduled assignment never claims `isOnRide` (a driver
 *    can hold several future bookings), so it only needs the ride-side guard.
 */
const applyAssignment = async ({ ride, target, byDriverId, scheduledForLater, targetType = 'fleet', split = null, vehicle = null }) => {
  if (targetType === 'contact') {
    return applyContactAssignment({ ride, target, byDriverId, scheduledForLater, split, vehicle });
  }

  if (!scheduledForLater) {
    const claimed = await Driver.findOneAndUpdate(
      { _id: target._id, isOnRide: false },
      { $set: { isOnRide: true } },
    );
    if (!claimed) {
      return { updated: null, reason: 'DRIVER_BUSY' };
    }
  }

  const assignedAt = new Date();
  const updated = await Ride.findOneAndUpdate(
    { _id: ride._id, driverId: null, status: RIDE_STATUS.SEARCHING },
    {
      $set: {
        driverId: target._id,
        status: RIDE_STATUS.ACCEPTED,
        liveStatus: RIDE_LIVE_STATUS.ACCEPTED,
        acceptedAt: assignedAt,
        'assignment.mode': 'direct_assign',
        'assignment.target_type': targetType,
        'assignment.assigned_by_driver_id': byDriverId,
        'assignment.assigned_at': assignedAt,
        'assignment.acknowledged_at': null,
        ...rideVehicleSetFields(vehicle),
        'reminders.pickup_sent_at': null,
        'reminders.owner_pickup_sent_at': null,
        'reminders.unacknowledged_sent_at': null,
      },
      $push: {
        'assignment.history': {
          driver_id: target._id,
          action: 'assigned',
          by_driver_id: byDriverId,
          at: assignedAt,
        },
      },
    },
    { new: true },
  );

  if (!updated) {
    if (!scheduledForLater) {
      // The ride-side guard is what actually failed (e.g. this exact ride was
      // assigned by something else a moment earlier) — release the driver
      // claim made above rather than leaving them stuck "on a ride" that
      // never happened.
      await Driver.updateOne({ _id: target._id }, { $set: { isOnRide: false } });
    }
    return { updated: null, reason: 'RIDE_NOT_OPEN' };
  }

  return { updated, reason: null };
};

const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;

/**
 * The money terms of handing a ride to a saved contact. A contact is outside
 * the organisation, so — like a published ride — the fare is split between the
 * assigner (owner_commission) and the contact (driver_payout), and a secure
 * split is held in escrow. `driver_payout` is required; the commission defaults
 * to whatever is left of the fare.
 */
export const parseContactSplit = ({ fare, body = {} }) => {
  const total = round2(body.total_fare ?? body.totalFare ?? fare);
  const payoutInput = body.driver_payout ?? body.driverPayout;
  if (payoutInput === undefined || payoutInput === null || payoutInput === '') {
    throw new ApiError(
      422,
      'Set driver_payout (what the contact earns) to assign to a saved contact',
      null,
      'SPLIT_REQUIRED',
    );
  }
  const payout = round2(payoutInput);
  const commissionInput = body.owner_commission ?? body.ownerCommission;
  const commission =
    commissionInput === undefined || commissionInput === null || commissionInput === ''
      ? round2(total - payout)
      : round2(commissionInput);

  if (commission < 0 || payout <= 0) {
    throw new ApiError(422, 'Driver payout must be greater than zero', null, 'INVALID_SPLIT');
  }
  if (round2(commission + payout) !== total) {
    throw new ApiError(422, 'Commission plus driver payout must equal the total fare', { total, commission, payout }, 'INVALID_SPLIT');
  }

  return { total, commission, payout, secure: parseIsSecure(body.is_secure ?? body.isSecure) };
};

/** Same up-front check as a secure publish, so the app can offer Top-up / Unsecure. */
const assertCanFundSecureSplit = async (driver, split) => {
  if (!split?.secure) return;
  const wallet = await getWalletSnapshot(driver);
  if (wallet.available < split.payout) {
    throw new ApiError(
      402,
      `You need ₹${split.payout} available to assign this ride securely (you have ₹${wallet.available})`,
      { required: split.payout, available: wallet.available },
      'INSUFFICIENT_WALLET_FOR_PUBLISH',
    );
  }
};

/**
 * Contact assignment: driver claim, ride update, split and (when secure) both
 * escrow holds commit together or not at all — a failed hold must not leave the
 * contact assigned to a ride with nothing frozen behind it.
 */
const applyContactAssignment = async ({ ride, target, byDriverId, scheduledForLater, split, vehicle = null }) => {
  const session = await mongoose.startSession();
  try {
    session.startTransaction();

    if (!scheduledForLater) {
      const claimed = await Driver.findOneAndUpdate(
        { _id: target._id, isOnRide: false },
        { $set: { isOnRide: true } },
        { session },
      );
      if (!claimed) {
        await session.abortTransaction();
        return { updated: null, reason: 'DRIVER_BUSY' };
      }
    }

    const assignedAt = new Date();
    const updated = await Ride.findOneAndUpdate(
      { _id: ride._id, driverId: null, status: RIDE_STATUS.SEARCHING, 'escrow.state': { $in: ['none', null] } },
      {
        $set: {
          driverId: target._id,
          status: RIDE_STATUS.ACCEPTED,
          liveStatus: RIDE_LIVE_STATUS.ACCEPTED,
          acceptedAt: assignedAt,
          fare: split.total,
          ...(split.secure ? {} : { paymentMethod: 'cash' }),
          'assignment.mode': 'direct_assign',
          'assignment.target_type': 'contact',
          'assignment.assigned_by_driver_id': byDriverId,
          'assignment.assigned_at': assignedAt,
          'assignment.acknowledged_at': null,
          ...rideVehicleSetFields(vehicle),
          'publish.total_fare': split.total,
          'publish.owner_commission': split.commission,
          'publish.driver_payout': split.payout,
          'publish.is_secure': split.secure,
          'publish.taken_by_driver_id': target._id,
          'publish.taken_at': assignedAt,
          'reminders.pickup_sent_at': null,
          'reminders.owner_pickup_sent_at': null,
          'reminders.unacknowledged_sent_at': null,
        },
        $push: {
          'assignment.history': { driver_id: target._id, action: 'assigned', by_driver_id: byDriverId, at: assignedAt },
        },
      },
      { new: true, session },
    );

    if (!updated) {
      await session.abortTransaction();
      return { updated: null, reason: 'RIDE_NOT_OPEN' };
    }

    if (split.secure) {
      try {
        await holdForPublishedRide({ ride: updated, session });
      } catch (error) {
        // The acceptor-side error carries the contact's own wallet balance;
        // the assigner must not see that.
        if (error?.code === 'INSUFFICIENT_WALLET') {
          throw new ApiError(
            402,
            "That driver doesn't have enough wallet balance to take this ride securely. Assign it as unsecure instead.",
            null,
            'CONTACT_INSUFFICIENT_WALLET',
          );
        }
        throw error;
      }
    }

    await session.commitTransaction();
    return { updated: await Ride.findById(updated._id), reason: null };
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }
};

/**
 * Undoing a contact assignment (unassign, reassign, the contact declining)
 * wipes the split so the ride can be assigned or published afresh. These are
 * the `$set` fields to merge into the guarded ride update.
 */
const contactSplitResetFields = (ride) => ({
  'assignment.target_type': null,
  ...(ride.assignment?.target_type === 'contact'
    ? {
        'publish.total_fare': 0,
        'publish.owner_commission': 0,
        'publish.driver_payout': 0,
        'publish.is_secure': true,
        'publish.taken_by_driver_id': null,
        'publish.taken_at': null,
      }
    : {}),
});

/**
 * Gives back a held escrow *after* the ride update that removed the driver has
 * succeeded — releasing first would unfreeze the money even when that update
 * loses a race and the driver stays on the ride. The escrow is then reset to
 * `none` so a later assign/publish can hold again.
 */
const releaseEscrowAfterUnassign = async (ride, { penaltyFrom = null, reason = 'assignment_removed' } = {}) => {
  if (ride.escrow?.state !== 'held') return;
  const result = await releasePublishedRide({ rideId: ride._id, reason, penaltyFrom });
  if (!result?.released) return;
  await Ride.updateOne(
    { _id: ride._id, 'escrow.state': 'released', driverId: null },
    {
      $set: {
        'escrow.state': 'none',
        'escrow.publisher_driver_id': null,
        'escrow.acceptor_driver_id': null,
        'escrow.publisher_hold': 0,
        'escrow.acceptor_hold': 0,
      },
    },
  );
};

/**
 * Every Prime driver operates under an organisation, because that is the name
 * the customer sees ("Ram Travels"). Reuses the `Owner` record they already
 * have — from the self-drive owner flow, say — rather than creating a second
 * identity for the same person.
 */
export const ensureOrganizationForPrime = async (driverOrId, { companyName = '' } = {}) => {
  const driver =
    typeof driverOrId === 'object' && driverOrId?.save
      ? driverOrId
      : await Driver.findById(driverOrId);

  if (!driver) throw new ApiError(404, 'Driver not found', null, 'DRIVER_NOT_FOUND');
  if (driver.owner_id) {
    const existing = await Owner.findById(driver.owner_id);
    if (existing) return existing;
  }

  // An owner account may already exist for this phone (created through the
  // owner portal); adopting it avoids a duplicate-key failure on `mobile`.
  const adopted = await Owner.findOne({ mobile: driver.phone });
  if (adopted) {
    driver.owner_id = adopted._id;
    driver.is_self_drive_owner = true;
    await driver.save();
    return adopted;
  }

  const serviceLocationId =
    driver.service_location_id || (await ServiceLocation.findOne({ active: true }).select('_id').lean())?._id || null;

  const owner = await Owner.create({
    company_name: String(companyName || '').trim() || `${driver.name} Travels`,
    owner_name: driver.name,
    name: driver.name,
    mobile: driver.phone,
    email: `driver-${driver._id}@gokab.local`,
    service_location_id: serviceLocationId,
    transport_type: 'taxi',
    approve: true,
    active: true,
  });

  driver.owner_id = owner._id;
  driver.is_self_drive_owner = true;
  await driver.save();

  return owner;
};

export const updateOrganization = async ({ driverId, companyName }) => {
  const owner = await ensureOrganizationForPrime(driverId, { companyName });

  if (companyName !== undefined) {
    const name = String(companyName || '').trim();
    if (!name) throw new ApiError(422, 'Organisation name cannot be empty', null, 'INVALID_ORG_NAME');
    owner.company_name = name;
  }

  await owner.save();

  return {
    id: String(owner._id),
    company_name: owner.company_name,
    // Same value as company_name, under the key the app sends it with.
    name: owner.company_name,
    owner_name: owner.owner_name || owner.name,
  };
};

export const serializeNetworkRide = (
  ride,
  { assignedDriver = null, assignedBy = null, publisher = null, applicants = null, vehicleWarnings = null } = {},
) => ({
  id: String(ride._id),
  status: ride.status,
  liveStatus: ride.liveStatus,
  origin: ride.origin,
  customer: {
    name: ride.offline_customer?.name || '',
    phone: ride.offline_customer?.phone || '',
    is_app_user: Boolean(ride.userId),
    user_id: ride.userId ? String(ride.userId) : null,
  },
  pickup: {
    address: ride.pickupAddress || '',
    coordinates: ride.pickupLocation?.coordinates || [],
  },
  drop: {
    address: ride.dropAddress || '',
    coordinates: ride.dropLocation?.coordinates || [],
  },
  fare: ride.fare,
  paymentMethod: ride.paymentMethod,
  scheduledAt: ride.scheduledAt,
  serviceType: ride.serviceType,
  notes: ride.network_notes || '',
  // Never expose the pickup OTP on a list endpoint — it is the customer's proof
  // that the right driver turned up.
  otp_masked: ride.otp ? '****' : '',
  assignment: {
    mode: ride.assignment?.mode || 'dispatch',
    // self | fleet | contact for a direct assign, else null.
    target_type: ride.assignment?.target_type || null,
    assigned_at: ride.assignment?.assigned_at || null,
    // Always present as a key (null until confirmed): the app only offers the
    // Confirm button when the key exists at all.
    acknowledged_at: ride.assignment?.acknowledged_at || null,
    assigned_by: ride.assignment?.mode === 'direct_assign' ? assignedBy || null : null,
    driver: assignedDriver
      ? {
          id: String(assignedDriver._id),
          name: assignedDriver.name,
          phone: assignedDriver.phone,
          vehicleNumber: resolveRideVehicle(ride, assignedDriver)?.number || assignedDriver.vehicleNumber || '',
          isOnline: Boolean(assignedDriver.isOnline),
          isOnRide: Boolean(assignedDriver.isOnRide),
        }
      : null,
  },
  // The vehicle this ride runs with: the one chosen at assign time, else the
  // assigned driver's own. Null while nobody is assigned.
  vehicle: resolveRideVehicle(ride, assignedDriver),
  ...(vehicleWarnings ? { vehicle_warnings: vehicleWarnings } : {}),
  // Pending requests for a published ride; only filled for the publisher.
  ...(applicants
    ? { applicants_count: applicants.count, requests: applicants.requests }
    : {}),
  publish: {
    status: ride.publish?.status || 'none',
    total_fare: ride.publish?.total_fare || 0,
    owner_commission: ride.publish?.owner_commission || 0,
    driver_payout: ride.publish?.driver_payout || 0,
    is_secure: ride.publish?.is_secure !== false,
    expires_at: ride.publish?.expires_at || null,
    taken_by_driver_id: ride.publish?.taken_by_driver_id
      ? String(ride.publish.taken_by_driver_id)
      : null,
  },
  escrow: {
    state: ride.escrow?.state || 'none',
    publisher_hold: ride.escrow?.publisher_hold || 0,
    acceptor_hold: ride.escrow?.acceptor_hold || 0,
    collected_by: ride.escrow?.collected_by || null,
    // Completed as collected by the platform; both drivers are paid once the
    // rider's online payment is verified.
    awaiting_payment: Boolean(ride.escrow?.awaiting_platform_payment_since),
  },
  // The creating driver's card (images included). Filled on list endpoints;
  // null where the caller didn't load it.
  publisher,
  createdAt: ride.createdAt,
});

/**
 * Books a ride on behalf of a customer who called the driver directly.
 *
 * Dispatch is deliberately *not* started: the whole point is that the creating
 * driver decides who runs it — themselves, one of their own drivers, or the
 * wider network via publish.
 */
export const createDriverRide = async ({ driverId, payload }) => {
  const permissions = await getDriverPermissions(driverId);
  const driver = permissions.driver;

  const customerName = String(payload?.customer?.name || '').trim();
  const customerPhone = String(payload?.customer?.phone || '').trim();
  if (!customerName) {
    throw new ApiError(422, 'Customer name is required', null, 'CUSTOMER_REQUIRED');
  }
  if (!/^\d{10}$/.test(customerPhone)) {
    throw new ApiError(422, 'A valid 10-digit customer phone is required', null, 'CUSTOMER_REQUIRED');
  }

  const pickupCoords = normalizePoint(payload?.pickup?.coordinates, 'pickup.coordinates');
  const dropCoords = normalizePoint(payload?.drop?.coordinates, 'drop.coordinates');

  const fare = Number(payload?.fare);
  if (!Number.isFinite(fare) || fare <= 0) {
    throw new ApiError(422, 'fare must be greater than zero', null, 'INVALID_FARE');
  }

  // A fleet ride must never exist without a driver, so the whole target check
  // runs before anything is written — a rejected assign leaves no ride behind
  // (the Post-to-Network flow never sends this field, so it's unaffected).
  const assignToDriverId = payload?.assign_to_driver_id ?? payload?.assignToDriverId ?? null;
  const assignTarget = assignToDriverId
    ? await validateAssignTarget({
        permissions,
        driverId,
        targetDriverId: assignToDriverId,
        ride: { scheduledAt: payload?.scheduledAt, estimatedDurationMinutes: payload?.estimatedDurationMinutes },
      })
    : null;
  // A contact needs its split checked (and a secure one funded) before the ride exists too.
  const contactSplit = assignTarget?.targetType === 'contact' ? parseContactSplit({ fare, body: payload }) : null;
  if (contactSplit) await assertCanFundSecureSplit(driver, contactSplit);

  // The app has sent a vehicle *label* ("bike") as `vehicleTypeId`; only a real
  // catalogue id may set the ride's type, anything else falls back to the
  // driver's own (a label belongs in `vehicle.type`). Without this every
  // create from that build failed with 400 "vehicleTypeId is invalid".
  const vehicleTypeId = mongoose.isValidObjectId(payload?.vehicleTypeId)
    ? payload.vehicleTypeId
    : driver.vehicleTypeId;

  // The vehicle choice is validated before the ride exists, like the target.
  const vehicleSelection = assignTarget
    ? await resolveVehicleSelection({
        body: payload,
        creatorPermissions: permissions,
        assignee: assignTarget.target,
        ride: { vehicleTypeId },
      })
    : null;

  // If the customer happens to have an app account, link the ride to it so they
  // get in-app tracking instead of an SMS.
  const appUser = await User.findOne({ phone: customerPhone }).select('_id').lean();

  const organization = permissions.can_manage_fleet
    ? await ensureOrganizationForPrime(driver)
    : driver.owner_id
      ? await Owner.findById(driver.owner_id)
      : null;

  const ride = await createRideRecord({
    userId: appUser?._id || null,
    origin: 'driver_created',
    offlineCustomer: appUser ? null : { name: customerName, phone: customerPhone },
    createdByDriverId: driver._id,
    organizationOwnerId: organization?._id || null,
    networkNotes: payload?.notes || '',
    pickupCoords,
    dropCoords,
    pickupAddress: payload?.pickup?.address || '',
    dropAddress: payload?.drop?.address || '',
    fare,
    estimatedDistanceMeters: payload?.estimatedDistanceMeters,
    estimatedDurationMinutes: payload?.estimatedDurationMinutes,
    vehicleTypeId,
    paymentMethod: payload?.paymentMethod || 'cash',
    serviceType: payload?.serviceType || 'ride',
    service_location_id: driver.service_location_id,
    scheduledAt: payload?.scheduledAt,
  });

  // A walk-in customer's name is not part of `createRideRecord`'s rider model,
  // so store it after creation rather than threading it through the promo path.
  if (appUser) {
    await Ride.updateOne(
      { _id: ride._id },
      { $set: { 'offline_customer.name': customerName, 'offline_customer.phone': customerPhone } },
    );
    ride.offline_customer = { name: customerName, phone: customerPhone };
  }

  if (!assignTarget) {
    return serializeNetworkRide(ride);
  }

  // Between validation above and here the target could have been taken by
  // something else entirely (another assign racing this one) — the guarded
  // update is what actually decides, not the earlier check. The ride was
  // never visible to anyone yet, so on that race it's hard-deleted rather
  // than left behind as a cancelled row that would just confuse the owner.
  const { target, scheduledForLater, targetType } = assignTarget;
  let updated = null;
  try {
    ({ updated } = await applyAssignment({
      ride, target, byDriverId: driverId, scheduledForLater, targetType, split: contactSplit,
      vehicle: vehicleSelection?.vehicle || null,
    }));
  } catch (error) {
    // e.g. the contact can't fund their side of a secure split.
    await Ride.deleteOne({ _id: ride._id, driverId: null, status: RIDE_STATUS.SEARCHING });
    throw error;
  }

  if (!updated) {
    await Ride.deleteOne({ _id: ride._id, driverId: null, status: RIDE_STATUS.SEARCHING });
    throw new ApiError(409, 'That driver just became unavailable. Try again.', null, 'DRIVER_BUSY');
  }

  const assignmentContext = await notifyNetworkAssignment(updated);

  return serializeNetworkRide(updated, {
    assignedDriver: target,
    assignedBy: buildAssignedByPayload(assignmentContext),
    vehicleWarnings: vehicleSelection?.warnings || [],
  });
};

const loadOwnedRide = async (rideId, driverId, { session = null } = {}) => {
  const ride = await Ride.findById(toObjectId(rideId, 'rideId')).session(session);
  if (!ride) throw new ApiError(404, 'Ride not found', null, 'RIDE_NOT_FOUND');

  if (String(ride.created_by_driver_id || '') !== String(driverId)) {
    throw new ApiError(403, 'This ride belongs to another driver', null, 'NOT_RIDE_OWNER');
  }

  return ride;
};

/**
 * Hands a ride to the creator themselves, one of the organisation's own drivers,
 * or a saved contact. Self/fleet: no escrow — the fare belongs to the
 * organisation either way. Contact: the body carries a split (driver_payout,
 * optional owner_commission / is_secure) and a secure split is held in escrow
 * exactly like a published ride.
 */
export const assignRide = async ({ driverId, rideId, targetDriverId, body = {}, preValidated = null }) => {
  const permissions = await getDriverPermissions(driverId);
  const ride = await loadOwnedRide(rideId, driverId);

  if (!ASSIGNABLE_STATUSES.has(ride.status) || ride.driverId) {
    throw new ApiError(409, 'This ride already has a driver', null, 'RIDE_NOT_OPEN');
  }
  if (!['none', 'cancelled', 'expired'].includes(ride.publish?.status || 'none')) {
    throw new ApiError(409, 'Unpublish this ride before assigning it', null, 'RIDE_NOT_OPEN');
  }

  const { target, scheduledForLater, targetType } =
    preValidated ||
    (await validateAssignTarget({
      permissions,
      driverId,
      targetDriverId,
      ride,
      excludeRideId: ride._id,
    }));

  const split = targetType === 'contact' ? parseContactSplit({ fare: ride.fare, body }) : null;
  if (split) await assertCanFundSecureSplit(permissions.driver, split);

  const { vehicle, warnings } = await resolveVehicleSelection({
    body,
    creatorPermissions: permissions,
    assignee: target,
    ride,
    excludeRideId: ride._id,
  });

  const { updated, reason } = await applyAssignment({
    ride, target, byDriverId: driverId, scheduledForLater, targetType, split, vehicle,
  });

  if (!updated) {
    if (reason === 'DRIVER_BUSY') {
      throw new ApiError(409, 'That driver just became unavailable. Try again.', null, 'DRIVER_BUSY');
    }
    throw new ApiError(409, 'This ride already has a driver', null, 'RIDE_NOT_OPEN');
  }

  const assignmentContext = await notifyNetworkAssignment(updated);

  return serializeNetworkRide(updated, {
    assignedDriver: target,
    assignedBy: buildAssignedByPayload(assignmentContext),
    vehicleWarnings: warnings,
  });
};

export const unassignRide = async ({ driverId, rideId, reason = '' }) => {
  const ride = await loadOwnedRide(rideId, driverId);

  if (!ride.driverId) {
    throw new ApiError(409, 'This ride has no driver to remove', null, 'RIDE_NOT_OPEN');
  }
  // Once the OTP is in and the trip is running, pulling the driver would strand
  // the customer mid-journey.
  if ([RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.COMPLETED].includes(ride.liveStatus)) {
    throw new ApiError(409, 'The trip has already started', null, 'RIDE_ALREADY_STARTED');
  }
  // A driver who took a published ride from the feed holds their own side of
  // the escrow; the publisher can't simply pull it. A contact assignment was
  // the assigner's own decision, so undoing it just gives both holds back.
  const isContactAssignment = ride.assignment?.target_type === 'contact';
  if (ride.escrow?.state === 'held' && !isContactAssignment) {
    throw new ApiError(
      409,
      'Money is held in escrow for this ride — cancel it instead',
      null,
      'ESCROW_STATE_INVALID',
    );
  }

  const removedDriverId = ride.driverId;
  const now = new Date();
  const unwound = isContactAssignment ? contactSplitResetFields(ride) : {};

  const updated = await Ride.findOneAndUpdate(
    { _id: ride._id, driverId: removedDriverId },
    {
      $set: {
        ...unwound,
        driverId: null,
        status: RIDE_STATUS.SEARCHING,
        liveStatus: RIDE_LIVE_STATUS.SEARCHING,
        acceptedAt: null,
        'assignment.mode': 'dispatch',
        'assignment.assigned_by_driver_id': null,
        'assignment.assigned_at': null,
        'assignment.acknowledged_at': null,
        ...rideVehicleSetFields(null),
        'reminders.pickup_sent_at': null,
        'reminders.owner_pickup_sent_at': null,
        'reminders.unacknowledged_sent_at': null,
      },
      $push: {
        'assignment.history': {
          driver_id: removedDriverId,
          action: 'unassigned',
          by_driver_id: driverId,
          at: now,
          reason: String(reason || '').trim(),
        },
      },
    },
    { new: true },
  );

  if (!updated) {
    throw new ApiError(409, 'This ride changed while you were removing the driver', null, 'RIDE_NOT_OPEN');
  }

  if (isContactAssignment) await releaseEscrowAfterUnassign(ride, { reason: 'contact_unassigned' });
  await releaseDriverIfIdle(removedDriverId);
  await notifyAssignmentRemoved({ ride: updated, removedDriverId, reason });

  return serializeNetworkRide(updated);
};

/**
 * A driver is only "free" once they have no other live ride — clearing the flag
 * unconditionally would mark a driver available while they are mid-trip on a
 * different booking.
 */
const releaseDriverIfIdle = async (driverId) => {
  const stillBusy = await Ride.exists({
    driverId,
    status: { $in: [RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    scheduledAt: null,
  });

  if (!stillBusy) {
    await Driver.updateOne({ _id: driverId }, { $set: { isOnRide: false } });
  }
};

export const reassignRide = async ({ driverId, rideId, targetDriverId, reason = '', body = {} }) => {
  // Everything about the new target is checked before the current driver is
  // removed, so a bad target or split can't leave the ride stranded unassigned.
  const permissions = await getDriverPermissions(driverId);
  const ride = await loadOwnedRide(rideId, driverId);
  const preValidated = await validateAssignTarget({ permissions, driverId, targetDriverId, ride, excludeRideId: ride._id });
  if (preValidated.targetType === 'contact') {
    await assertCanFundSecureSplit(permissions.driver, parseContactSplit({ fare: ride.fare, body }));
  }
  // Same for the vehicle: a bad choice must fail before the driver is removed.
  await resolveVehicleSelection({
    body,
    creatorPermissions: permissions,
    assignee: preValidated.target,
    ride,
    excludeRideId: ride._id,
  });

  await unassignRide({ driverId, rideId, reason: reason || 'Reassigned' });
  return assignRide({ driverId, rideId, targetDriverId, body, preValidated });
};

/**
 * The assigned driver declines the job — a fleet driver, a saved contact, or a
 * driver who took it from the feed. Any escrow goes back first; only backing
 * out of a ride taken from the feed carries the admin's cancellation penalty
 * (same as cancelling it), since that driver chose to take it.
 */
export const rejectAssignment = async ({ driverId, rideId, reason = '' }) => {
  const ride = await Ride.findById(toObjectId(rideId, 'rideId'));
  if (!ride) throw new ApiError(404, 'Ride not found', null, 'RIDE_NOT_FOUND');

  if (String(ride.driverId || '') !== String(driverId)) {
    throw new ApiError(403, 'This ride is not assigned to you', null, 'NOT_RIDE_DRIVER');
  }
  if ([RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.COMPLETED].includes(ride.liveStatus)) {
    throw new ApiError(409, 'The trip has already started', null, 'RIDE_ALREADY_STARTED');
  }

  const tookFromFeed = ride.assignment?.mode === 'published';
  const unwound = contactSplitResetFields(ride);

  const now = new Date();
  const updated = await Ride.findOneAndUpdate(
    { _id: ride._id, driverId },
    {
      $set: {
        ...unwound,
        // Off the feed for good; the publisher can publish or assign it again.
        ...(tookFromFeed ? { 'publish.status': 'cancelled', 'publish.is_published': false, 'publish.taken_by_driver_id': null, 'publish.taken_at': null } : {}),
        driverId: null,
        status: RIDE_STATUS.SEARCHING,
        liveStatus: RIDE_LIVE_STATUS.SEARCHING,
        acceptedAt: null,
        'assignment.mode': 'dispatch',
        'assignment.acknowledged_at': null,
        ...rideVehicleSetFields(null),
        'reminders.pickup_sent_at': null,
        'reminders.owner_pickup_sent_at': null,
        'reminders.unacknowledged_sent_at': null,
      },
      $push: {
        'assignment.history': {
          driver_id: driverId,
          action: 'unassigned',
          by_driver_id: driverId,
          at: now,
          reason: String(reason || '').trim(),
        },
      },
    },
    { new: true },
  );

  if (!updated) {
    throw new ApiError(409, 'This ride changed while you were declining it', null, 'RIDE_NOT_OPEN');
  }

  await releaseEscrowAfterUnassign(ride, {
    reason: 'assignment_declined',
    penaltyFrom: tookFromFeed ? 'acceptor' : null,
  });
  await releaseDriverIfIdle(driverId);
  await notifyAssignmentRejected({ ride: updated, driverId, reason });

  return serializeNetworkRide(updated);
};

const serializeForAssignedDriver = async (ride, driver) => {
  const context = await buildNetworkRideContext(ride);
  return serializeNetworkRide(ride, {
    assignedDriver: driver,
    assignedBy: buildAssignedByPayload(context),
  });
};

/**
 * The assigned fleet driver confirms they will take the job. Idempotent: a
 * repeat confirm returns the ride unchanged and does not notify the owner a
 * second time.
 */
export const acknowledgeAssignment = async ({ driverId, rideId }) => {
  const rideObjectId = toObjectId(rideId, 'rideId');
  const ride = await Ride.findById(rideObjectId);
  if (!ride || ride.origin !== 'driver_created') {
    throw new ApiError(404, 'Ride not found', null, 'RIDE_NOT_FOUND');
  }

  if (String(ride.driverId || '') !== String(driverId)) {
    throw new ApiError(403, 'This ride is not assigned to you', null, 'NOT_RIDE_DRIVER');
  }

  const driver = await Driver.findById(driverId)
    .select('name phone vehicleNumber vehicleMake vehicleModel vehicleType vehicleColor assignedFleetVehicleId isOnline isOnRide')
    .lean();

  if (ride.assignment?.acknowledged_at) {
    return serializeForAssignedDriver(ride, driver);
  }

  const closedLiveStatuses = [
    RIDE_LIVE_STATUS.STARTED,
    RIDE_LIVE_STATUS.COMPLETED,
    RIDE_LIVE_STATUS.CANCELLED,
  ];

  // The guards live in the filter, not in a read-then-write: a confirm racing
  // an unassign/cancel must lose, not resurrect a stale confirmation.
  const updated = await Ride.findOneAndUpdate(
    {
      _id: ride._id,
      driverId,
      status: RIDE_STATUS.ACCEPTED,
      liveStatus: { $nin: closedLiveStatuses },
      'assignment.acknowledged_at': null,
    },
    { $set: { 'assignment.acknowledged_at': new Date() } },
    { new: true },
  );

  if (!updated) {
    // Either a concurrent confirm already landed (fine — same result), or the
    // ride moved on underneath us.
    const current = await Ride.findById(ride._id);
    if (current?.assignment?.acknowledged_at && String(current.driverId || '') === String(driverId)) {
      return serializeForAssignedDriver(current, driver);
    }
    throw new ApiError(409, 'This ride can no longer be confirmed', null, 'RIDE_NOT_OPEN');
  }

  await notifyAssignmentAcknowledged({ ride: updated, driver });

  return serializeForAssignedDriver(updated, driver);
};

export const cancelDriverRide = async ({ driverId, rideId, reason = '' }) => {
  const ride = await loadOwnedRide(rideId, driverId);

  if (ride.status === RIDE_STATUS.COMPLETED) {
    throw new ApiError(409, 'Completed rides cannot be cancelled', null, 'RIDE_ALREADY_COMPLETED');
  }
  if (ride.status === RIDE_STATUS.CANCELLED) {
    return serializeNetworkRide(ride);
  }

  const previousDriverId = ride.driverId;

  // Whatever is frozen for a published ride has to go back before the ride is
  // closed, otherwise both parties keep money locked against a dead booking.
  if (ride.escrow?.state === 'held') {
    const { releasePublishedRide } = await import('./escrowService.js');
    await releasePublishedRide({ rideId: ride._id, reason: 'ride_cancelled' });
  }

  const updated = await Ride.findOneAndUpdate(
    { _id: ride._id, status: { $ne: RIDE_STATUS.COMPLETED } },
    {
      $set: {
        status: RIDE_STATUS.CANCELLED,
        liveStatus: RIDE_LIVE_STATUS.CANCELLED,
        driverId: null,
        'publish.status': ride.publish?.is_published ? 'cancelled' : 'none',
        'publish.is_published': false,
        network_notes: String(reason || ride.network_notes || '').trim(),
      },
    },
    { new: true },
  );

  if (previousDriverId) await releaseDriverIfIdle(previousDriverId);
  await notifyNetworkRideCancelled({ ride: updated, reason });

  // Off the feed, conversations closed, applicants told.
  if (ride.publish?.status === 'open') {
    emitToRoom(getFeedRoom(ride.service_location_id), 'feed:driver:removed', {
      rideId: String(ride._id),
      reason: 'CANCELLED',
    });
  }
  const { closeLeadConversationsForRide } = await import('./feedService.js');
  const { rejectPendingRequestsForRide } = await import('./rideRequestService.js');
  await closeLeadConversationsForRide(ride._id, 'CANCELLED').catch(() => {});
  await rejectPendingRequestsForRide({ ride: updated, reason: 'ride_cancelled' }).catch(() => {});

  return serializeNetworkRide(updated);
};

export const listNetworkRides = async ({ driverId, scope = 'created', status = 'all', page = 1, limit = 20 }) => {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));

  const base =
    scope === 'assigned_to_me'
      ? { driverId, origin: 'driver_created' }
      : { created_by_driver_id: driverId };

  const statusFilters = {
    unassigned: { status: RIDE_STATUS.SEARCHING, driverId: null, 'publish.status': { $ne: 'open' } },
    assigned: { status: RIDE_STATUS.ACCEPTED, driverId: { $ne: null } },
    published: { 'publish.status': 'open' },
    ongoing: { status: RIDE_STATUS.ONGOING },
    completed: { status: RIDE_STATUS.COMPLETED },
    cancelled: { status: RIDE_STATUS.CANCELLED },
  };

  const filter = { ...base, ...(statusFilters[status] || {}) };

  const [rides, total] = await Promise.all([
    Ride.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    Ride.countDocuments(filter),
  ]);

  const driverIds = rides.map((ride) => ride.driverId).filter(Boolean);
  const drivers = driverIds.length
    ? await Driver.find({ _id: { $in: driverIds } })
        .select('name phone vehicleNumber vehicleMake vehicleModel vehicleType vehicleColor assignedFleetVehicleId isOnline isOnRide')
        .lean()
    : [];
  const driverMap = new Map(drivers.map((driver) => [String(driver._id), driver]));

  // Batched the same way as `assignedDriver` above — one query per field set
  // for the whole page, never per ride, so a 20-ride list stays 4 queries
  // instead of 40+.
  const assignerIds = rides
    .map((ride) => ride.assignment?.assigned_by_driver_id || ride.created_by_driver_id)
    .filter(Boolean);
  const creatorIds = rides.map((ride) => ride.created_by_driver_id).filter(Boolean);
  const ownerIds = rides.map((ride) => ride.organization_owner_id).filter(Boolean);
  const identityDriverIds = Array.from(new Set([...assignerIds, ...creatorIds].map(String)));

  const [identityDrivers, owners] = await Promise.all([
    identityDriverIds.length
      ? Driver.find({ _id: { $in: identityDriverIds } }).select(`phone ${PUBLISHER_DRIVER_FIELDS}`).lean()
      : [],
    ownerIds.length
      ? Owner.find({ _id: { $in: ownerIds } }).select('company_name owner_name name').lean()
      : [],
  ]);
  const identityDriverMap = new Map(identityDrivers.map((driver) => [String(driver._id), driver]));
  const ownerMap = new Map(owners.map((owner) => [String(owner._id), owner]));

  // The publisher's own open rides show who asked for them.
  let applicantsByRide = new Map();
  if (scope !== 'assigned_to_me') {
    const { loadApplicantsForRides } = await import('./rideRequestService.js');
    applicantsByRide = await loadApplicantsForRides(
      rides.filter((ride) => ride.publish?.status === 'open'),
      { withRequests: 5 },
    );
  }

  return {
    results: rides.map((ride) => {
      const assignerId = ride.assignment?.assigned_by_driver_id || ride.created_by_driver_id || null;
      const assignedBy = buildAssignedByPayload({
        assignerId,
        assignerDriver: assignerId ? identityDriverMap.get(String(assignerId)) : null,
        organization: ride.organization_owner_id ? ownerMap.get(String(ride.organization_owner_id)) : null,
        creatorDriver: ride.created_by_driver_id ? identityDriverMap.get(String(ride.created_by_driver_id)) : null,
      });

      const item = serializeNetworkRide(ride, {
        assignedDriver: driverMap.get(String(ride.driverId)) || null,
        assignedBy,
        publisher: buildPublisherCard(
          ride.created_by_driver_id ? identityDriverMap.get(String(ride.created_by_driver_id)) : null,
          ride.organization_owner_id ? ownerMap.get(String(ride.organization_owner_id)) : null,
        ),
        applicants:
          scope !== 'assigned_to_me'
            ? applicantsByRide.get(String(ride._id)) || { count: 0, requests: [] }
            : null,
      });
      // "Go to pickup" time, so the publisher's card can say "on the way".
      item.en_route_at = ride.enRouteAt || null;
      // The publisher can read the OTP out to the customer; the driver never gets it here.
      const isPublisher = String(ride.created_by_driver_id || '') === String(driverId);
      if (isPublisher && String(ride.driverId || '') !== String(driverId)) item.otp = ride.otp || '';
      return item;
    }),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

/**
 * Work this driver is committed to but hasn't started: scheduled bookings they
 * accepted, plus every driver-created ride handed to them (fleet assign, feed
 * accept, contact assign) — even an immediate one, since it still waits on
 * them. `/scheduled-rides` is the opposite list: open rides nobody has taken.
 * Soonest first; immediate rides (no scheduledAt) sort to the top.
 */
export const listUpcomingRides = async ({ driverId, page = 1, limit = 20 }) => {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const me = toObjectId(driverId, 'driverId');

  const filter = {
    driverId: me,
    status: RIDE_STATUS.ACCEPTED,
    $or: [{ scheduledAt: { $ne: null } }, { origin: 'driver_created' }],
  };

  const [rides, total] = await Promise.all([
    Ride.find(filter)
      .sort({ scheduledAt: 1, acceptedAt: 1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .populate('userId', 'name phone')
      .lean(),
    Ride.countDocuments(filter),
  ]);

  const assignerIds = rides.map((ride) => ride.assignment?.assigned_by_driver_id || ride.created_by_driver_id).filter(Boolean);
  const creatorIds = rides.map((ride) => ride.created_by_driver_id).filter(Boolean);
  const identityIds = Array.from(new Set([...assignerIds, ...creatorIds].map(String)));
  const ownerIds = rides.map((ride) => ride.organization_owner_id).filter(Boolean);

  const [identityDrivers, owners, me_] = await Promise.all([
    identityIds.length ? Driver.find({ _id: { $in: identityIds } }).select(`phone ${PUBLISHER_DRIVER_FIELDS}`).lean() : [],
    ownerIds.length ? Owner.find({ _id: { $in: ownerIds } }).select('company_name owner_name name').lean() : [],
    Driver.findById(me).select('vehicleNumber vehicleMake vehicleModel vehicleType vehicleColor assignedFleetVehicleId').lean(),
  ]);
  const identityMap = new Map(identityDrivers.map((driver) => [String(driver._id), driver]));
  const ownerMap = new Map(owners.map((owner) => [String(owner._id), owner]));
  const now = Date.now();

  return {
    results: rides.map((ride) => {
      const isNetwork = ride.origin === 'driver_created';
      const assignerId = isNetwork ? ride.assignment?.assigned_by_driver_id || ride.created_by_driver_id || null : null;
      const tookFromFeed = String(ride.publish?.taken_by_driver_id || '') === String(driverId);

      return {
        id: String(ride._id),
        origin: ride.origin,
        source: isNetwork ? 'network' : 'scheduled',
        status: ride.status,
        liveStatus: ride.liveStatus,
        scheduledAt: ride.scheduledAt || null,
        is_overdue: Boolean(ride.scheduledAt && new Date(ride.scheduledAt).getTime() < now),
        serviceType: ride.serviceType,
        pickup: { address: ride.pickupAddress || '', coordinates: ride.pickupLocation?.coordinates || [] },
        drop: { address: ride.dropAddress || '', coordinates: ride.dropLocation?.coordinates || [] },
        fare: ride.fare,
        roundTrip: ride.roundTrip?.isRoundTrip ? { isRoundTrip: true, legType: ride.roundTrip.legType, returnAt: ride.roundTrip.returnAt } : null,
        carpool: ride.carpool?.enabled ? { enabled: true, groupId: ride.carpool.groupId ? String(ride.carpool.groupId) : '', seats: Number(ride.carpool.seats || 1) } : null,
        amount_for_you: tookFromFeed ? Number(ride.publish?.driver_payout || 0) : null,
        paymentMethod: ride.paymentMethod,
        notes: ride.network_notes || '',
        customer: {
          name: ride.userId?.name || ride.offline_customer?.name || '',
          phone: ride.userId?.phone || ride.offline_customer?.phone || '',
        },
        assignment: {
          mode: ride.assignment?.mode || 'dispatch',
          assigned_at: ride.assignment?.assigned_at || null,
          acknowledged_at: ride.assignment?.acknowledged_at || null,
          assigned_by: assignerId
            ? buildAssignedByPayload({
                assignerId,
                assignerDriver: identityMap.get(String(assignerId)),
                organization: ride.organization_owner_id ? ownerMap.get(String(ride.organization_owner_id)) : null,
                creatorDriver: ride.created_by_driver_id ? identityMap.get(String(ride.created_by_driver_id)) : null,
              })
            : null,
        },
        is_secure: isNetwork ? ride.publish?.is_secure !== false : null,
        escrow_state: ride.escrow?.state || 'none',
        // The vehicle to take on this ride (chosen by the owner, else my own).
        vehicle: resolveRideVehicle(ride, me_),
        publisher: isNetwork
          ? buildPublisherCard(
              identityMap.get(String(ride.created_by_driver_id)),
              ride.organization_owner_id ? ownerMap.get(String(ride.organization_owner_id)) : null,
            )
          : null,
      };
    }),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

/** Who in the organisation could take a ride right now. */
export const getFleetAvailability = async (driverId) => {
  const permissions = await getDriverPermissions(driverId);
  const ownerId = permissions.driver.owner_id;

  if (!ownerId) return { results: [], vehicles: [] };

  const drivers = await Driver.find({ owner_id: ownerId, deletedAt: null, approve: true })
    .select('name phone vehicleNumber vehicleType isOnline isOnRide location assignedFleetVehicleId')
    .lean();

  const upcoming = await Ride.aggregate([
    {
      $match: {
        driverId: { $in: drivers.map((driver) => driver._id) },
        status: { $in: [RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
      },
    },
    { $group: { _id: '$driverId', count: { $sum: 1 } } },
  ]);
  const upcomingMap = new Map(upcoming.map((row) => [String(row._id), row.count]));

  // The organisation's vehicles for the "which vehicle" picker, greyed out
  // while one is out on (or booked for) a live ride.
  const fleetVehicles = await FleetVehicle.find({ owner_id: ownerId, active: true })
    .select('car_brand car_model license_plate_number car_color status vehicle_type_id')
    .lean();
  const plates = fleetVehicles.map((vehicle) => String(vehicle.license_plate_number || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase());
  const busyRides = plates.length
    ? await Ride.find({
        'assignment.vehicle.number': { $in: plates },
        status: { $in: [RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
      })
        .select('assignment.vehicle.number scheduledAt status')
        .lean()
    : [];
  const busyByPlate = new Map();
  for (const ride of busyRides) {
    const plate = ride.assignment?.vehicle?.number;
    const entry = busyByPlate.get(plate) || { on_ride: false, booked_until: null };
    if (ride.status === RIDE_STATUS.ONGOING || !ride.scheduledAt) entry.on_ride = true;
    if (ride.scheduledAt && (!entry.booked_until || ride.scheduledAt > entry.booked_until)) {
      entry.booked_until = ride.scheduledAt;
    }
    busyByPlate.set(plate, entry);
  }

  return {
    vehicles: fleetVehicles.map((vehicle, index) => ({
      vehicle_id: String(vehicle._id),
      number: plates[index],
      model: [vehicle.car_brand, vehicle.car_model].filter(Boolean).join(' '),
      color: vehicle.car_color || '',
      status: vehicle.status || 'pending',
      selectable: vehicle.status === 'approved',
      on_ride: busyByPlate.get(plates[index])?.on_ride || false,
      booked_until: busyByPlate.get(plates[index])?.booked_until || null,
    })),
    results: drivers.map((driver) => ({
      driverId: String(driver._id),
      name: driver.name,
      phone: driver.phone,
      isOnline: Boolean(driver.isOnline),
      isOnRide: Boolean(driver.isOnRide),
      vehicle: { number: driver.vehicleNumber || '', type: driver.vehicleType || '' },
      location: driver.location?.coordinates || [],
      activeRides: upcomingMap.get(String(driver._id)) || 0,
    })),
  };
};
