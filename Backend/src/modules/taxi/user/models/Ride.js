import mongoose from 'mongoose';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../../constants/index.js';

const rideMessageSchema = new mongoose.Schema(
  {
    senderRole: {
      type: String,
      enum: ['user', 'driver'],
      required: true,
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    sentAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true },
);

const rideSchema = new mongoose.Schema(
  {
    userId: {
      // A ride a driver books for a walk-in customer has no app account behind
      // it, so the rider is carried in `offline_customer` instead.
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiUser',
      required() {
        return this.origin !== 'driver_created';
      },
      default: null,
    },
    driverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiDriver',
      default: null,
    },
    vehicleTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiVehicle',
      default: null,
    },
    dispatchVehicleTypeIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'TaxiVehicle',
        },
      ],
      default: [],
    },
    vehicleIconType: {
      type: String,
      default: '',
      trim: true,
    },
    // Never a data: URL. The vehicle's own icon is stored as base64 on the
    // vehicle record, and copying it onto the ride made every ride response
    // (polled every 3 seconds by both apps) about 320 KB.
    vehicleIconUrl: {
      type: String,
      default: '',
      trim: true,
      set: (value) => (typeof value === 'string' && value.startsWith('data:') ? '' : value),
      get: (value) => (typeof value === 'string' && value.startsWith('data:') ? '' : value),
    },
    serviceType: {
      type: String,
      enum: ['ride', 'intercity'],
      default: 'ride',
      lowercase: true,
      trim: true,
    },
    // How many stops the rider expects on the way (count only, no addresses).
    stopCount: { type: Number, default: 0, min: 0, max: 3 },
    // Phased dispatch: when the search started and which phase it is in now.
    // null means the ride is not phase-gated (scheduled for later, bidding).
    dispatchStartedAt: { type: Date, default: null },
    tierPhaseIndex: { type: Number, default: null },
    // The request steps this ride is being sent by (requestSteps.js), copied when
    // the search starts so an admin edit never changes a running search. Null =
    // plan phases.
    requestSteps: { type: mongoose.Schema.Types.Mixed, default: null },
    requestStepStartedAt: { type: Date, default: null },
    // Kept on the ride so the feed and a server restart know them.
    requestAskedDriverIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    requestRejectedDriverIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    // Why and by whom the ride was cancelled (rider's pick from the cancel sheet).
    cancellation: {
      by: { type: String, default: '', trim: true },
      reasonId: { type: String, default: '', trim: true },
      reason: { type: String, default: '', trim: true },
      note: { type: String, default: '', trim: true },
      at: { type: Date, default: null },
    },
    intercity: {
      bookingId: {
        type: String,
        default: '',
        trim: true,
      },
      fromCity: {
        type: String,
        default: '',
        trim: true,
      },
      toCity: {
        type: String,
        default: '',
        trim: true,
      },
      tripType: {
        type: String,
        default: '',
        trim: true,
      },
      travelDate: {
        type: String,
        default: '',
        trim: true,
      },
      passengers: {
        type: Number,
        default: 1,
        min: 1,
      },
      distance: {
        type: Number,
        default: 0,
        min: 0,
      },
      vehicleName: {
        type: String,
        default: '',
        trim: true,
      },
    },
    scheduledAt: {
      type: Date,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(RIDE_STATUS),
      default: RIDE_STATUS.SEARCHING,
    },
    liveStatus: {
      type: String,
      enum: Object.values(RIDE_LIVE_STATUS),
      default: RIDE_LIVE_STATUS.SEARCHING,
    },
    pickupLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },
    pickupAddress: {
      type: String,
      default: '',
      trim: true,
    },
    dropLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },
    dropAddress: {
      type: String,
      default: '',
      trim: true,
    },
    fare: {
      type: Number,
      required: true,
      min: 0,
    },
    baseFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    bookingMode: {
      type: String,
      enum: ['normal', 'bidding'],
      default: 'normal',
      lowercase: true,
      trim: true,
    },
    pricingNegotiationMode: {
      type: String,
      enum: ['none', 'driver_bid', 'user_increment_only'],
      default: 'none',
      lowercase: true,
      trim: true,
    },
    biddingStatus: {
      type: String,
      enum: ['none', 'open', 'accepted', 'expired', 'cancelled'],
      default: 'none',
      lowercase: true,
      trim: true,
    },
    bidStepAmount: {
      type: Number,
      default: 10,
      min: 1,
    },
    bidFloorFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    userMaxBidFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    bidCeilingMaxFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    fareIncreaseWaitMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    nextFareIncreaseAt: {
      type: Date,
      default: null,
    },
    acceptedBidId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiRideBid',
      default: null,
    },
    estimatedDistanceMeters: {
      type: Number,
      default: 0,
      min: 0,
    },
    estimatedDurationMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    paymentMethod: {
      type: String,
      enum: ['cash', 'online'],
      default: 'cash',
      lowercase: true,
      trim: true,
    },
    otp: {
      type: String,
      trim: true,
      minlength: 4,
      maxlength: 4,
    },
    driverPaymentCollection: {
      provider: {
        type: String,
        default: '',
        trim: true,
      },
      providerId: {
        type: String,
        default: '',
        trim: true,
      },
      providerOrderId: {
        type: String,
        default: '',
        trim: true,
      },
      providerPaymentId: {
        type: String,
        default: '',
        trim: true,
      },
      providerMode: {
        type: String,
        default: '',
        trim: true,
      },
      source: {
        type: String,
        default: '',
        trim: true,
      },
      status: {
        type: String,
        enum: ['pending', 'created', 'active', 'issued', 'closed', 'paid', 'captured', 'completed', 'expired', 'cancelled', 'failed'],
        default: 'pending',
      },
      amount: {
        type: Number,
        default: 0,
        min: 0,
      },
      currency: {
        type: String,
        default: 'INR',
        trim: true,
      },
      linkUrl: {
        type: String,
        default: '',
        trim: true,
      },
      paidAt: {
        type: Date,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    subscriptionUsage: {
      covered: {
        type: Boolean,
        default: false,
      },
      subscriptionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiUserSubscription',
        default: null,
      },
      planId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiSubscriptionPlan',
        default: null,
      },
      planName: {
        type: String,
        default: '',
        trim: true,
      },
      vehicleTypeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiVehicle',
        default: null,
      },
      benefitType: {
        type: String,
        enum: ['limited', 'unlimited', ''],
        default: '',
      },
      fareCovered: {
        type: Number,
        default: 0,
        min: 0,
      },
      ridesUsedBefore: {
        type: Number,
        default: 0,
        min: 0,
      },
      ridesRemainingBefore: {
        type: Number,
        default: null,
        min: 0,
      },
      ridesUsedAfter: {
        type: Number,
        default: null,
        min: 0,
      },
      ridesRemainingAfter: {
        type: Number,
        default: null,
        min: 0,
      },
    },
    service_location_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiServiceLocation',
      default: null,
    },
    transport_type: {
      type: String,
      enum: ['taxi', 'delivery', 'intercity', 'all'],
      default: 'taxi',
      trim: true,
    },
    pricingSnapshot: {
      setPriceId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiSetPrice',
        default: null,
      },
      admin_commission_type_from_driver: {
        type: Number,
        default: 1,
      },
      admin_commission_from_driver: {
        type: Number,
        default: 0,
      },
      waiting_charge: {
        type: Number,
        default: 0,
        min: 0,
      },
      free_waiting_before: {
        type: Number,
        default: 0,
        min: 0,
      },
      free_waiting_after: {
        type: Number,
        default: 0,
        min: 0,
      },
      allowed_payment_methods: {
        type: [String],
        default: ['cash', 'online'],
      },
      resolvedAt: {
        type: Date,
        default: null,
      },
    },
    commissionAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    driverEarnings: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletSettledAt: {
      type: Date,
      default: null,
    },
    promo: {
      code: {
        type: String,
        default: '',
        trim: true,
        uppercase: true,
      },
      promo_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiPromoCode',
        default: null,
      },
      discount_amount: {
        type: Number,
        default: 0,
        min: 0,
      },
      fare_before_discount: {
        type: Number,
        default: 0,
        min: 0,
      },
      fare_after_discount: {
        type: Number,
        default: 0,
        min: 0,
      },
      service_location_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiServiceLocation',
        default: null,
      },
      transport_type: {
        type: String,
        enum: ['taxi', 'delivery', 'intercity', 'all'],
        default: 'taxi',
        trim: true,
      },
      applied_at: {
        type: Date,
        default: null,
      },
    },
    lastDriverLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        default: undefined,
      },
      heading: {
        type: Number,
        default: null,
      },
      speed: {
        type: Number,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    messages: {
      type: [rideMessageSchema],
      default: [],
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    arrivedAt: {
      type: Date,
      default: null,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    feedback: {
      rating: {
        type: Number,
        default: null,
        min: 1,
        max: 5,
      },
      comment: {
        type: String,
        default: '',
        trim: true,
        maxlength: 500,
      },
      tipAmount: {
        type: Number,
        default: 0,
        min: 0,
      },
      tipPaymentId: {
        type: String,
        default: '',
        trim: true,
      },
      tipOrderId: {
        type: String,
        default: '',
        trim: true,
      },
      tipPaidAt: {
        type: Date,
        default: null,
      },
      submittedAt: {
        type: Date,
        default: null,
      },
    },
    // The driver's rating of the rider (a separate, one-way rating in the
    // other direction from `feedback`, which is the rider rating the driver).
    riderFeedback: {
      rating: {
        type: Number,
        default: null,
        min: 1,
        max: 5,
      },
      comment: {
        type: String,
        default: '',
        trim: true,
        maxlength: 500,
      },
      tags: {
        type: [String],
        default: [],
      },
      submittedAt: {
        type: Date,
        default: null,
      },
    },
    // Round trip: the outbound leg carries the return time; the return leg is a
    // separate scheduled ride for the same driver and rider.
    roundTrip: {
      isRoundTrip: { type: Boolean, default: false },
      legType: { type: String, enum: ['', 'outbound', 'return'], default: '' },
      returnAt: { type: Date, default: null },
      returnRideId: { type: mongoose.Schema.Types.ObjectId, ref: 'Ride', default: null },
      parentRideId: { type: mongoose.Schema.Types.ObjectId, ref: 'Ride', default: null },
      reminder30At: { type: Date, default: null },
      reminder10At: { type: Date, default: null },
      lateAlertAt: { type: Date, default: null },
      waitingMinutes: { type: Number, default: 0 },
      waitingCharge: { type: Number, default: 0 },
      // Set when the driver cancels the return leg: half of the round trip fare goes back to the rider.
      refundAmount: { type: Number, default: 0 },
      // Where the way back starts and ends when the rider chose places of their own.
      // Empty means the onward route reversed. Coordinates are [lng, lat].
      returnPickupAddress: { type: String, default: '' },
      returnPickupCoordinates: { type: [Number], default: undefined },
      returnDropAddress: { type: String, default: '' },
      returnDropCoordinates: { type: [Number], default: undefined },
    },
    // The driver tapped "Go to pickup": from here the publisher sees their live location.
    enRouteAt: { type: Date, default: null },
    // Public tracking link for a customer who has no app (see networkTripService).
    tracking: {
      token: { type: String, default: null, index: true, sparse: true },
      lostAlertedAt: { type: Date, default: null },
    },
    // Airport / railway carpool: riders sharing one cab to the same station.
    carpool: {
      enabled: { type: Boolean, default: false },
      groupId: { type: mongoose.Schema.Types.ObjectId, ref: 'CarpoolGroup', default: null, index: true },
      role: { type: String, enum: ['', 'lead', 'member'], default: '' },
      kind: { type: String, enum: ['', 'airport', 'railway'], default: '' },
      // How many seats this rider takes (their passengers).
      seats: { type: Number, default: 1, min: 1 },
      // What the whole cab would have cost; `fare` is this rider's seat.
      fullFare: { type: Number, default: 0 },
      stationName: { type: String, default: '' },
      stationCoordinates: { type: [Number], default: undefined },
      // Joined a cab a driver already has: waits for the driver's yes.
      pendingApproval: { type: Boolean, default: false },
      pendingUntil: { type: Date, default: null },
    },
    bookingPreferences: {
      tripType: {
        type: String,
        enum: ['ONE_WAY', 'ROUND_TRIP'],
        default: 'ONE_WAY',
      },
      pickupDate: {
        type: String,
        default: '',
      },
      pickupTime: {
        type: String,
        default: '',
      },
      passengers: {
        type: Number,
        default: 1,
      },
      luggage: {
        type: Boolean,
        default: false,
      },
      // How many bags the rider is bringing (0 = none).
      luggageCount: {
        type: Number,
        default: 0,
        min: 0,
      },
      pooling: {
        type: Boolean,
        default: false,
      },
      preferredLanguages: {
        type: [String],
        default: [],
      },
      driverPreferences: {
        type: [String],
        default: [],
      },
    },

    // ---------------------------------------------------------------------
    // Driver network
    // ---------------------------------------------------------------------
    // Driver-created rides stay in this same collection so that OTP, lifecycle,
    // sockets, history, ratings and admin reporting keep working unchanged;
    // `origin` is what separates them from app bookings.
    origin: {
      type: String,
      enum: ['customer_app', 'driver_created'],
      default: 'customer_app',
      index: true,
    },
    offline_customer: {
      name: {
        type: String,
        default: '',
        trim: true,
      },
      phone: {
        type: String,
        default: '',
        trim: true,
      },
    },
    created_by_driver_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiDriver',
      default: null,
      index: true,
    },
    organization_owner_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiOwner',
      default: null,
      index: true,
    },
    network_notes: {
      type: String,
      default: '',
      trim: true,
    },
    assignment: {
      mode: {
        type: String,
        enum: ['dispatch', 'direct_assign', 'published', 'feed_accept'],
        default: 'dispatch',
      },
      assigned_by_driver_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiDriver',
        default: null,
      },
      // For a direct assign: who the ride went to relative to the assigner.
      // `contact` assignments carry a split in `publish` and may hold escrow.
      target_type: {
        type: String,
        enum: ['self', 'fleet', 'contact', null],
        default: null,
      },
      assigned_at: {
        type: Date,
        default: null,
      },
      // Set when the assigned fleet driver confirms the job. Reset to null on
      // every assign, reassign and unassign — a confirmation belongs to one
      // driver's hold on the ride, not to the ride.
      acknowledged_at: {
        type: Date,
        default: null,
      },
      // When the customer was told who their driver is (push / SMS with the OTP).
      // null = held until the assigned driver confirms; until then the customer's
      // app hides the driver and OTP. No default on purpose: rides from before
      // this field existed read as undefined and are shown as they always were.
      customer_confirmed_at: {
        type: Date,
      },
      // The vehicle this ride runs with, chosen when it is assigned (the
      // driver's own, one of the organisation's fleet vehicles, or a custom
      // one). A per-ride copy: the driver's profile is never changed, and the
      // copy survives the fleet vehicle being edited or deleted later. Empty
      // (number '') means "use the driver's current vehicle".
      vehicle: {
        source: {
          type: String,
          enum: ['driver_default', 'fleet', 'custom', null],
          default: null,
        },
        fleet_vehicle_id: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'TaxiFleetVehicle',
          default: null,
        },
        number: { type: String, default: '', trim: true },
        model: { type: String, default: '', trim: true },
        type: { type: String, default: '', trim: true },
        color: { type: String, default: '', trim: true },
      },
      history: {
        type: [
          {
            driver_id: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiDriver' },
            action: { type: String, enum: ['assigned', 'unassigned', 'reassigned'] },
            by_driver_id: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiDriver' },
            at: { type: Date, default: Date.now },
            reason: { type: String, default: '', trim: true },
          },
        ],
        default: [],
      },
    },
    // Cron bookkeeping so each reminder push goes out exactly once per ride.
    reminders: {
      pickup_sent_at: {
        type: Date,
        default: null,
      },
      owner_pickup_sent_at: {
        type: Date,
        default: null,
      },
      unacknowledged_sent_at: {
        type: Date,
        default: null,
      },
      // Customer scheduled rides: driver 60/30/10 min before, rider 30 min before, late alert.
      customer_60_at: { type: Date, default: null },
      customer_30_at: { type: Date, default: null },
      customer_10_at: { type: Date, default: null },
      customer_rider_at: { type: Date, default: null },
      customer_late_at: { type: Date, default: null },
    },
    publish: {
      is_published: {
        type: Boolean,
        default: false,
        index: true,
      },
      published_at: {
        type: Date,
        default: null,
      },
      expires_at: {
        type: Date,
        default: null,
        index: true,
      },
      total_fare: {
        type: Number,
        default: 0,
        min: 0,
      },
      owner_commission: {
        type: Number,
        default: 0,
        min: 0,
      },
      driver_payout: {
        type: Number,
        default: 0,
        min: 0,
      },
      // Tiered alerts: the last phase whose plans were alerted, and who got the alert.
      alerted_phase: { type: Number, default: -1 },
      alerted_driver_ids: { type: [mongoose.Schema.Types.ObjectId], default: [] },
      // Request steps for a published ride: the steps, the one it is in, since when.
      request_steps: { type: mongoose.Schema.Types.Mixed, default: null },
      step_index: { type: Number, default: -1 },
      step_started_at: { type: Date, default: null },
      // Secure (default): both sides' shares are frozen in escrow at accept and
      // settled through the wallets. Unsecure: no wallet check, no hold, cash
      // only — the two drivers settle the split between themselves offline.
      is_secure: {
        type: Boolean,
        default: true,
      },
      // "Report" on an unsecure ride: opens a support ticket, moves no money.
      reports: {
        type: [
          {
            driver_id: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiDriver' },
            ticket_code: { type: String, default: '' },
            reason: { type: String, default: '', trim: true },
            at: { type: Date, default: Date.now },
          },
        ],
        default: [],
      },
      status: {
        type: String,
        enum: ['none', 'open', 'taken', 'closed', 'cancelled', 'expired'],
        default: 'none',
        index: true,
      },
      taken_by_driver_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiDriver',
        default: null,
      },
      taken_at: {
        type: Date,
        default: null,
      },
    },
    escrow: {
      state: {
        type: String,
        enum: ['none', 'held', 'settled', 'released', 'disputed'],
        default: 'none',
      },
      publisher_driver_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiDriver',
        default: null,
      },
      acceptor_driver_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiDriver',
        default: null,
      },
      // Publisher freezes the driver's payout; acceptor freezes the publisher's
      // commission. Whoever ends up holding the cash pays the other one out.
      publisher_hold: {
        type: Number,
        default: 0,
      },
      acceptor_hold: {
        type: Number,
        default: 0,
      },
      collected_by: {
        type: String,
        enum: ['publisher', 'driver', 'platform', null],
        default: null,
      },
      collected_confirmed_by: {
        type: String,
        enum: ['driver', 'publisher', 'admin', 'system', null],
        default: null,
      },
      // Set when the ride was completed as collected by the platform: the
      // escrow stays held until a verified online payment for this ride
      // arrives (rider app payment or the driver's payment QR), and only then
      // settles. Cleared on settlement.
      awaiting_platform_payment_since: {
        type: Date,
        default: null,
      },
      dispute_until: {
        type: Date,
        default: null,
      },
      settled_at: {
        type: Date,
        default: null,
      },
      released_at: {
        type: Date,
        default: null,
      },
      hold_txn_ids: {
        type: [mongoose.Schema.Types.ObjectId],
        default: [],
      },
      settle_txn_ids: {
        type: [mongoose.Schema.Types.ObjectId],
        default: [],
      },
    },
    // Charged when a driver whose tier has a fee takes a customer lead straight
    // from the feed.
    feed_fee: {
      amount: {
        type: Number,
        default: 0,
      },
      charged_driver_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiDriver',
        default: null,
      },
      txn_id: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
      },
    },
  },
  {
    timestamps: true,
    toJSON: {
      // Rides saved before the setter above still carry the base64 icon.
      transform: (_doc, ret) => {
        if (typeof ret.vehicleIconUrl === 'string' && ret.vehicleIconUrl.startsWith('data:')) {
          ret.vehicleIconUrl = '';
        }
        return ret;
      },
    },
  },
);

rideSchema.index({ userId: 1, createdAt: -1 });
rideSchema.index({ driverId: 1, createdAt: -1 });
rideSchema.index({ origin: 1, 'publish.status': 1, service_location_id: 1, createdAt: -1 });
rideSchema.index({ status: 1, driverId: 1, service_location_id: 1, createdAt: -1 });
rideSchema.index({ organization_owner_id: 1, status: 1 });
rideSchema.index({ created_by_driver_id: 1, status: 1, createdAt: -1 });
// "All Rides" list: created-by queries sorted by time without a status
// equality, and the per-vehicle busy check.
rideSchema.index({ created_by_driver_id: 1, createdAt: -1 });
rideSchema.index({ driverId: 1, status: 1, createdAt: -1 });
rideSchema.index({ 'assignment.vehicle.number': 1, status: 1 }, { partialFilterExpression: { 'assignment.vehicle.number': { $type: 'string', $gt: '' } } });

export const Ride = mongoose.models.TaxiRide || mongoose.model('TaxiRide', rideSchema);
