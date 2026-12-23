import { auth, db } from '../platform/firebase-init.js';
import { createRideMapSurface, fetchRoadRouteDetails, warmGoogleMaps } from '../map/map-core.js';
import { acquireWakeLock, releaseWakeLock } from '../platform/wake-lock.js';
import { startDriverTracking, updateDriverTrackingState, stopDriverTracking, openGoogleMapsNavigation, isBatteryOptimizationIgnored, requestIgnoreBatteryOptimizations } from '../platform/geolocation.js';
import { shouldShowDriverLocationDisclosure, showDriverLocationDisclosureModal } from './driver-location-disclosure.js';
import { showAlert, showConfirm } from '../shared/dialog.js';
import { showPageLoader, hidePageLoader, hideInitialLoader } from '../shared/loading.js';
import { waitForAuth, getAuthToken, authFetch } from '../shared/auth.js';
import { t } from '../shared/i18n.js';
import {
    registerDriverPushToken,
    startRideRequestRing,
    stopRideRequestRing
} from '../shared/messaging.js';
import {
    collection,
    doc,
    getDoc,
    getDocs,
    onSnapshot,
    query,
    serverTimestamp,
    where
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { renderDriverFareQr } from '../shared/upi-qr-helper.js';
import { paymentReminderManager } from './driver-payment-reminder.js';

const PROFILE_CACHE_KEY = "liphtup_user_profile";
const ACTIVE_RIDE_STATUSES = ["accepted", "arrived", "started", "en_route"];
const ROUTE_RECALC_DISTANCE_METERS = 25;
const ROUTE_RECALC_MIN_INTERVAL_MS = 7000;
const ROUTE_REVEAL_ANIM_MS = 900;
const ROUTE_PROGRESS_COMPLETED_COLOR = "#0b5d2a";
const ROUTE_PROGRESS_REMAINING_COLOR = "#16723a";
const DRIVER_ARRIVAL_THRESHOLD_METERS = 35;
// Mirrors the same outlier-rejection guard used for the passenger's map
// (see map.js) - a single fix that implies faster-than-plausible movement
// is noise (indoor/network-based location drift), not a real teleport.
const DRIVER_MAX_PLAUSIBLE_SPEED_MPS = 28;
const DRIVER_OUTLIER_CONFIRM_RADIUS_METERS = 60;
const LOCATION_WRITE_DISTANCE_METERS = 10;
const LOCATION_WRITE_MIN_INTERVAL_MS = 5000;
const DRIVER_HEADING_MIN_DISTANCE_METERS = 5;
const DRIVER_LOCATION_CACHE_KEY = "liphtup_last_driver_location";
const DEFAULT_DRIVER_LOCATION = Object.freeze({ lat: 24.3124, lng: 92.0135 });
const DRIVER_NAV_MODE_CACHE_KEY = "liphtup_driver_nav_mode";
const DRIVER_IGNORED_RIDES_PREFIX = "liphtup_driver_ignored_requests_";
const NAV_CAMERA_TILT = 0;
const NAV_CAMERA_ZOOM = 16.0;
const DRIVER_MARKER_ANIM_MIN_MS = 300;
const DRIVER_MARKER_ANIM_MAX_MS = 5000;
const DRIVER_MARKER_ANIM_DEFAULT_MS = 600;
const CAMERA_ROTATE_ANIM_MS = 220;
// See the matching comments in js/map.js: these keep the driver's own
// vehicle icon snapped onto the real road route (instead of drifting off
// it from ordinary GPS inaccuracy) and keep its heading matched to the
// route monotonically, so noisy GPS pings on a winding road can't make the
// icon momentarily face backward.
const ROUTE_SNAP_MAX_METERS = 120;
const ROUTE_SNAP_HYSTERESIS_METERS = 160;
const ROUTE_MATCH_BACKWARD_TOLERANCE = 2;
const ROUTE_MATCH_SEARCH_WINDOW = 60;
const ROUTE_DEVIATION_RECALC_MIN_INTERVAL_MS = 6000;

const mapHost = document.getElementById('driver-service-map');
const statusText = document.getElementById('driver-service-status');

function getIgnoredRidesStorageKey() {
    return `${DRIVER_IGNORED_RIDES_PREFIX}${currentUser?.uid || "unknown"}`;
}

function loadIgnoredRideIds() {
    if (!currentUser?.uid) return ignoredRideIds;
    try {
        const raw = localStorage.getItem(getIgnoredRidesStorageKey()) || "[]";
        const parsed = Array.isArray(JSON.parse(raw)) ? JSON.parse(raw) : [];
        ignoredRideIds = parsed;
        return ignoredRideIds;
    } catch {
        return ignoredRideIds;
    }
}

function saveIgnoredRideIds(rideIds) {
    ignoredRideIds = Array.from(new Set(rideIds));
    try {
        localStorage.setItem(getIgnoredRidesStorageKey(), JSON.stringify(ignoredRideIds));
    } catch {
        // Ignore storage failures; this feature is optional.
    }
}
// ==========================================
// 5-MINUTE RIDE REQUEST TIMEOUT & LIFECYCLE
// ==========================================
const RIDE_REQUEST_TTL_MS = 5 * 60 * 1000;
const activeRideRequestTimers = new Map();

function getRideCreatedAtMs(ride = {}) {
    if (ride.createdAt) {
        if (typeof ride.createdAt.toMillis === "function") return ride.createdAt.toMillis();
        if (typeof ride.createdAt.toDate === "function") return ride.createdAt.toDate().getTime();
        if (typeof ride.createdAt === "number") return ride.createdAt;
        if (typeof ride.createdAt.seconds === "number") return ride.createdAt.seconds * 1000;
    }
    if (ride.fare_requested_at) {
        const t = new Date(ride.fare_requested_at).getTime();
        if (!isNaN(t) && t > 0) return t;
    }
    if (ride.requested_at) {
        const t = new Date(ride.requested_at).getTime();
        if (!isNaN(t) && t > 0) return t;
    }
    return Date.now();
}

function getRideRemainingMs(ride = {}) {
    const createdMs = getRideCreatedAtMs(ride);
    const elapsed = Date.now() - createdMs;
    return Math.max(0, RIDE_REQUEST_TTL_MS - elapsed);
}

function formatCountdownTimer(remainingMs) {
    const totalSecs = Math.max(0, Math.floor(remainingMs / 1000));
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function clearRideRequestTimer(rideId) {
    const timer = activeRideRequestTimers.get(rideId);
    if (timer) {
        clearInterval(timer);
        activeRideRequestTimers.delete(rideId);
    }
}

function clearAllRideRequestTimers() {
    activeRideRequestTimers.forEach((timer) => clearInterval(timer));
    activeRideRequestTimers.clear();
}

function removeExpiredRideCard(rideId) {
    clearRideRequestTimer(rideId);
    const card = ridesContainer?.querySelector(`.ride-request-card[data-ride-id="${rideId}"], .driver-service-request-card[data-ride-id="${rideId}"]`);
    if (card) {
        card.classList.add('fade-out');
        setTimeout(() => {
            if (card) card.remove();
            recheckIncomingRequestsCount();
        }, 280);
    } else {
        recheckIncomingRequestsCount();
    }
}

function recheckIncomingRequestsCount() {
    const remainingCards = ridesContainer ? ridesContainer.querySelectorAll('.ride-request-card, .driver-service-request-card').length : 0;
    if (remainingCards === 0) {
        stopRideRequestRing();
        renderNoIncomingRequests();
    }
}

function attachRideCardCountdown(rideId, ride) {
    clearRideRequestTimer(rideId);
    const initialRemaining = getRideRemainingMs(ride);
    if (initialRemaining <= 0) {
        const cardEl = ridesContainer?.querySelector(`.ride-request-card[data-ride-id="${rideId}"], .driver-service-request-card[data-ride-id="${rideId}"]`);
        const isAddon = cardEl?.dataset?.isAddon === "true" || ride.dispatch_mode === "priority_share";
        ignoreRideRequest(rideId, isAddon);
        return;
    }

    const timer = setInterval(() => {
        const remaining = getRideRemainingMs(ride);
        const timerVal = document.getElementById(`srv-timer-val-${rideId}`);
        const timerPill = document.getElementById(`srv-timer-${rideId}`);

        if (remaining <= 0) {
            const cardEl = ridesContainer?.querySelector(`.ride-request-card[data-ride-id="${rideId}"], .driver-service-request-card[data-ride-id="${rideId}"]`);
            const isAddon = cardEl?.dataset?.isAddon === "true" || ride.dispatch_mode === "priority_share";
            ignoreRideRequest(rideId, isAddon);
            return;
        }

        if (timerVal) {
            timerVal.textContent = formatCountdownTimer(remaining);
        }
        const acceptSecs = document.getElementById(`srv-accept-secs-${rideId}`);
        if (acceptSecs) {
            const secs = Math.max(1, Math.ceil(remaining / 1000));
            acceptSecs.textContent = `${secs}s`;
        }
        if (timerPill) {
            timerPill.classList.toggle('is-urgent', remaining <= 60000);
        }
    }, 1000);

    activeRideRequestTimers.set(rideId, timer);
}

function ignoreRideRequest(rideId, isAddon = false) {
    if (!rideId || !currentUser?.uid) return;
    clearRideRequestTimer(rideId);

    const ignored = new Set(loadIgnoredRideIds());
    ignored.add(rideId);
    saveIgnoredRideIds(Array.from(ignored));

    removeExpiredRideCard(rideId);

    rejectRideThroughBackend(rideId, isAddon).catch((error) => {
        console.warn("Could not record ride decline server-side:", error);
    });
}

async function rejectRideThroughBackend(rideId, isAddon = false) {
    const endpoint = isAddon
        ? `/api/share/offers/${encodeURIComponent(rideId)}/decline`
        : `/api/rides/${encodeURIComponent(rideId)}/reject`;
    const response = await authFetch(endpoint, {
        method: "POST"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        throw new Error(data.error || "Could not decline this ride.");
    }
}
const livePill = document.getElementById('driver-service-live-pill');
const routePanel = document.getElementById('driver-route-panel');
const routeLabel = document.getElementById('driver-route-label');
const routePlace = document.getElementById('driver-route-place');
const routeDistance = document.getElementById('driver-route-distance');
const routeDuration = document.getElementById('driver-route-duration');
const routeWarning = document.getElementById('driver-route-warning');
const messagePanel = document.getElementById('driver-map-message');
const messageTitle = document.getElementById('driver-map-message-title');
const messageCopy = document.getElementById('driver-map-message-copy');
const retryButton = document.getElementById('driver-location-retry-btn');
const openConsoleButton = document.getElementById('driver-open-console-btn');
const lifecyclePanel = document.getElementById('driver-service-lifecycle');
const lifecycleDetails = document.getElementById('driver-service-trip-details');
const completeButton = document.getElementById('driver-service-complete-btn');
const cancelButton = document.getElementById('driver-service-cancel-btn');
const paymentModal = document.getElementById('driver-service-payment-view');
const finalFareEl = document.getElementById('driver-service-final-fare');
const upiQrImage = document.getElementById('driver-service-upi-qr-image');
const closePaymentButton = document.getElementById('driver-service-close-payment-btn');
const requestsPanel = document.getElementById('driver-service-requests');
const ridesContainer = document.getElementById('driver-service-rides-list');
const noRidesMsg = document.getElementById('driver-service-no-rides-msg');

let currentUser = null;
let currentRide = null;
let currentRideId = null;
let ignoredRideIds = [];
let currentTarget = null;
let currentTargetKey = "";
let currentRideStatus = "";
let pendingPaymentRideId = null;
let lifecycleGpsText = "GPS locking...";
let driverMarkerAnimationFrame = null;
let lastDriverHeading = null;
let incomingRideUnsubscribe = null;
let acceptRideInProgress = false;
let driverPostRideAvailability = "searching";

function formatFareAmount(value) {
    const amount = Number(value);
    return Number.isFinite(amount) ? `Rs ${Math.round(amount)}` : "Rs 0";
}

function fareAdjustmentMessage(ride, fallback = "") {
    const adjustment = ride?.fare_adjustment;
    if (adjustment?.message) return adjustment.message;
    if (Number.isFinite(Number(ride?.fare))) return `Final fare: ${formatFareAmount(ride.fare)}.`;
    return fallback;
}

function formatDistancePastDestination(km) {
    const meters = Math.round(Number(km) * 1000);
    if (!Number.isFinite(meters) || meters <= 0) return "";
    if (meters < 1000) return `${meters} meters`;
    return `${(meters / 1000).toFixed(meters % 1000 === 0 ? 0 : 1)} km`;
}

function renderFareAdjustmentNote(elementId, ride) {
    const noteEl = document.getElementById(elementId);
    if (!noteEl) return;

    const adjustment = ride?.fare_adjustment;
    const finalFare = formatFareAmount(adjustment?.final_fare ?? ride?.fare);
    const originalFare = Number(adjustment?.original_fare);
    const adjustedFare = Number(adjustment?.final_fare ?? ride?.fare);
    const addedFare = adjustedFare - originalFare;
    let message = "";

    if (adjustment?.reason === "extra_after_drop") {
        const distanceText = formatDistancePastDestination(adjustment.extra_dropoff_distance_km);
        const addedText = Number.isFinite(addedFare) && addedFare > 0
            ? `, an additional ${formatFareAmount(addedFare)} was added`
            : "";
        message = distanceText
            ? `Since the final drop-off was ${distanceText} past the original location${addedText}. Final fare: ${finalFare}.`
            : fareAdjustmentMessage(ride, `Final fare: ${finalFare}.`);
    } else if (adjustment?.reason && adjustment.final_fare !== adjustment.original_fare) {
        message = fareAdjustmentMessage(ride, `Final fare: ${finalFare}.`);
    }

    noteEl.innerText = message;
    noteEl.classList.toggle('d-none', !message);
}

warmGoogleMaps();

const VEHICLE_MARKER_ASSETS = Object.freeze({
    bike: new URL("../../assets/vehicle-markers/bike-marker.png", import.meta.url).href,
    auto: new URL("../../assets/vehicle-markers/auto-marker.png", import.meta.url).href
});

function cacheProfile(profile) {
    const { createdAt, cachedAt, ...cacheableProfile } = profile;
    if (window.LiphtUpNative && typeof window.LiphtUpNative.setUserRole === 'function') {
        window.LiphtUpNative.setUserRole("driver");
    }
    try {
        sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify({
            ...cacheableProfile,
            cachedAt: Date.now()
        }));
    } catch (error) {
        console.warn("Could not cache driver profile:", error);
    }
}

function inferVehicleType(driver = {}) {
    const text = [
        driver.vehicle_type,
        driver.vehicleType,
        driver.vehicle_model,
        driver.vehicleModel,
        driver.vehicleName
    ].filter(Boolean).join(" ").toLowerCase();
    return /auto|rickshaw|tuk/.test(text) ? "auto" : "bike";
}

function getServiceLabel(vehicleType) {
    return vehicleType === "auto" ? "Auto" : "Bike / Scooty";
}

function getDriverRequestVehicleType(driver = {}) {
    const text = [
        driver.vehicle_type,
        driver.vehicleType,
        driver.vehicle_model,
        driver.vehicleModel,
        driver.vehicleName
    ].filter(Boolean).join(" ").toLowerCase();

    if (/auto|rickshaw|tuk/.test(text)) return "auto";
    if (/bike|scooter|scooty|activa|motorcycle/.test(text)) return "bike";
    return "";
}

function getLiveVehicleMarkerIcon() {
    const maps = window.google.maps;
    return {
        url: VEHICLE_MARKER_ASSETS[inferVehicleType(currentUser)],
        scaledSize: new maps.Size(48, 48),
        anchor: new maps.Point(24, 24)
    };
}

function normalizeHeading(value) {
    const heading = Number(value);
    return Number.isFinite(heading) ? ((heading % 360) + 360) % 360 : null;
}

function normalizeDegrees(deg) {
    const d = Number(deg);
    if (!Number.isFinite(d)) return 0;
    return ((d % 360) + 360) % 360;
}
if (typeof window !== "undefined") {
    window.normalizeDegrees = normalizeDegrees;
}

function shortestHeadingDelta(from, to) {
    return ((to - from + 540) % 360) - 180;
}

function smoothHeading(previousHeading, nextHeading, strength = 0.35) {
    const previous = normalizeHeading(previousHeading);
    const next = normalizeHeading(nextHeading);
    if (next == null) return previous;
    if (previous == null) return next;
    return normalizeHeading(previous + shortestHeadingDelta(previous, next) * strength);
}

function calculateBearing(from, to) {
    if (!from || !to) return null;
    const lat1 = Number(from.lat);
    const lng1 = Number(from.lng);
    const lat2 = Number(to.lat);
    const lng2 = Number(to.lng);
    if (!Number.isFinite(lat1) || !Number.isFinite(lng1) || !Number.isFinite(lat2) || !Number.isFinite(lng2)) {
        return null;
    }
    // Reject degenerate zero-distance bearings which falsely yield 0° (Due North)
    if (Math.abs(lat1 - lat2) < 1e-7 && Math.abs(lng1 - lng2) < 1e-7) {
        return null;
    }

    if (window.google?.maps?.geometry?.spherical?.computeHeading) {
        try {
            const p1 = new window.google.maps.LatLng(lat1, lng1);
            const p2 = new window.google.maps.LatLng(lat2, lng2);
            return normalizeHeading(window.google.maps.geometry.spherical.computeHeading(p1, p2));
        } catch (_) {}
    }

    const radLat1 = lat1 * Math.PI / 180;
    const radLat2 = lat2 * Math.PI / 180;
    const deltaLng = (lng2 - lng1) * Math.PI / 180;
    const y = Math.sin(deltaLng) * Math.cos(radLat2);
    const x = Math.cos(radLat1) * Math.sin(radLat2)
        - Math.sin(radLat1) * Math.cos(radLat2) * Math.cos(deltaLng);
    return normalizeHeading(Math.atan2(y, x) * 180 / Math.PI);
}

function encodeSignedValue(value) {
    let sgn_num = value < 0 ? ~(value << 1) : (value << 1);
    let out = "";
    while (sgn_num >= 0x20) {
        out += String.fromCharCode((0x20 | (sgn_num & 0x1f)) + 63);
        sgn_num >>= 5;
    }
    out += String.fromCharCode(sgn_num + 63);
    return out;
}

function encodePolyline(points) {
    if (!Array.isArray(points) || points.length === 0) return "";
    let encoded = "";
    let prevLat = 0;
    let prevLng = 0;

    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        const lat = Math.round((Number(pt.lat) || 0) * 1e5);
        const lng = Math.round((Number(pt.lng) || 0) * 1e5);

        let dLat = lat - prevLat;
        let dLng = lng - prevLng;

        prevLat = lat;
        prevLng = lng;

        encoded += encodeSignedValue(dLat) + encodeSignedValue(dLng);
    }
    return encoded;
}


// See js/map.js for the full rationale: projects `point` onto the segment
// [segStart, segEnd] and returns how far along it (0..1) the closest point
// falls, using a flat-plane approximation that's accurate enough for the
// short segments making up a Google Routes polyline.
function projectRawFractionOntoSegment(point, segStart, segEnd) {
    const lngScale = Math.cos((segStart.lat * Math.PI) / 180) || 1e-9;
    const segLat = segEnd.lat - segStart.lat;
    const segLng = (segEnd.lng - segStart.lng) * lngScale;
    const pointLat = point.lat - segStart.lat;
    const pointLng = (point.lng - segStart.lng) * lngScale;

    const segLengthSq = (segLat * segLat) + (segLng * segLng);
    if (segLengthSq <= 1e-18) return 0;

    return ((pointLat * segLat) + (pointLng * segLng)) / segLengthSq;
}

function projectFractionOntoSegment(point, segStart, segEnd) {
    const raw = projectRawFractionOntoSegment(point, segStart, segEnd);
    return Math.max(0, Math.min(1, raw));
}

// Finds the closest point to `position` on `routePath`, searching only a
// small window around `lastIndex` so GPS jitter on a winding/looping road
// can't match a distant part of the route and flip the heading backward.
// Falls back to a full search the first time or when the window has nothing
// within ROUTE_SNAP_MAX_METERS.
function matchPositionToRoute(position, routePath, lastIndex = -1, vehicleHeading = null, lastFraction = 0) {
    if (!position || !Array.isArray(routePath) || routePath.length < 2) return null;

    const searchFullRange = lastIndex < 0;
    const windowStart = searchFullRange
        ? 0
        : Math.max(0, lastIndex - ROUTE_MATCH_BACKWARD_TOLERANCE);
    const windowEnd = searchFullRange
        ? routePath.length - 2
        : Math.min(routePath.length - 2, lastIndex + ROUTE_MATCH_SEARCH_WINDOW);

    const maxSnapMeters = searchFullRange ? ROUTE_SNAP_MAX_METERS : ROUTE_SNAP_HYSTERESIS_METERS;
    const normalizedVehicleHeading = normalizeHeading(vehicleHeading);
    let best = null;

    const evaluateSeg = (currentBest, i, isWindowSearch, snapLimit = maxSnapMeters) => {
        const segStart = routePath[i];
        const segEnd = routePath[i + 1];
        if (!segStart || !segEnd) return currentBest;
        const rawFraction = projectRawFractionOntoSegment(position, segStart, segEnd);
        let fraction = Math.max(0, Math.min(1, rawFraction));

        // Detect destination overshoot past the last route segment:
        // Do NOT clamp the vehicle to the destination point!
        const nearEndZone = routePath.length <= 4 || lastIndex >= routePath.length - 4;
        if (i === routePath.length - 2 && rawFraction > 1.0 && nearEndZone) {
            const distPastDest = distanceMeters(position, segEnd);
            if (distPastDest > 6 && distPastDest <= 350) {
                return {
                    index: routePath.length - 1,
                    fraction: 1.0,
                    point: position, // REAL position! Continues moving past destination
                    distanceMeters: distPastDest,
                    heading: normalizedVehicleHeading ?? calculateBearing(segStart, segEnd),
                    isPastDestination: true,
                    score: 0
                };
            }
        }

        // Enforce monotonic progress on the same segment when GPS jitter drifts
        // slightly backward (<= 15m) so the vehicle never slides backward at stops.
        if (isWindowSearch && i === lastIndex && Number.isFinite(lastFraction) && fraction < lastFraction) {
            const segLen = distanceMeters(segStart, segEnd);
            const backwardMeters = (lastFraction - fraction) * segLen;
            if (backwardMeters <= 15) {
                fraction = lastFraction;
            }
        }

        const projected = {
            lat: segStart.lat + ((segEnd.lat - segStart.lat) * fraction),
            lng: segStart.lng + ((segEnd.lng - segStart.lng) * fraction)
        };
        const distance = distanceMeters(position, projected);
        if (distance > snapLimit) return currentBest;

        let segHeading = calculateBearing(segStart, segEnd);
        if (segHeading == null && i + 2 < routePath.length) {
            segHeading = calculateBearing(segStart, routePath[i + 2]);
        }

        let score = distance;
        if (isWindowSearch && i < lastIndex) {
            score += (lastIndex - i) * 12;
        }
        if (normalizedVehicleHeading != null && segHeading != null) {
            const angleDiff = Math.abs(shortestHeadingDelta(segHeading, normalizedVehicleHeading));
            if (angleDiff > 110) {
                score += 24;
            } else if (angleDiff > 65) {
                score += 8;
            }
        }

        if (!currentBest || score < currentBest.score) {
            return {
                index: i,
                fraction,
                point: projected,
                distanceMeters: distance,
                heading: segHeading,
                score
            };
        }
        return currentBest;
    };

    for (let i = windowStart; i <= windowEnd; i += 1) {
        best = evaluateSeg(best, i, !searchFullRange, maxSnapMeters);
    }

    if (!best && !searchFullRange) {
        for (let i = 0; i <= routePath.length - 2; i += 1) {
            best = evaluateSeg(best, i, false, ROUTE_SNAP_MAX_METERS);
        }
    }

    if (!best) {
        return null;
    }

    return best;
}

function sphericalInterpolate(from, to, fraction) {
    if (!from || !to) return to || from;
    const t = Math.max(0, Math.min(1, Number(fraction) || 0));
    if (t <= 0) return { lat: from.lat, lng: from.lng };
    if (t >= 1) return { lat: to.lat, lng: to.lng };

    if (window.google?.maps?.geometry?.spherical?.interpolate) {
        try {
            const p1 = new window.google.maps.LatLng(Number(from.lat), Number(from.lng));
            const p2 = new window.google.maps.LatLng(Number(to.lat), Number(to.lng));
            const res = window.google.maps.geometry.spherical.interpolate(p1, p2, t);
            if (res) return { lat: res.lat(), lng: res.lng() };
        } catch (_) {}
    }

    const fromLat = from.lat * Math.PI / 180;
    const fromLng = from.lng * Math.PI / 180;
    const toLat = to.lat * Math.PI / 180;
    const toLng = to.lng * Math.PI / 180;
    const cosFromLat = Math.cos(fromLat);
    const cosToLat = Math.cos(toLat);

    const cosDistance = Math.sin(fromLat) * Math.sin(toLat) +
        cosFromLat * cosToLat * Math.cos(fromLng - toLng);

    const d = Math.acos(Math.max(-1, Math.min(1, cosDistance)));
    if (d < 1e-6) {
        return {
            lat: from.lat + (to.lat - from.lat) * t,
            lng: from.lng + (to.lng - from.lng) * t
        };
    }
    const sinD = Math.sin(d);
    const a = Math.sin((1 - t) * d) / sinD;
    const b = Math.sin(t * d) / sinD;

    const x = a * cosFromLat * Math.cos(fromLng) + b * cosToLat * Math.cos(toLng);
    const y = a * cosFromLat * Math.sin(fromLng) + b * cosToLat * Math.sin(toLng);
    const z = a * Math.sin(fromLat) + b * Math.sin(toLat);

    return {
        lat: Math.atan2(z, Math.sqrt(x * x + y * y)) * 180 / Math.PI,
        lng: Math.atan2(y, x) * 180 / Math.PI
    };
}

function buildRouteAnimationWaypoints(startPosition, targetPosition, routePath, startIndex = -1, targetIndex = -1) {
    if (!Array.isArray(routePath) || routePath.length < 2 || startIndex < 0 || targetIndex < 0) {
        return null;
    }
    if (targetIndex < startIndex || (targetIndex - startIndex) > 80) {
        return null;
    }

    const waypoints = [{
        lat: startPosition.lat,
        lng: startPosition.lng,
        segHeading: calculateBearing(routePath[startIndex], routePath[Math.min(routePath.length - 1, startIndex + 1)])
    }];
    for (let i = startIndex + 1; i <= targetIndex; i += 1) {
        const pt = routePath[i];
        if (pt) {
            const prev = waypoints[waypoints.length - 1];
            if (distanceMeters(prev, pt) >= 1.0) {
                const nextPt = routePath[Math.min(routePath.length - 1, i + 1)];
                waypoints.push({
                    lat: pt.lat,
                    lng: pt.lng,
                    segHeading: calculateBearing(pt, nextPt) ?? prev.segHeading
                });
            }
        }
    }
    const prev = waypoints[waypoints.length - 1];
    if (distanceMeters(prev, targetPosition) >= 0.5) {
        const targetSegHeading = calculateBearing(
            routePath[targetIndex],
            routePath[Math.min(routePath.length - 1, targetIndex + 1)]
        ) ?? prev.segHeading;
        waypoints.push({
            lat: targetPosition.lat,
            lng: targetPosition.lng,
            segHeading: targetSegHeading
        });
    }

    const cumulative = [0];
    let totalDistance = 0;
    for (let i = 0; i < waypoints.length - 1; i += 1) {
        const segDist = distanceMeters(waypoints[i], waypoints[i + 1]);
        totalDistance += segDist;
        cumulative.push(totalDistance);
    }

    if (totalDistance < 0.5) {
        return null;
    }

    return { waypoints, cumulative, totalDistance };
}

function sampleRouteAnimation(routeAnimData, progress) {
    const { waypoints, cumulative, totalDistance } = routeAnimData;
    const targetDist = Math.max(0, Math.min(1, progress)) * totalDistance;

    for (let i = 0; i < cumulative.length - 1; i += 1) {
        const d0 = cumulative[i];
        const d1 = cumulative[i + 1];
        if (targetDist <= d1 || i === cumulative.length - 2) {
            const segDist = d1 - d0;
            const fraction = segDist > 1e-6 ? (targetDist - d0) / segDist : 0;
            const p0 = waypoints[i];
            const p1 = waypoints[i + 1];
            const point = sphericalInterpolate(p0, p1, fraction);
            let heading = p0.segHeading ?? (segDist >= 2.0 ? calculateBearing(p0, p1) : null) ?? p1.segHeading;
            if (heading == null && i + 2 < waypoints.length) {
                heading = calculateBearing(p0, waypoints[i + 2]);
            }
            return { point, heading };
        }
    }
    const last = waypoints[waypoints.length - 1];
    return { point: last, heading: last?.segHeading ?? null };
}

class RotatingVehicleMarker {
    constructor({ map: markerMap, position, title = "", vehicleType = "bike", heading = null, zIndex = 1000, live = false }) {
        this.position = position;
        this.heading = normalizeHeading(heading);
        this.overlay = new window.google.maps.OverlayView();
        this.element = document.createElement("div");
        this.element.className = "rotating-vehicle-marker";
        this.element.classList.toggle("is-live-tracked", Boolean(live));
        this.element.style.cssText = "position:absolute;width:48px;height:48px;pointer-events:auto;will-change:transform;";
        this.element.style.zIndex = String(zIndex);
        this.element.title = title;

        // Glowing pulse ripples
        const ripple1 = document.createElement("div");
        ripple1.className = "driver-vehicle-ripple";
        const ripple2 = document.createElement("div");
        ripple2.className = "driver-vehicle-ripple driver-vehicle-ripple-2";
        this.element.appendChild(ripple1);
        this.element.appendChild(ripple2);

        // 'You are here' wobble speech bubble
        const bubble = document.createElement("div");
        bubble.className = "driver-you-are-here-bubble";
        bubble.textContent = t('services.you_are_here', "You are here");
        this.element.appendChild(bubble);

        // Separate inner wrapper for arrive-bounce/select-pop CSS animations,
        // keeping them off both this.element (JS-driven position translate)
        // and the <img> (JS-driven heading rotation) so transforms never fight.
        this.innerWrap = document.createElement("div");
        this.innerWrap.className = "rotating-vehicle-marker-inner";
        this.image = document.createElement("img");
        this.image.alt = "";
        this.image.draggable = false;
        this.image.style.cssText = "width:48px;height:48px;object-fit:contain;transform-origin:50% 50%;filter:drop-shadow(0 3px 6px rgba(15,23,42,0.35));user-select:none;";
        this.innerWrap.appendChild(this.image);
        this.element.appendChild(this.innerWrap);
        this.setVehicleType(vehicleType);

        this.currentMap = markerMap;
        if (markerMap && typeof markerMap.addListener === "function") {
            this._headingListener = markerMap.addListener("heading_changed", () => {
                this.updateDisplayedRotation();
            });
        }

        this.setHeading(this.heading);
        this.setActiveRide(Boolean(currentRideId));

        this.overlay.onAdd = () => this.overlay.getPanes()?.overlayMouseTarget.appendChild(this.element);
        this.overlay.draw = () => this.draw();
        this.overlay.onRemove = () => {
            if (this._headingListener && typeof window.google?.maps?.event?.removeListener === "function") {
                window.google.maps.event.removeListener(this._headingListener);
                this._headingListener = null;
            }
            this.element.remove();
        };
        this.overlay.setMap(markerMap);
    }

    setActiveRide(active) {
        this.element.classList.toggle("is-active-ride", Boolean(active));
    }

    updateDisplayedRotation() {
        if (this.heading == null || isNaN(this.heading)) return;
        const mapObj = this.currentMap || map;
        const cameraHeading = (mapObj && typeof mapObj.getHeading === "function") ? (mapObj.getHeading() || 0) : 0;
        const displayedAngle = normalizeDegrees(this.heading - cameraHeading);
        if (this.image) {
            this.image.style.transform = `rotate(${displayedAngle}deg)`;
        }
    }

    draw() {
        const projection = this.overlay.getProjection();
        if (!projection || !this.position) return;
        const point = projection.fromLatLngToDivPixel(new window.google.maps.LatLng(this.position.lat, this.position.lng));
        if (!point) return;
        this.element.style.transform = `translate(${point.x - 24}px, ${point.y - 24}px)`;
        this.updateDisplayedRotation();
    }

    getPosition() {
        return new window.google.maps.LatLng(this.position.lat, this.position.lng);
    }

    setPosition(position) {
        this.position = position;
        this.draw();
    }

    setMap(markerMap) {
        if (this.currentMap !== markerMap) {
            if (this._headingListener && typeof window.google?.maps?.event?.removeListener === "function") {
                window.google.maps.event.removeListener(this._headingListener);
                this._headingListener = null;
            }
            this.currentMap = markerMap;
            if (markerMap && typeof markerMap.addListener === "function") {
                this._headingListener = markerMap.addListener("heading_changed", () => {
                    this.updateDisplayedRotation();
                });
            }
        }
        this.overlay.setMap(markerMap);
    }

    setTitle(title = "") {
        this.element.title = title;
    }

    setVehicleType(vehicleType = "bike") {
        this.vehicleType = vehicleType;
        this.image.src = VEHICLE_MARKER_ASSETS[vehicleType] || VEHICLE_MARKER_ASSETS.bike;
    }

    setHeading(heading) {
        const normalized = normalizeHeading(heading);
        if (normalized == null) return;
        this.heading = normalized;
        this.updateDisplayedRotation();
    }

    setLiveTracked(live) {
        this.element.classList.toggle("is-live-tracked", Boolean(live));
    }

    setArriving(arriving) {
        this.innerWrap?.classList.toggle("is-arriving", Boolean(arriving));
    }

    pulseSelect() {
        if (!this.innerWrap) return;
        this.innerWrap.classList.remove("is-selected");
        void this.innerWrap.offsetWidth;
        this.innerWrap.classList.add("is-selected");
        window.clearTimeout(this.selectPulseTimer);
        this.selectPulseTimer = window.setTimeout(() => {
            this.innerWrap?.classList.remove("is-selected");
        }, 450);
    }
}

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function formatRideDistance(value) {
    const distance = Number(value);
    return Number.isFinite(distance) && distance > 0 ? `${distance.toFixed(1)} km` : "Not available";
}

function formatRideDuration(value) {
    const duration = Number(value);
    return Number.isFinite(duration) && duration > 0 ? `${Math.round(duration)} mins` : "Not available";
}

function normalizeRideCoordinates(latValue, lngValue) {
    const lat = Number(latValue);
    const lng = Number(lngValue);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

function getRideDisplayAddress(ride = {}, kind = "pickup") {
    const label = kind === "pickup" ? ride.pickup_name : ride.drop_name;
    const fallback = kind === "pickup" ? "Pickup location unavailable" : "Destination unavailable";
    const candidates = kind === "pickup"
        ? [ride.pickup_display_address, ride.pickup_formatted_address, ride.pickup_landmark, ride.pickup_name]
        : [ride.drop_display_address, ride.drop_formatted_address, ride.drop_full_address, ride.drop_landmark, ride.drop_name];
    const selected = candidates.map((value) => String(value || "").trim()).find(Boolean);
    const coords = kind === "pickup"
        ? normalizeRideCoordinates(ride.pickup_lat, ride.pickup_lng)
        : normalizeRideCoordinates(ride.drop_lat, ride.drop_lng);

    if (coords && (!selected || /^current location$/i.test(selected))) {
        return "Pinned location available - preview on map";
    }

    return selected || label || fallback;
}

function buildMapPreviewUrl(latValue, lngValue) {
    const coords = normalizeRideCoordinates(latValue, lngValue);
    if (!coords) return "";
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${coords.lat},${coords.lng}`)}`;
}

function renderLocationPreviewLink(label, latValue, lngValue) {
    const url = buildMapPreviewUrl(latValue, lngValue);
    if (!url) return "";
    return `<a class="driver-location-preview-btn" href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
}

function setMapStageExpanded(expanded) {
    const mapStage = document.getElementById("driver-map-stage");
    if (mapStage) {
        mapStage.classList.toggle("has-active-trip", Boolean(expanded));
        mapStage.classList.toggle("is-expanded", Boolean(expanded));
    }
}

function updateIncomingRequestsVisibility() {
    if (!requestsPanel) return;
    const hasRide = Boolean(currentRideId) || shareUiVisible;
    if (shareUiVisible) {
        const hasAddonCard = Boolean(ridesContainer?.querySelector('.driver-share-addon-card'));
        requestsPanel.classList.toggle('d-none', !hasAddonCard);
        noRidesMsg?.classList.add('d-none');
        shareRequestsModeActive = true;
    } else {
        requestsPanel.classList.toggle('d-none', hasRide);
        if (shareRequestsModeActive && !hasRide && ridesContainer && !ridesContainer.querySelector('.driver-service-request-card')) {
            renderNoIncomingRequests();
        }
        shareRequestsModeActive = false;
    }
    setMapStageExpanded(hasRide);
}

function renderIncomingRideCard(rideId, ride = {}) {
    const isShare = ride.rideType === "share";
    const isPriorityAddon = ride.dispatch_mode === "priority_share" || Boolean(currentRide?.parentTripId && isShare);
    const passengerPhone = String(ride.passenger_phone || ride.passengerPhone || "").trim();
    const callablePhone = passengerPhone.replace(/[^\d+]/g, "");
    const passengerName = escapeHtml(ride.passenger_name || "Passenger");
    const fareAmount = Math.round(Number(ride.fare) || 0);
    const passCount = ride.passenger_capacity || (ride.vehicle_type === "auto" ? 3 : 1);
    const passLabel = Number(passCount) === 1 ? t('common.passenger', "passenger") : t('driver.passengers_count', "passengers");
    const remainingMs = isPriorityAddon ? Math.min(getRideRemainingMs(ride), 15000) : getRideRemainingMs(ride);
    const detourMin = Math.round(Number(ride.detour_minutes || ride.detourMin || 0));

    let pickupDistText = "";
    if (lastPosition && ride.pickup_lat && ride.pickup_lng) {
        const dM = distanceMeters(lastPosition, { lat: ride.pickup_lat, lng: ride.pickup_lng });
        pickupDistText = dM < 1000 ? `${Math.round(dM)} m away` : `${(dM / 1000).toFixed(1)} km away`;
    } else {
        pickupDistText = formatRideDistance(ride.distance_km);
    }

    const card = document.createElement('div');
    card.className = `ride-request-card card shadow-sm p-3 mb-3 driver-service-request-card ${isShare ? 'driver-share-request-card' : ''} ${isPriorityAddon ? 'driver-share-addon-card' : ''}`;
    card.dataset.rideId = rideId;
    card.dataset.rideType = ride.rideType || "normal";
    card.dataset.isAddon = isPriorityAddon ? "true" : "false";
    card.dataset.fare = String(fareAmount);

    if (isShare && isPriorityAddon) {
        const detourText = detourMin > 0 ? ` • ${t('driver.for_existing_riders', { min: detourMin }, `+${detourMin} min for existing riders`)}` : '';
        const countdownSecs = Math.max(1, Math.ceil(remainingMs / 1000));
        const pickupAddr = escapeHtml(getRideDisplayAddress(ride, "pickup"));
        const dropAddr = escapeHtml(getRideDisplayAddress(ride, "drop"));

        card.innerHTML = `
            <div class="share-req-card-main">
                <div class="share-req-left-group">
                    <div class="share-req-avatar-badge" aria-hidden="true">
                        <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>
                    </div>
                    <div class="share-req-info-col">
                        <div class="share-req-header-row">
                            <h5 class="share-req-title">${t('driver.new_share_ride_request', 'New Share Ride Request')}</h5>
                            <span class="share-req-fare-pill d-md-none">₹${fareAmount}</span>
                        </div>
                        <div class="share-req-subline">
                            <span>${pickupDistText}${detourText}</span>
                            <svg class="share-req-info-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#64748B" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
                        </div>
                        <div class="share-req-route-row">
                            <svg class="share-req-pin-icon" width="14" height="14" viewBox="0 0 24 24" fill="#64748B" aria-hidden="true"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                            <span class="share-req-route-text">${t('driver.pickup_near', { address: pickupAddr }, `Pickup near ${pickupAddr}`)}</span>
                            <svg class="share-req-arrow-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#475569" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                            <svg class="share-req-pin-icon" width="14" height="14" viewBox="0 0 24 24" fill="#DC2626" aria-hidden="true"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                            <span class="share-req-route-text">${dropAddr}</span>
                        </div>
                    </div>
                </div>
                <div class="share-req-right-actions">
                    <span class="share-req-fare-pill d-none d-md-inline-flex">₹${fareAmount}</span>
                    <button class="share-req-decline-btn driver-service-ignore-btn ignore-job-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}" data-is-addon="true">${t('driver.decline', 'Decline')}</button>
                    <button class="share-req-accept-btn driver-service-accept-btn accept-job-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}" data-ride-type="share" data-is-addon="true" data-fare="${fareAmount}">${t('driver.accept', 'Accept')} <span id="srv-accept-secs-${rideId}">${countdownSecs}s</span></button>
                </div>
            </div>
        `;
        return card;
    }

    if (isShare) {
        card.className = "ride-request-card card shadow-sm mb-3 driver-service-request-card driver-first-share-request-card";
        card.dataset.rideId = rideId;
        card.dataset.rideType = "share";
        card.dataset.isAddon = "false";
        card.dataset.fare = String(fareAmount);

        const pickupAddr = escapeHtml(getRideDisplayAddress(ride, "pickup"));
        const dropAddr = escapeHtml(getRideDisplayAddress(ride, "drop"));

        card.innerHTML = `
            <div class="df-share-top-row">
                <div class="df-share-passenger-profile">
                    <div class="df-share-avatar-box">
                        <img src="assets/vehicle-markers/share-auto-card.png" alt="Share Auto" class="df-share-avatar-img">
                    </div>
                    <div class="df-share-name-group">
                        <h5 class="df-share-passenger-name">${passengerName}</h5>
                        <div class="df-share-passenger-pill">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>
                            </svg>
                            <span>${t('driver.share_ride_badge', { count: passCount }, `Share Ride · ${passCount} passengers`)}</span>
                        </div>
                    </div>
                </div>
                <div class="df-share-right-col">
                    <span class="df-share-price-badge">₹${fareAmount}</span>
                    <div class="df-share-timer-pill ${remainingMs <= 60000 ? 'is-urgent' : ''}" id="srv-timer-${rideId}">
                        <span class="df-share-timer-icon">⏳</span>
                        <span>${t('driver.expires_in', 'Expires in')}</span>
                        <strong id="srv-timer-val-${rideId}">${formatCountdownTimer(remainingMs)}</strong>
                    </div>
                    ${callablePhone ? `
                        <a class="df-share-call-btn" href="tel:${callablePhone}" aria-label="${t('driver.call_btn', 'Call')} ${passengerName}">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="#E11D48" aria-hidden="true"><path d="M20.01 15.38c-1.23 0-2.42-.2-3.53-.56a.977.977 0 0 0-1.01.24l-2.2 2.2a15.053 15.053 0 0 1-6.59-6.59l2.2-2.21a.96.96 0 0 0 .25-1.01A11.36 11.36 0 0 1 8.57 3.9c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1 0 9.39 7.61 17 17 17 .55 0 1-.45 1-1v-3.52c0-.55-.45-1-.99-1z"/></svg>
                            <span>${t('driver.call_btn', 'Call')}</span>
                        </a>
                    ` : ''}
                </div>
            </div>

            <div class="df-share-explainer-banner">
                <div class="df-share-explainer-icon">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="#2563EB" aria-hidden="true">
                        <path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>
                    </svg>
                </div>
                <div class="df-share-explainer-text">
                    <div class="df-share-explainer-title">${t('driver.share_ride_req_title', 'This is a Share Ride Request')}</div>
                    <div class="df-share-explainer-sub">${t('driver.share_ride_req_sub', "You'll be sharing this ride with other passenger(s).")}</div>
                </div>
                <button type="button" class="df-share-info-btn js-share-info-modal-btn" aria-label="Information">i</button>
            </div>

            <div class="df-share-route-container">
                <div class="df-share-route-point">
                    <span class="df-share-dot df-dot-green"></span>
                    <div class="df-share-point-text">
                        <strong class="df-share-point-label">${t('driver.from_label', 'From: ')}</strong>
                        <span class="df-share-point-address">${pickupAddr}</span>
                    </div>
                </div>
                <div class="df-share-route-connector"></div>
                <div class="df-share-route-point">
                    <span class="df-share-dot df-dot-red"></span>
                    <div class="df-share-point-text">
                        <strong class="df-share-point-label">${t('driver.to_label', 'To: ')}</strong>
                        <span class="df-share-point-address">${dropAddr}</span>
                    </div>
                </div>
            </div>

            <div class="df-share-previews-row">
                ${renderLocationPreviewLink(t('driver.preview_pickup', 'Preview pickup'), ride.pickup_lat, ride.pickup_lng)}
                ${renderLocationPreviewLink(t('driver.preview_destination', 'Preview destination'), ride.drop_lat, ride.drop_lng)}
            </div>

            <div class="df-share-metrics-footer">
                <div class="df-share-metric-col">
                    <span class="df-share-metric-lbl">${t('history.total_distance', 'Distance')}</span>
                    <strong class="df-share-metric-val">${formatRideDistance(ride.distance_km)}</strong>
                </div>
                <div class="df-share-metric-col text-end">
                    <span class="df-share-metric-lbl">${t('driver.estimated_time', 'Estimated time')}</span>
                    <strong class="df-share-metric-val">${formatRideDuration(ride.duration_minutes)}</strong>
                </div>
            </div>

            <button class="df-share-accept-btn accept-job-btn driver-service-accept-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}" data-ride-type="share" data-fare="${fareAmount}">
                <div class="df-share-accept-main">
                    <span class="df-share-check-icon">✓</span>
                    <span>${t('driver.share_ride_accept_btn', 'Accept Share Ride Request')}</span>
                </div>
                <div class="df-share-accept-sub">${t('driver.share_ride_accept_sub', 'Pick up other rider(s) en route')}</div>
            </button>
            <button class="df-share-ignore-btn ignore-job-btn driver-service-ignore-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}">
                <span>✕</span> ${t('driver.ignore_btn', 'Ignore')}
            </button>
        `;
        return card;
    }

    card.innerHTML = `
        <div class="request-header-row">
            <div class="passenger-name-wrap">
                <h5 class="passenger-name mb-1">${passengerName}</h5>
                <span class="vehicle-capacity-badge">
                    ${isShare ? `<span class="badge bg-success text-white me-1" style="font-size:10px;padding:3px 6px;">SHARE RIDE</span>` : `<span>👤</span>`} ${isShare ? 'Shared Ride' : (ride.service_name || getServiceLabel(ride.vehicle_type))} · ${passCount} ${passLabel}
                </span>
            </div>
            <div class="d-flex flex-column align-items-end gap-1">
                <span class="fare-badge ${isShare ? 'text-success' : ''}">₹${fareAmount}${isShare ? ' (Fixed)' : ''}</span>
                <div class="request-timer-pill ${remainingMs <= 60000 ? 'is-urgent' : ''}" id="srv-timer-${rideId}">
                    <span class="timer-icon">⏳</span>
                    <span class="timer-label">${t('driver.expires_in', "Expires in")}</span>
                    <strong class="timer-val" id="srv-timer-val-${rideId}">${formatCountdownTimer(remainingMs)}</strong>
                </div>
                ${callablePhone ? `
                    <a class="btn-call-passenger mt-1" href="tel:${callablePhone}" aria-label="${t('driver.call_btn', 'Call')} ${passengerName}">
                        <span>📞</span> ${t('driver.call_btn', 'Call')}
                    </a>
                ` : `
                    <button class="btn-call-passenger disabled mt-1" type="button" disabled aria-label="Phone unavailable">
                        <span>📞</span> ${t('driver.call_btn', 'Call')}
                    </button>
                `}
            </div>
        </div>

        <div class="route-display-box my-3">
            <div class="route-step pickup">
                <span class="route-dot green"></span>
                <div class="route-text-group">
                    <span class="route-label">${t('driver.from_label', "From: ")}</span>
                    <span class="route-address">${escapeHtml(getRideDisplayAddress(ride, "pickup"))}</span>
                </div>
            </div>
            <div class="route-step drop">
                <span class="route-dot red"></span>
                <div class="route-text-group">
                    <span class="route-label">${t('driver.to_label', "To: ")}</span>
                    <span class="route-address">${escapeHtml(getRideDisplayAddress(ride, "drop"))}</span>
                </div>
            </div>
        </div>

        <div class="location-preview-row">
            ${renderLocationPreviewLink(t('driver.preview_pickup', "Preview pickup"), ride.pickup_lat, ride.pickup_lng)}
            ${renderLocationPreviewLink(t('driver.preview_destination', "Preview destination"), ride.drop_lat, ride.drop_lng)}
        </div>

        <div class="trip-metrics-card">
            <div class="metric-column">
                <small>${t('history.total_distance', "Distance")}</small>
                <strong>${formatRideDistance(ride.distance_km)}</strong>
            </div>
            <div class="metric-column text-end">
                <small>${t('driver.estimated_time', "Estimated time")}</small>
                <strong>${formatRideDuration(ride.duration_minutes)}</strong>
            </div>
        </div>

        <button class="btn-accept-ride accept-job-btn driver-service-accept-btn" data-id="${rideId}" data-ride-id="${rideId}" data-ride-type="${ride.rideType || 'normal'}" data-fare="${fareAmount}">
            <span>✓</span> ${t('driver.accept_ride_request_btn', "Accept Ride Request")}
        </button>
        <button class="btn-ignore-ride ignore-job-btn driver-service-ignore-btn" data-id="${rideId}" data-ride-id="${rideId}">
            <span>✕</span> ${t('driver.ignore_btn', "Ignore")}
        </button>
    `;

    return card;
}

function renderNoIncomingRequests() {
    ridesContainer.innerHTML = "";
    ridesContainer.appendChild(noRidesMsg);
    noRidesMsg.querySelector('strong').innerText = t('driver.searching_passengers_title', "Searching nearby passengers");
    noRidesMsg.querySelector('p').innerText = t('driver.keep_open_hint', "Keep this page open to receive targeted requests.");
    noRidesMsg.classList.remove('d-none');
}

function startIncomingRideListener() {
    if (!currentUser?.uid || !ridesContainer || !noRidesMsg) return;
    if (incomingRideUnsubscribe) incomingRideUnsubscribe();

    const urlParams = new URLSearchParams(window.location.search);
    let requestedRideId = (urlParams.get("rideId") || "").trim();
    if (!requestedRideId && window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.consumePendingRideId === 'function') {
        requestedRideId = (window.LiphtUpNativeStatus.consumePendingRideId() || "").trim();
    }

    const incomingRideQuery = query(
        collection(db, "rides"),
        where("eligible_driver_ids", "array-contains", currentUser.uid)
    );

    incomingRideUnsubscribe = onSnapshot(incomingRideQuery, async (snapshot) => {
        ridesContainer.innerHTML = "";
        ridesContainer.appendChild(noRidesMsg);
        noRidesMsg.classList.add('d-none');

        const validSnapshotRideIds = new Set();
        snapshot.forEach((docSnapshot) => validSnapshotRideIds.add(docSnapshot.id));

        // Clear timers for any ride that is no longer active / pending
        activeRideRequestTimers.forEach((_, trackedRideId) => {
            if (!validSnapshotRideIds.has(trackedRideId) && trackedRideId !== requestedRideId) {
                clearRideRequestTimer(trackedRideId);
            }
        });

        let renderedRideCount = 0;
        let firstPendingRide = null;
        const driverVehicleType = getDriverRequestVehicleType(currentUser);

        const ignored = loadIgnoredRideIds();

        // Sort snapshot docs so that requestedRideId appears first if present
        const docs = [...snapshot.docs];
        if (requestedRideId) {
            docs.sort((a, b) => (a.id === requestedRideId ? -1 : b.id === requestedRideId ? 1 : 0));
        }

        docs.forEach((docSnapshot) => {
            const rideId = docSnapshot.id;
            if (ignored.includes(rideId)) return;
            const ride = docSnapshot.data();

            if (ride.status !== "pending" || ride.driver_id) {
                clearRideRequestTimer(rideId);
                return;
            }
            if ((ride.rejected_driver_ids || []).includes(currentUser.uid)) {
                clearRideRequestTimer(rideId);
                return;
            }
            const isEligibleTarget = (ride.eligible_driver_ids || []).includes(currentUser.uid);
            if (!isEligibleTarget && ride.vehicle_type && driverVehicleType && ride.vehicle_type !== driverVehicleType) {
                clearRideRequestTimer(rideId);
                return;
            }

            // Expiration check: if older than 5 minutes, do not render and clear timer
            const remainingMs = getRideRemainingMs(ride);
            if (remainingMs <= 0) {
                clearRideRequestTimer(rideId);
                return;
            }

            renderedRideCount += 1;
            if (!firstPendingRide) {
                firstPendingRide = {
                    id: rideId,
                    body: `${getRideDisplayAddress(ride, "pickup")} to ${getRideDisplayAddress(ride, "drop")}`
                };
            }
            ridesContainer.appendChild(renderIncomingRideCard(rideId, ride));
            attachRideCardCountdown(rideId, ride);
        });

        // Direct fallback: if requestedRideId is not in snapshot but pending and driver is eligible
        if (requestedRideId && !validSnapshotRideIds.has(requestedRideId) && !ignored.includes(requestedRideId)) {
            try {
                const directDoc = await getDoc(doc(db, "rides", requestedRideId));
                if (directDoc.exists()) {
                    const directRide = directDoc.data();
                    if (directRide.status === "pending" && !directRide.driver_id && !(directRide.rejected_driver_ids || []).includes(currentUser.uid)) {
                        const remMs = getRideRemainingMs(directRide);
                        if (remMs > 0) {
                            renderedRideCount += 1;
                            const directCard = renderIncomingRideCard(requestedRideId, directRide);
                            ridesContainer.insertBefore(directCard, ridesContainer.firstChild);
                            attachRideCardCountdown(requestedRideId, directRide);
                            if (!firstPendingRide) {
                                firstPendingRide = {
                                    id: requestedRideId,
                                    body: `${getRideDisplayAddress(directRide, "pickup")} to ${getRideDisplayAddress(directRide, "drop")}`
                                };
                            }
                        }
                    }
                }
            } catch (e) {
                console.warn("Direct fetch of requested ride failed:", e);
            }
        }

        if (renderedRideCount === 0) {
            stopRideRequestRing();
            renderNoIncomingRequests();
        } else {
            startRideRequestRing(firstPendingRide || {});
            if (requestedRideId) {
                const requestedCard = ridesContainer.querySelector(`[data-ride-id="${requestedRideId}"]`);
                if (requestedCard) {
                    requestedCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }
            }
        }

        updateIncomingRequestsVisibility();
    }, (error) => {
        console.error("Driver service incoming ride listener failed:", error);
        clearAllRideRequestTimers();
        renderNoIncomingRequests();
        noRidesMsg.querySelector('strong').innerText = "Could not sync ride requests";
        noRidesMsg.querySelector('p').innerText = "Check your connection and keep this page open.";
    });
}

async function updateDriverAvailabilityThroughBackend(status, locationData = null) {
    let idToken = await getAuthToken(false);
    if (!idToken) throw new Error(t('common.auth_required', "Authentication is required."));
    const hasValidCoords = locationData
        && Number.isFinite(Number(locationData.lat))
        && Number.isFinite(Number(locationData.lng));
    const payload = hasValidCoords
        ? { status, lat: Number(locationData.lat), lng: Number(locationData.lng) }
        : { status };

    const doRequest = (token) => fetch("/api/rides/driver-availability", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000)
    });

    let response = await doRequest(idToken);
    if (response.status === 401) {
        try {
            idToken = await getAuthToken(true);
            if (idToken) {
                response = await doRequest(idToken);
            }
        } catch (retryErr) {
            console.warn("Token refresh retry failed in driver service:", retryErr);
        }
    }
    if ([502, 503, 504].includes(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        response = await doRequest(idToken);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        const error = new Error(data.error || "Could not update driver availability.");
        error.backendUnavailable = [404, 405, 502, 503, 504].includes(response.status);
        throw error;
    }
    return data;
}

let demandPollInterval = null;

async function pollDriverNearbyDemand() {
    if (!currentUser?.uid || currentUser.driverAvailability === "offline") return;
    try {
        const res = await authFetch("/api/rides/driver/nearby-demand", {
            signal: AbortSignal.timeout(12000)
        });
        const data = await res.json().catch(() => ({}));
        if (data.ok && (data.waitingCount > 0 || data.scheduledSoonCount > 0)) {
            updateDriverDemandChip(data);
        } else {
            hideDriverDemandChip();
        }
    } catch (e) {
        console.warn("Driver demand check skipped:", e);
    }
}

function updateDriverDemandChip(data) {
    let chip = document.getElementById('driver-demand-chip');
    if (!chip) {
        chip = document.createElement('div');
        chip.id = 'driver-demand-chip';
        chip.className = 'driver-demand-chip animate-fade-in';
        chip.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:#111827;color:#fff;padding:9px 18px;border-radius:24px;font-size:13px;font-weight:600;box-shadow:0 6px 18px rgba(0,0,0,0.3);z-index:1050;pointer-events:auto;border:1px solid rgba(255,255,255,0.15);display:flex;align-items:center;gap:8px;max-width:90vw;text-align:center;';
        document.body.appendChild(chip);
    }

    const waiting = data.waitingCount || 0;
    const scheduled = data.scheduledSoonCount || 0;
    const windowLabel = data.scheduledWindowLabel || "in the next hour";
    const area = data.roughArea ? ` near ${data.roughArea}` : "";

    let content = "";
    if (waiting > 0 && scheduled > 0) {
        content = `⚡ <strong>${waiting} rider${waiting > 1 ? 's' : ''} waiting</strong>${area} &bull; ⏰ <strong>${scheduled} scheduled</strong> ${windowLabel}`;
    } else if (waiting > 0) {
        content = `⚡ <strong>${waiting} rider${waiting > 1 ? 's' : ''} waiting</strong>${area || " nearby"}`;
    } else if (scheduled > 0) {
        content = `⏰ <strong>${scheduled} scheduled pickup${scheduled > 1 ? 's' : ''}</strong> ${windowLabel}`;
    }

    chip.innerHTML = content;
    chip.classList.remove('d-none');
}

function hideDriverDemandChip() {
    const chip = document.getElementById('driver-demand-chip');
    if (chip) chip.classList.add('d-none');
}

async function setServiceDriverAvailability(status) {
    if (!currentUser?.uid) return;

    // 1. Instant local & UI update
    currentUser.driverAvailability = status;
    currentUser.desiredAvailability = status === "offline" ? "offline" : "online";
    cacheProfile(currentUser);
    updateDriverAvailabilityUI(status);

    if (status === "searching") {
        pollDriverNearbyDemand();
        if (!demandPollInterval) {
            demandPollInterval = setInterval(pollDriverNearbyDemand, 30000);
        }
        setTimeout(() => {
            registerDriverPushToken(db, currentUser.uid).catch((error) => {
                console.warn("Driver push token registration failed:", error);
            });
        }, 0);
    } else {
        if (demandPollInterval) {
            clearInterval(demandPollInterval);
            demandPollInterval = null;
        }
        hideDriverDemandChip();
    }

    // 2. Fast background sync
    const locationData = lastPosition ? { lat: lastPosition.lat, lng: lastPosition.lng } : null;
    return updateDriverAvailabilityThroughBackend(status, locationData);
}

async function acceptIncomingRide(rideId, button) {
    if (!rideId || !currentUser?.uid || acceptRideInProgress) return;

    const rideType = button?.dataset?.rideType || "";
    const isAddon = button?.dataset?.isAddon === "true" || Boolean(currentRide?.parentTripId && rideType === "share");
    const rideFare = button?.dataset?.fare || "";
    const onboardCount = (currentRide?.childRides || []).filter(r => r.status === "en_route" || r.status === "started" || r.pinVerifiedAt).length + (Number(currentRide?.remoteOnBoard) || 0);
    const hasRidersOnBoard = Boolean(currentRide?.parentTripId && onboardCount > 0);

    if (rideType === "share" && !isAddon && !hasRidersOnBoard) {
        const confirmed = await showConfirm(
            t('driver.share_first_accept_notice', { fare: rideFare || '10' }, `Shared Ride: You can pick up up to 3 additional passengers through app requests or along the way. Each passenger pays a fixed ₹${rideFare || '10'}. Pickup requests are not guaranteed.`),
            { okText: t('common.confirm', "Confirm"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmed) return;
    }

    acceptRideInProgress = true;
    clearRideRequestTimer(rideId);
    stopRideRequestRing();
    if (button) {
        button.disabled = true;
        button.innerText = t('driver.accepting', "Accepting...");
    }

    try {
        let idToken = await getAuthToken(false);
        if (!idToken) throw new Error(t('common.auth_required', "Authentication is required."));
        const endpoint = isAddon
            ? `/api/share/offers/${encodeURIComponent(rideId)}/accept`
            : `/api/rides/${encodeURIComponent(rideId)}/accept`;
        let response = await fetch(endpoint, {
            method: "POST",
            headers: { Authorization: `Bearer ${idToken}` }
        });
        if (response.status === 401) {
            try {
                idToken = await getAuthToken(true);
                if (idToken) {
                    response = await fetch(endpoint, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${idToken}` }
                    });
                }
            } catch (retryErr) {
                console.warn("Token refresh retry for accept in driver service failed:", retryErr);
            }
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
            throw new Error(data.error || "Could not accept this ride.");
        }
        if (isAddon) {
            await showAlert(t('driver.addon_passenger_added', "Add-on passenger added to shared route!"));
            return;
        }
        const acceptedRideData = data.ride || {};
        driverPostRideAvailability = currentUser?.desiredAvailability === "offline" ? "offline" : "searching";

        currentUser.driverAvailability = "busy";
        currentUser.desiredAvailability = "online";
        cacheProfile(currentUser);
        updateDriverAvailabilityUI("busy");
        currentRideId = rideId;
        renderActiveRideState(rideId, { ...acceptedRideData, status: "accepted" });
        updateIncomingRequestsVisibility();
        statusText.innerText = t('driver.ride_accepted_route_loading', "Ride accepted - route is loading");
        if (lastPosition) {
            writeDriverLocation(lastPosition, { immediate: true, rideId }).catch(() => {});
        }
    } catch (error) {
        console.error("Driver service ride acceptance failed:", error);
        clearRideRequestTimer(rideId);
        removeExpiredRideCard(rideId);

        const isCancelled = /cancelled|no longer available|no longer exists|cancelled by the passenger/i.test(error.message || "");
        const isExpired = /expired|timeout|time limit/i.test(error.message || "");
        const alreadyTaken = /already accepted/i.test(error.message || "");

        if (isCancelled) {
            await showAlert(t('driver.ride_cancelled_by_passenger', "This ride request was cancelled by the passenger."));
        } else if (isExpired) {
            await showAlert(t('driver.ride_request_expired', "This ride request has expired."));
        } else if (alreadyTaken) {
            await showAlert(t('driver.another_driver_accepted', "Another driver already accepted this ride. Refreshing the list…"));
        } else {
            await showAlert(error.message || "Could not accept this ride.");
        }

        if (button) {
            button.disabled = false;
            button.innerText = t('driver.accept_ride_request_btn', "Accept Ride Request");
        }
    } finally {
        acceptRideInProgress = false;
    }
}

function setGpsState(state, label) {
    livePill.dataset.state = state;
    livePill.innerText = label;
}

function setLifecycleGpsText(text) {
    lifecycleGpsText = text;
    const gpsNode = document.getElementById('driver-service-gps-status');
    if (gpsNode) gpsNode.innerText = text;
}

function showMessage(title, copy, action = "location") {
    messageTitle.innerText = title;
    messageCopy.innerText = copy;
    retryButton.dataset.action = action;
    retryButton.innerText = action === "map" ? "Retry Map" : "Retry Location";
    messagePanel.classList.remove('d-none');
}

function hideMessage() {
    messagePanel.classList.add('d-none');
}

function showRouteWarning(message) {
    routeWarning.innerText = message;
    routeWarning.classList.remove('d-none');
}

function hideRouteWarning() {
    routeWarning.classList.add('d-none');
}

function normalizeCoordinates(latValue, lngValue) {
    const lat = Number(latValue);
    const lng = Number(lngValue);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

function readCachedDriverLocation() {
    try {
        const cached = JSON.parse(localStorage.getItem(DRIVER_LOCATION_CACHE_KEY) || "null");
        return normalizeCoordinates(cached?.lat, cached?.lng);
    } catch {
        return null;
    }
}

function rememberDriverLocation(position) {
    const coords = normalizeCoordinates(position?.lat, position?.lng);
    if (!coords) return;

    try {
        localStorage.setItem(DRIVER_LOCATION_CACHE_KEY, JSON.stringify({
            lat: coords.lat,
            lng: coords.lng,
            savedAt: Date.now()
        }));
    } catch {
        // Location caching is a speed hint only; live GPS still drives backend updates.
    }
}

function getInitialDriverLocation() {
    return readCachedDriverLocation()
        || normalizeCoordinates(currentUser?.driverLocation?.lat, currentUser?.driverLocation?.lng)
        || normalizeCoordinates(currentUser?.location?.lat, currentUser?.location?.lng)
        || DEFAULT_DRIVER_LOCATION;
}

function distanceMeters(pointA, pointB) {
    if (!pointA || !pointB) return Infinity;

    const earthRadius = 6371000;
    const lat1 = pointA.lat * Math.PI / 180;
    const lat2 = pointB.lat * Math.PI / 180;
    const deltaLat = (pointB.lat - pointA.lat) * Math.PI / 180;
    const deltaLng = (pointB.lng - pointA.lng) * Math.PI / 180;
    const value = Math.sin(deltaLat / 2) ** 2
        + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
    return earthRadius * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function getEnteredPin() {
    const boxes = document.querySelectorAll('.at-pin-digit-box');
    if (boxes.length === 4) {
        return Array.from(boxes).map(b => b.value).join('');
    }
    const singleInput = document.getElementById('driver-service-verification-pin-input');
    return singleInput ? singleInput.value.trim() : '';
}

function setupPinDigitBoxes() {
    const boxes = document.querySelectorAll('.at-pin-digit-box');
    if (!boxes.length) return;

    boxes.forEach((box, index) => {
        box.addEventListener('input', (e) => {
            const val = box.value.replace(/[^\d]/g, '');
            box.value = val ? val.charAt(val.length - 1) : '';

            if (box.value && index < boxes.length - 1) {
                boxes[index + 1].focus();
            }

            const pin = getEnteredPin();
            if (/^\d{4}$/.test(pin)) {
                verifyAndStartTrip(currentRideId);
            }
        });

        box.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && !box.value && index > 0) {
                boxes[index - 1].focus();
                boxes[index - 1].value = '';
                e.preventDefault();
            }
        });

        box.addEventListener('paste', (e) => {
            e.preventDefault();
            const pastedData = (e.clipboardData || window.clipboardData).getData('text').replace(/[^\d]/g, '');
            if (pastedData.length >= 4) {
                boxes.forEach((b, i) => {
                    b.value = pastedData.charAt(i) || '';
                });
                boxes[3].focus();
                const pin = getEnteredPin();
                if (/^\d{4}$/.test(pin)) {
                    verifyAndStartTrip(currentRideId);
                }
            }
        });
    });
}

function renderLifecycleState(status, rideData = currentRide) {
    currentRideStatus = status;
    currentRide = { ...(currentRide || {}), ...(rideData || {}), status };

    if (isShareChildRide(currentRide) && isShareRideOnBoard(currentRide)) {
        hideLifecyclePanel();
        renderShareSection();
        return;
    }

    const headerBadge = document.getElementById('active-trip-header-badge');
    const showPinVerification = ["accepted", "arrived"].includes(status);

    if (headerBadge) {
        headerBadge.innerText = showPinVerification ? "Waiting to Start" : "Active";
        headerBadge.className = `active-trip-header-badge ${showPinVerification ? 'waiting' : ''}`;
    }

    const rawPassengerName = String(currentRide.passenger_name || "Passenger").trim() || "Passenger";
    const passengerName = escapeHtml(rawPassengerName);
    const passengerInitial = escapeHtml(rawPassengerName.charAt(0).toUpperCase() || "P");
    const passengerPhone = String(currentRide.passenger_phone || "").trim();
    const callablePhone = passengerPhone.replace(/[^\d+]/g, "");

    const pickupName = escapeHtml(getRideDisplayAddress(currentRide, "pickup"));
    const destName = escapeHtml(getRideDisplayAddress(currentRide, "drop"));
    const distanceLabel = formatRideDistance(currentRide.distance_km);
    const durationLabel = formatRideDuration(currentRide.duration_minutes);

    // If PIN verification panel is already rendered and driver is typing,
    // preserve the input DOM elements so focus is never lost and virtual keyboard stays open!
    const existingPinContainer = document.getElementById('at-pin-card-wrap');
    if (showPinVerification && existingPinContainer) {
        const statusBanner = document.getElementById('at-status-banner-el');
        if (statusBanner) {
            statusBanner.className = "at-status-banner at-status-waiting";
            statusBanner.innerHTML = `
                <div class="at-status-icon-wrap">
                    <span class="webicon webicon-schedule" style="width:20px;height:20px;background-color:#D97706;"></span>
                </div>
                <div class="at-status-text">
                    <strong>${t('driver.waiting_to_start_trip', "WAITING TO START TRIP")}</strong>
                    <p>${t('driver.ask_pin_hint', "Ask the passenger for their 4-digit trip PIN")}</p>
                </div>
            `;
        }
        return;
    }

    const passengerCardHtml = `
        <div class="at-passenger-card">
            <div class="at-passenger-left">
                <div class="at-passenger-avatar">${passengerInitial}</div>
                <div class="at-passenger-info">
                    <strong class="at-passenger-name">${passengerName}</strong>
                    <span class="at-passenger-role">${t('common.passenger', "Passenger")}</span>
                </div>
            </div>
            <div class="at-passenger-actions">
                ${callablePhone ? `
                    <a class="at-action-btn" href="tel:${callablePhone}" aria-label="${t('driver.call_btn', 'Call')} ${passengerName}">
                        <span class="webicon webicon-call" aria-hidden="true" style="width:16px;height:16px;"></span>
                        <span>${t('driver.call_btn', 'Call')}</span>
                    </a>
                ` : `
                    <button class="at-action-btn" type="button" disabled aria-label="Passenger phone unavailable">
                        <span class="webicon webicon-call" aria-hidden="true" style="width:16px;height:16px;"></span>
                        <span>${t('driver.call_btn', 'Call')}</span>
                    </button>
                `}
            </div>
        </div>
    `;

    const statusBannerHtml = showPinVerification ? `
        <div id="at-status-banner-el" class="at-status-banner at-status-waiting">
            <div class="at-status-icon-wrap">
                <span class="webicon webicon-schedule" style="width:20px;height:20px;background-color:#D97706;"></span>
            </div>
            <div class="at-status-text">
                <strong>${t('driver.waiting_to_start_trip', "WAITING TO START TRIP")}</strong>
                <p>${t('driver.ask_pin_hint', "Ask the passenger for their 4-digit trip PIN")}</p>
            </div>
        </div>
    ` : `
        <div id="at-status-banner-el" class="at-status-banner at-status-progress">
            <div class="at-status-icon-wrap">
                <span class="webicon webicon-notify" style="width:20px;height:20px;background-color:#059669;"></span>
            </div>
            <div class="at-status-text">
                <strong>${t('driver.trip_in_progress_title', "TRIP IN PROGRESS")}</strong>
                <p>${t('driver.driving_to_destination', "Driving passenger safely to destination")}</p>
            </div>
        </div>
    `;

    const routeCardHtml = `
        <div class="at-card at-route-card">
            <div class="at-card-section-label">${t('driver.route_details', "ROUTE DETAILS")}</div>
            <div class="at-route-timeline">
                <div class="at-route-stop">
                    <span class="at-stop-dot at-stop-pickup">
                        <span class="at-dot-inner"></span>
                    </span>
                    <div class="at-stop-content">
                        <span class="at-stop-tag at-tag-pickup">${t('driver.pickup_tag', "PICKUP")}</span>
                        <strong class="at-stop-title">${pickupName}</strong>
                    </div>
                </div>
                <div class="at-route-connector-line"></div>
                <div class="at-route-stop">
                    <span class="at-stop-dot at-stop-dest">
                        <span class="at-dot-pin"></span>
                    </span>
                    <div class="at-stop-content">
                        <span class="at-stop-tag at-tag-dest">${t('driver.destination_tag', "DESTINATION")}</span>
                        <strong class="at-stop-title">${destName}</strong>
                    </div>
                </div>
            </div>
            <div class="at-route-footer-metrics">
                <div class="at-metric-item">
                    <span class="webicon webicon-notify" style="width:16px;height:16px;background-color:#64748B;"></span>
                    <strong>${distanceLabel}</strong>
                </div>
                <div class="at-metric-item">
                    <span class="webicon webicon-schedule" style="width:16px;height:16px;background-color:#64748B;"></span>
                    <strong>~${durationLabel}</strong>
                </div>
            </div>
        </div>
    `;

    const pinVerificationCardHtml = showPinVerification ? `
        <div class="at-card at-pin-card" id="at-pin-card-wrap">
            <div class="at-card-section-label">${t('driver.passenger_trip_pin', "PASSENGER TRIP PIN")}</div>
            <div class="at-pin-boxes-wrap" id="at-pin-boxes-container">
                <input type="tel" class="at-pin-digit-box" maxlength="1" inputmode="numeric" pattern="[0-9]*" data-index="0" autocomplete="off">
                <input type="tel" class="at-pin-digit-box" maxlength="1" inputmode="numeric" pattern="[0-9]*" data-index="1" autocomplete="off">
                <input type="tel" class="at-pin-digit-box" maxlength="1" inputmode="numeric" pattern="[0-9]*" data-index="2" autocomplete="off">
                <input type="tel" class="at-pin-digit-box" maxlength="1" inputmode="numeric" pattern="[0-9]*" data-index="3" autocomplete="off">
            </div>
            <p class="at-pin-hint">${t('driver.enter_pin_subhint', "Enter 4-digit PIN provided by the passenger")}</p>
            <button type="button" id="driver-service-verify-pin-btn" class="at-start-trip-btn">
                <div class="at-start-btn-content">
                    <span class="at-play-icon">►</span>
                    <span>${t('driver.start_trip_action', "Start Trip")}</span>
                </div>
                <small class="at-start-btn-sub">${t('driver.pin_auto_verify', "PIN will be verified automatically")}</small>
            </button>
        </div>
    ` : `
        <div class="at-card at-complete-card">
            <button type="button" id="driver-service-complete-btn" class="at-dropoff-btn">
                <div class="at-dropoff-btn-icon">
                    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M20 6L9 17l-5-5"/>
                    </svg>
                </div>
                <div class="at-dropoff-btn-text">
                    <strong>${t('driver.dropoff_passenger_btn', "Drop Off Passenger & Complete Trip")}</strong>
                    <span>${t('driver.dropoff_tap_hint', "Tap when passenger has safely arrived at destination")}</span>
                </div>
            </button>
        </div>
    `;

    const totalFarePaise = Number(currentRide.farePaise) || Math.round(parseFloat(currentRide.fare || 0) * 100);
    const walletPaidPaise = Number(currentRide.walletPaidAmountPaise) || Math.round(parseFloat(currentRide.wallet_paid_amount || 0) * 100);
    const cashPaidPaise = Number(currentRide.cashPaidAmountPaise || 0);
    const couponApplied = currentRide.couponApplied;
    const couponDiscountPaise = couponApplied 
        ? (Number(couponApplied.discountPaise) || Math.round(parseFloat(couponApplied.discountAmount || 0) * 100)) 
        : (Number(currentRide.couponDiscountAmountPaise) || 0);

    const remainingFarePaise = (currentRide.remainingFarePaise !== undefined) 
        ? Number(currentRide.remainingFarePaise) 
        : Math.max(0, totalFarePaise - (walletPaidPaise + cashPaidPaise + couponDiscountPaise));

    const totalFare = totalFarePaise / 100.0;
    const walletPaidAmount = walletPaidPaise / 100.0;
    const couponDiscountAmount = couponDiscountPaise / 100.0;
    const remainingFare = remainingFarePaise / 100.0;

    let farePaymentCardHtml = "";
    if (couponDiscountAmount > 0) {
        if (remainingFare === 0) {
            farePaymentCardHtml = `
                <div class="at-card" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 16px; margin: 16px 0;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <span style="color: #475569; font-size: 13px; font-weight: 600;">${t('services.original_fare', 'Original Trip Fare')}:</span>
                        <span style="text-decoration: line-through; color: #94a3b8; font-size: 14px;">₹${totalFare.toLocaleString('en-IN')}</span>
                    </div>
                    <div style="color: #0284c7; font-size: 14px; font-weight: 600; margin-bottom: 8px;">
                        <i class="ti ti-ticket me-1"></i> ${t('wallet.coupon_subsidy_banner', { code: couponApplied?.code || 'Promo', amount: couponDiscountAmount.toLocaleString('en-IN') })}
                    </div>
                    <div style="font-size: 16px; font-weight: 700; color: #16a34a; padding-top: 6px; border-top: 1px dashed #e2e8f0;">
                        ${t('wallet.new_fare_zero_platform', 'New fare to collect: ₹0 (Fully covered by platform)')}
                    </div>
                </div>
            `;
        } else {
            farePaymentCardHtml = `
                <div class="at-card" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 16px; margin: 16px 0;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <span style="color: #475569; font-size: 13px; font-weight: 600;">${t('services.original_fare', 'Original Trip Fare')}:</span>
                        <span style="text-decoration: line-through; color: #94a3b8; font-size: 14px;">₹${totalFare.toLocaleString('en-IN')}</span>
                    </div>
                    <div style="color: #0284c7; font-size: 14px; font-weight: 600; margin-bottom: 8px;">
                        <i class="ti ti-ticket me-1"></i> ${t('wallet.coupon_subsidy_banner', { code: couponApplied?.code || 'Promo', amount: couponDiscountAmount.toLocaleString('en-IN') })}
                    </div>
                    <div style="font-size: 16px; font-weight: 700; color: #0f172a; padding-top: 6px; border-top: 1px dashed #e2e8f0;">
                        ${t('wallet.new_fare_to_collect', { amount: remainingFare.toLocaleString('en-IN') })}
                    </div>
                </div>
            `;
        }
    } else if (walletPaidAmount > 0) {
        if (remainingFare === 0) {
            farePaymentCardHtml = `
                <div class="at-card" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 16px; margin: 16px 0;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <span style="color: #475569; font-size: 13px; font-weight: 600;">${t('services.original_fare', 'Original Trip Fare')}:</span>
                        <span style="text-decoration: line-through; color: #94a3b8; font-size: 14px;">₹${totalFare.toLocaleString('en-IN')}</span>
                    </div>
                    <div style="color: #475569; font-size: 14px; margin-bottom: 6px;">
                        ${t('wallet.passenger_paid_wallet_credit', { amount: walletPaidAmount.toLocaleString('en-IN') })}
                    </div>
                    <div style="font-size: 16px; font-weight: 700; color: #16a34a; padding-top: 6px; border-top: 1px dashed #e2e8f0;">
                        ${t('wallet.new_fare_zero_platform', 'New fare to collect: ₹0 (Fully paid)')}
                    </div>
                </div>
            `;
        } else {
            farePaymentCardHtml = `
                <div class="at-card" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 16px; margin: 16px 0;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <span style="color: #475569; font-size: 13px; font-weight: 600;">${t('services.original_fare', 'Original Trip Fare')}:</span>
                        <span style="text-decoration: line-through; color: #94a3b8; font-size: 14px;">₹${totalFare.toLocaleString('en-IN')}</span>
                    </div>
                    <div style="color: #475569; font-size: 14px; margin-bottom: 6px;">
                        ${t('wallet.passenger_paid_wallet_credit', { amount: walletPaidAmount.toLocaleString('en-IN') })}
                    </div>
                    <div style="font-size: 16px; font-weight: 700; color: #0f172a; padding-top: 6px; border-top: 1px dashed #e2e8f0;">
                        ${t('wallet.new_fare_to_collect', { amount: remainingFare.toLocaleString('en-IN') })}
                    </div>
                </div>
            `;
        }
    } else {
        farePaymentCardHtml = `
            <div class="at-card" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 16px; margin: 16px 0; display: flex; justify-content: space-between; align-items: center;">
                <span style="color: #475569; font-weight: 600; font-size: 14px;">Total Trip Fare:</span>
                <strong style="font-size: 18px; color: #0f172a;">₹${totalFare.toLocaleString('en-IN')}</strong>
            </div>
        `;
    }

    const cancelCardHtml = `
        <div class="at-cancel-card-wrap">
            <button type="button" id="driver-service-cancel-btn" class="gy-btn gy-btn-danger-outline w-100 py-2.5 fw-bold" style="border-radius: 12px; font-size: 14px;">
                ${t('driver.cancel_this_ride', "Cancel this ride")}
            </button>
        </div>
    `;

    lifecycleDetails.innerHTML = `
        ${passengerCardHtml}
        ${statusBannerHtml}
        ${farePaymentCardHtml}
        ${routeCardHtml}
        ${pinVerificationCardHtml}
        ${cancelCardHtml}
    `;

    if (showPinVerification) {
        setupPinDigitBoxes();
        const verifyPinButton = document.getElementById('driver-service-verify-pin-btn');
        if (verifyPinButton) {
            verifyPinButton.addEventListener('click', () => verifyAndStartTrip(currentRideId));
        }
    } else {
        const completeBtn = document.getElementById('driver-service-complete-btn');
        if (completeBtn) {
            completeBtn.addEventListener('click', () => completeRideJob());
        }
    }

    const cancelBtn = document.getElementById('driver-service-cancel-btn');
    if (cancelBtn) {
        cancelBtn.addEventListener('click', () => cancelRideByDriver());
    }
}

const SHARE_SVG = {
    chevron: '<svg class="share-chevron" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
    group: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    groupSmall: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    bell: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
    car: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 17h14v-5l-2-5H7l-2 5z"/><path d="M3 12h18"/><circle cx="7.5" cy="17" r="1.5"/><circle cx="16.5" cy="17" r="1.5"/></svg>',
    road: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 3h3l-2 18H5zM13 3h3l3 18h-4z" opacity=".85"/></svg>',
    clock: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    wallet: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1"/></svg>',
    phone: '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11 11 0 0 0 3.5.56 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.2.2 2.4.56 3.5a1 1 0 0 1-.25 1z"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>',
    info: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>'
};

const SHARE_PICKUP_WAIT_MS = 120000;

let shareTripData = null;
let shareChildRides = new Map();
let shareActiveRidesLoaded = false;
let shareTripsWatchUnsubscribe = null;
let shareModalTarget = null;
let shareModalRenderKey = "";
let shareModalTicker = null;
let shareStaleCheckedTripId = "";
let shareUiVisible = false;
let shareRequestsModeActive = false;
const shareLocalArrivedAt = new Map();

function isShareChildRide(ride) {
    return Boolean(ride && ride.rideType === "share" && (ride.parentTripId || ride.sharedInfo?.parentTripId));
}

function isShareTripOpen(trip) {
    return Boolean(trip && ["to_pickup", "active"].includes(trip.status));
}

function shareTimestampMs(value) {
    if (!value) return null;
    if (typeof value.toMillis === "function") return value.toMillis();
    if (typeof value.seconds === "number") return value.seconds * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function formatShareClock(value) {
    const ms = shareTimestampMs(value);
    if (!ms) return "";
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function isShareRideOnBoard(ride) {
    return ["started", "en_route"].includes(ride?.status) || Boolean(ride?.pinVerifiedAt);
}

function getShareRiderEntries() {
    const trip = isShareTripOpen(shareTripData) ? shareTripData : null;
    const used = new Set();
    const entries = Array.from(shareChildRides.values())
        .filter(isShareRideOnBoard)
        .sort((a, b) => (Number(a.seatOrder) || 9) - (Number(b.seatOrder) || 9))
        .map((ride) => {
            let seat = Math.min(3, Math.max(1, Number(ride.seatOrder) || 1));
            while (used.has(seat) && seat < 3) seat += 1;
            used.add(seat);
            return { type: "app", ride, seat };
        });
    const remoteCount = trip ? Math.max(0, Number(trip.remoteOnBoard) || 0) : 0;
    for (let i = 1; i <= remoteCount; i += 1) {
        let seat = 1;
        while (used.has(seat) && seat < 3) seat += 1;
        used.add(seat);
        entries.push({ type: "remote", index: i, seat });
    }
    return entries.sort((a, b) => a.seat - b.seat);
}

function buildShareRiderCard(entry, position) {
    const primaryClass = position === 0 ? " is-primary" : "";
    if (entry.type === "remote") {
        return `
            <button type="button" class="share-rider-card${primaryClass}" data-remote-index="${entry.index}">
                <span class="seat-number-badge seat-${entry.seat}">${entry.seat}</span>
                <span class="rider-avatar remote">${SHARE_SVG.group}</span>
                <span class="rider-name-box">
                    <span class="rider-name">${t('driver.remote_passenger_named', { index: entry.index }, `Remote Passenger ${entry.index}`)}</span>
                    <span class="rider-sub">${t('driver.added_by_you_cash', 'Added by you (Cash)')}</span>
                    <span class="rider-status-dot-row"><span class="status-dot"></span>${t('driver.on_board', 'On board')}</span>
                </span>
                ${SHARE_SVG.chevron}
            </button>`;
    }
    const ride = entry.ride;
    const rawName = String(ride.passenger_name || "Passenger").trim() || "Passenger";
    const onBoard = isShareRideOnBoard(ride);
    const statusText = onBoard ? t('driver.on_board', 'On board') : (ride.status === "arrived" ? t('driver.waiting_at_pickup', 'Waiting at pickup') : t('driver.heading_to_pickup', 'Heading to pickup'));
    const fare = Math.round(Number(ride.fareLocked ?? ride.fare) || 0);
    return `
        <button type="button" class="share-rider-card${primaryClass}" data-ride-id="${escapeHtml(ride.id)}">
            <span class="seat-number-badge seat-${entry.seat}">${entry.seat}</span>
            <span class="rider-avatar">${escapeHtml(rawName.charAt(0).toUpperCase())}</span>
            <span class="rider-name-box">
                <span class="rider-name">${escapeHtml(rawName)}</span>
                <span class="rider-sub">${t('driver.app_passenger', 'App passenger')} • ₹${fare}</span>
                <span class="rider-status-dot-row${onBoard ? "" : " is-waiting"}"><span class="status-dot"></span>${statusText}</span>
            </span>
            ${SHARE_SVG.chevron}
        </button>`;
}

function renderShareSection() {
    const section = document.getElementById('driver-share-mcard-section');
    if (!section) return;
    const trip = isShareTripOpen(shareTripData) ? shareTripData : null;
    const entries = getShareRiderEntries();
    const remoteOnBoard = trip ? Math.max(0, Number(trip.remoteOnBoard) || 0) : 0;
    const visible = entries.length > 0 || remoteOnBoard > 0;

    shareUiVisible = visible;
    if (!visible) {
        section.classList.add('d-none');
        closeShareSheet();
        updateIncomingRequestsVisibility();
        return;
    }

    section.classList.remove('d-none');
    if (!currentRide || isShareRideOnBoard(currentRide)) {
        hideLifecyclePanel();
    }

    const seatsUsed = Math.min(3, entries.length);
    const seatsAvail = Math.max(0, 3 - seatsUsed);
    const appCount = shareChildRides.size;
    const anyOnBoard = remoteOnBoard > 0 || Array.from(shareChildRides.values()).some(isShareRideOnBoard);

    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.innerText = value;
    };
    setText('share-mcard-seats-text', t('driver.seats_occupied', { used: seatsUsed, total: 3 }, `${seatsUsed} / 3 seats occupied`));
    setText('share-mcard-avail-text', seatsAvail === 0 ? t('driver.full_label', 'Full') : (seatsAvail === 1 ? t('driver.seat_available_label', '1 seat available') : t('driver.seats_available_label', { count: seatsAvail }, `${seatsAvail} seats available`)));
    setText('share-mcard-status-pill', anyOnBoard ? t('driver.in_progress', 'In Progress') : t('driver.pickup_pending', 'Pickup pending'));
    setText('share-metric-seats-used', `${seatsUsed}/3`);
    setText('share-metric-app-passengers', String(appCount));
    setText('share-metric-remote-passengers', String(remoteOnBoard));
    setText('share-metric-seats-avail', String(seatsAvail));
    [1, 2, 3].forEach((n) => {
        document.getElementById(`seat-seg-${n}`)?.classList.toggle('is-filled', seatsUsed >= n);
    });

    const addBtn = document.getElementById('driver-share-add-remote-btn');
    if (addBtn) addBtn.disabled = !trip || seatsUsed >= 3;

    const ridersContainer = document.getElementById('share-mcard-riders-container');
    if (ridersContainer) {
        ridersContainer.innerHTML = entries.map((entry, i) => buildShareRiderCard(entry, i)).join("");
    }

    updateIncomingRequestsVisibility();
    renderShareSheet(false);
}

function maybeFinalizeStaleShareTrip() {
    if (!isShareTripOpen(shareTripData) || !shareActiveRidesLoaded) return;
    if (shareChildRides.size > 0 || (Number(shareTripData.remoteOnBoard) || 0) > 0) return;
    if (shareStaleCheckedTripId === shareTripData.id) return;
    shareStaleCheckedTripId = shareTripData.id;
    callShareApi(`/trips/${encodeURIComponent(shareTripData.id)}`, "GET").catch((error) => {
        console.warn("Stale share trip cleanup skipped:", error);
    });
}

function reconcileShareUI() {
    renderShareSection();
    maybeFinalizeStaleShareTrip();
}

function startShareTripsWatcher() {
    if (!currentUser?.uid) return;
    if (shareTripsWatchUnsubscribe) shareTripsWatchUnsubscribe();
    shareTripsWatchUnsubscribe = onSnapshot(
        query(collection(db, "shareTrips"), where("driverId", "==", currentUser.uid)),
        (snapshot) => {
            let open = null;
            snapshot.forEach((tripDoc) => {
                const trip = tripDoc.data() || {};
                if (isShareTripOpen(trip) && !open) open = { ...trip, id: tripDoc.id };
            });
            shareTripData = open;
            reconcileShareUI();
        },
        (error) => {
            console.warn("Share trip watcher failed:", error);
        }
    );
}

async function callShareApi(path, method = "POST") {
    const response = await authFetch(`/api/share${path}`, {
        method,
        headers: { "Content-Type": "application/json" }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
        throw new Error(data.error || data.detail || "Request failed. Please try again.");
    }
    return data;
}

async function notifyRemovedShareChildren(previousIds, currentIds) {
    for (const rideId of previousIds) {
        if (currentIds.has(rideId)) continue;
        try {
            const snap = await getDoc(doc(db, "rides", rideId));
            const status = snap.exists() ? snap.data()?.status : "";
            if (status === "cancelled_by_passenger") {
                await showAlert(t('driver.passenger_cancelled_ride', "A passenger cancelled their ride."));
            }
        } catch (error) {
            console.warn("Could not check removed share ride:", error);
        }
    }
}

function buildShareSheetHead(avatarHtml, seat, title, subtitle, pillHtml) {
    return `
        <div class="sheet-head">
            <div class="sheet-head-avatar-wrap">
                <span class="seat-number-badge seat-${seat}">${seat}</span>
                ${avatarHtml}
            </div>
            <div class="sheet-head-info">
                <strong id="share-sheet-title">${title}</strong>
                <span>${subtitle}</span>
            </div>
            ${pillHtml}
        </div>`;
}

function buildAppSheetHtml(ride, seat) {
    const status = ride.status;
    const onBoard = isShareRideOnBoard(ride);
    const arrived = status === "arrived";
    const rawName = String(ride.passenger_name || "Passenger").trim() || "Passenger";
    const name = escapeHtml(rawName);
    const fare = Math.round(Number(ride.fareLocked ?? ride.fare) || 0);
    const phone = String(ride.passenger_phone || "").replace(/[^\d+]/g, "");
    const pickup = escapeHtml(getRideDisplayAddress(ride, "pickup"));
    const drop = escapeHtml(getRideDisplayAddress(ride, "drop"));
    const km = Number(ride.distance_km) || 0;
    const kmLabel = km > 0 ? `${km.toFixed(1)} km` : "—";
    const plannedMins = Math.max(1, Math.round(Number(ride.duration_minutes) || 0));
    const etaMs = shareTimestampMs(ride.sharedInfo?.etaIso);
    const remainingMins = etaMs ? Math.max(1, Math.round((etaMs - Date.now()) / 60000)) : plannedMins;
    const durationLabel = `~${plannedMins} mins`;
    const pickedAt = formatShareClock(ride.pinVerifiedAt || ride.startedAt);

    const pill = onBoard
        ? `<span class="sheet-state-pill"><span class="status-dot"></span>${t('driver.on_board', 'On board')}</span>`
        : `<span class="sheet-state-pill is-waiting"><span class="status-dot"></span>${arrived ? t('driver.at_pickup', 'At pickup') : t('driver.to_pickup', 'To pickup')}</span>`;

    let bannerTitle = t('driver.trip_in_progress', 'Trip in progress');
    let bannerSub = t('driver.driving_to_dest', 'Driving passenger to destination');
    if (!onBoard) {
        bannerTitle = arrived ? t('driver.waiting_for_passenger', 'Waiting for passenger') : t('driver.heading_to_pickup', 'Heading to pickup');
        bannerSub = arrived ? t('driver.ask_pin_notice', 'Ask the passenger for their 4-digit PIN') : t('driver.drive_to_pickup', "Drive to the passenger's pickup point");
    }
    const bannerEta = onBoard ? `
        <div class="sheet-banner-eta">
            <span class="sheet-banner-icon">${SHARE_SVG.car}</span>
            <span class="sheet-banner-eta-text"><strong>~${remainingMins} mins</strong><small>${t('driver.remaining', 'remaining')}</small></span>
        </div>` : "";

    let actions = "";
    if (status === "accepted") {
        actions += `<button type="button" class="sheet-btn sheet-btn-dark" data-share-action="arrive">${t('driver.ive_arrived', "I've Arrived")}</button>`;
    }
    if (!onBoard) {
        actions += `
            <div class="sheet-pin-wrap">
                <strong>${t('driver.enter_passenger_4digit_pin', "Enter the passenger's 4-digit PIN")}</strong>
                <div class="sheet-pin-boxes">
                    <input class="sheet-pin-box" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" aria-label="PIN digit 1">
                    <input class="sheet-pin-box" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" aria-label="PIN digit 2">
                    <input class="sheet-pin-box" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" aria-label="PIN digit 3">
                    <input class="sheet-pin-box" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" aria-label="PIN digit 4">
                </div>
                <button type="button" class="sheet-btn sheet-btn-primary" data-share-action="verify">${t('driver.start_trip', 'Start Trip')}</button>
            </div>`;
    }
    if (arrived) {
        actions += `<button type="button" class="sheet-btn sheet-btn-ghost" data-share-action="skip" disabled>${t('driver.skip_noshow', 'Skip (no-show)')}</button>`;
    }
    if (onBoard) {
        actions += `<button type="button" class="sheet-btn sheet-btn-dark" data-share-action="drop">${t('driver.drop_off_collect_fare', 'Drop off & collect fare')}</button>`;
    }
    actions += phone
        ? `<a class="sheet-btn sheet-btn-primary" href="tel:${phone}">${SHARE_SVG.phone}<span>${t('driver.call_passenger', 'Call Passenger')}</span></a>`
        : `<button type="button" class="sheet-btn sheet-btn-primary" disabled>${SHARE_SVG.phone}<span>${t('driver.call_passenger', 'Call Passenger')}</span></button>`;

    return `
        ${buildShareSheetHead(`<span class="rider-avatar">${escapeHtml(rawName.charAt(0).toUpperCase())}</span>`, seat, name, `${t('driver.app_passenger', 'App passenger')} • ₹${fare}`, pill)}
        <div class="sheet-banner${onBoard ? "" : " is-waiting"}">
            <span class="sheet-banner-icon">${SHARE_SVG.bell}</span>
            <span class="sheet-banner-text"><strong>${bannerTitle}</strong><span>${bannerSub}</span></span>
            ${bannerEta}
        </div>
        <div class="sheet-route-card">
            <h6>${t('driver.route_details', 'Route Details')}</h6>
            <div class="sheet-route-inner">
                <div class="sheet-route-stops">
                    <div class="sheet-route-stop pickup">
                        <span class="sheet-route-dot"></span>
                        <span class="sheet-route-stop-body"><small>${t('services.pickup_label', 'Pickup')}</small><strong>${pickup}</strong></span>
                        <span class="sheet-route-stop-meta">${pickedAt ? `<span>${pickedAt}</span>` : ""}${onBoard ? `<span class="sheet-check">${SHARE_SVG.check}</span>` : ""}</span>
                    </div>
                    <div class="sheet-route-stop drop">
                        <span class="sheet-route-dot"></span>
                        <span class="sheet-route-stop-body"><small>${t('services.destination_label', 'Destination')}</small><strong>${drop}</strong></span>
                        <span class="sheet-route-stop-meta"><span>${durationLabel}</span><span class="muted">${kmLabel}</span></span>
                    </div>
                </div>
                <div class="sheet-route-footer">
                    <div>${SHARE_SVG.road}<span><strong>${kmLabel}</strong><small>${t('driver.total_distance', 'Total distance')}</small></span></div>
                    <div>${SHARE_SVG.clock}<span><strong>${durationLabel}</strong><small>${t('driver.estimated_time', 'Estimated time')}</small></span></div>
                </div>
            </div>
        </div>
        <div class="sheet-fare-row">
            <span class="sheet-fare-icon">${SHARE_SVG.wallet}</span>
            <span class="sheet-fare-text"><strong>${t('driver.passenger_fare', 'Passenger fare')}</strong><small>${t('driver.fixed_price_shared', 'Fixed price (Shared Ride)')}</small></span>
            <span class="sheet-fare-amount">₹${fare}</span>
        </div>
        <div class="sheet-info-box">
            ${SHARE_SVG.info}
            <span><strong>${t('driver.this_is_shared_ride', 'This is a shared ride')}</strong><span>${t('driver.shared_ride_notice', 'There may be other riders on the way. Fare will not change.')}</span></span>
        </div>
        <div class="sheet-btn-row">${actions}</div>`;
}

function buildRemoteSheetHtml(entry) {
    return `
        ${buildShareSheetHead(`<span class="rider-avatar remote">${SHARE_SVG.group}</span>`, entry.seat, t('driver.remote_passenger_named', { index: entry.index }, `Remote Passenger ${entry.index}`), t('driver.added_by_you_cash', 'Added by you (Cash)'), `<span class="sheet-state-pill"><span class="status-dot"></span>${t('driver.on_board', 'On board')}</span>`)}
        <div class="sheet-info-box is-remote">
            ${SHARE_SVG.info}
            <span><strong>${t('driver.this_is_remote_passenger', 'This is a remote passenger')}</strong><span>${t('driver.remote_passenger_notice', 'This rider was added by you and is not booked through the app. The fare for this rider is not decided by LiphtUp — agree on it and collect it directly from the passenger.')}</span></span>
        </div>
        <div class="sheet-btn-row">
            <button type="button" class="sheet-btn sheet-btn-danger" data-share-action="drop-remote">${t('driver.drop_passenger_short', 'Drop passenger')}</button>
            <button type="button" class="sheet-btn sheet-btn-ghost" data-share-action="close">${t('common.close', 'Close')}</button>
        </div>`;
}

function renderShareSheet(force) {
    const overlay = document.getElementById('share-passenger-modal');
    const body = document.getElementById('share-sheet-body');
    if (!overlay || !body || !shareModalTarget) return;

    let html = "";
    let key = "";
    const entries = getShareRiderEntries();
    if (shareModalTarget.type === "remote") {
        const entry = entries.find((e) => e.type === "remote");
        if (!entry) {
            closeShareSheet();
            return;
        }
        key = `remote:${entry.index}:${entries.filter((e) => e.type === "remote").length}`;
        if (!force && key === shareModalRenderKey) return;
        html = buildRemoteSheetHtml(entry);
    } else {
        const entry = entries.find((e) => e.type === "app" && e.ride.id === shareModalTarget.rideId);
        if (!entry) {
            closeShareSheet();
            return;
        }
        const ride = entry.ride;
        key = [ride.id, ride.status, ride.fareLocked ?? ride.fare, shareTimestampMs(ride.arrivedAt) || "", entry.seat].join("|");
        if (!force && key === shareModalRenderKey) return;
        html = buildAppSheetHtml(ride, entry.seat);
    }
    shareModalRenderKey = key;
    body.innerHTML = html;
    updateShareSkipButton();
    const firstPin = body.querySelector('.sheet-pin-box');
    if (force && firstPin) firstPin.focus({ preventScroll: true });
}

function updateShareSkipButton() {
    const skipBtn = document.querySelector('#share-sheet-body [data-share-action="skip"]');
    if (!skipBtn || shareModalTarget?.type !== "app") return;
    const ride = shareChildRides.get(shareModalTarget.rideId);
    const arrivedMs = shareTimestampMs(ride?.arrivedAt) || shareLocalArrivedAt.get(shareModalTarget.rideId) || null;
    if (!arrivedMs) {
        skipBtn.disabled = true;
        skipBtn.innerText = t('driver.skip_noshow', "Skip (no-show)");
        return;
    }
    const waitLeftMs = SHARE_PICKUP_WAIT_MS - (Date.now() - arrivedMs);
    if (waitLeftMs > 0) {
        const secs = Math.ceil(waitLeftMs / 1000);
        skipBtn.disabled = true;
        skipBtn.innerText = t('driver.skip_noshow_in', { time: `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` }, `Skip (no-show) in ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`);
    } else {
        skipBtn.disabled = false;
        skipBtn.innerText = t('driver.skip_noshow', "Skip (no-show)");
    }
}

function openShareSheet(target) {
    const overlay = document.getElementById('share-passenger-modal');
    if (!overlay) return;
    shareModalTarget = target;
    shareModalRenderKey = "";
    renderShareSheet(true);
    if (!shareModalTarget) return;
    overlay.classList.remove('d-none');
    document.body.style.overflow = "hidden";
    if (shareModalTicker) clearInterval(shareModalTicker);
    shareModalTicker = setInterval(updateShareSkipButton, 1000);
}

function closeShareSheet() {
    shareModalTarget = null;
    shareModalRenderKey = "";
    if (shareModalTicker) {
        clearInterval(shareModalTicker);
        shareModalTicker = null;
    }
    document.getElementById('share-passenger-modal')?.classList.add('d-none');
    document.body.style.overflow = "";
}

function patchShareChildStatus(rideId, status) {
    const existing = shareChildRides.get(rideId);
    if (!existing) return;
    const pinVerifiedAt = (status === "en_route" || status === "started") ? (existing.pinVerifiedAt || Date.now()) : existing.pinVerifiedAt;
    shareChildRides.set(rideId, { ...existing, status, pinVerifiedAt });
    renderShareSection();
    renderShareSheet(true);
}

async function verifySharePin(rideId) {
    if (isVerifyingPin) return;
    const boxes = Array.from(document.querySelectorAll('#share-sheet-body .sheet-pin-box'));
    const pin = boxes.map((box) => box.value).join("");
    if (!/^\d{4}$/.test(pin)) {
        await showAlert(t('driver.enter_4digit_pin', "Please enter the 4-digit passenger PIN."));
        return;
    }
    isVerifyingPin = true;
    try {
        await transitionRideThroughBackend(rideId, "verify_pin", pin);
        patchShareChildStatus(rideId, "en_route");
    } catch (error) {
        console.error("Share PIN verification failed:", error);
        await showAlert(error?.message || t('driver.verify_pin_failed', "Could not verify PIN. Please try again."));
        const freshBoxes = document.querySelectorAll('#share-sheet-body .sheet-pin-box');
        freshBoxes.forEach((box) => { box.value = ""; });
        freshBoxes[0]?.focus();
    } finally {
        isVerifyingPin = false;
    }
}

async function arriveAtShareRider(rideId) {
    try {
        await transitionRideThroughBackend(rideId, "arrive");
        shareLocalArrivedAt.set(rideId, Date.now());
        patchShareChildStatus(rideId, "arrived");
    } catch (error) {
        console.error("Share arrive failed:", error);
        await showAlert(error?.message || t('driver.could_not_mark_arrival', "Could not mark arrival. Please try again."));
    }
}

async function skipShareRider(rideId) {
    if (!(await showConfirm(t('driver.skip_passenger_confirm', "Skip this passenger as a no-show?")))) return;
    try {
        await callShareApi(`/rides/${encodeURIComponent(rideId)}/skip`);
        closeShareSheet();
    } catch (error) {
        console.error("Share skip failed:", error);
        await showAlert(error?.message || t('driver.could_not_skip_passenger', "Could not skip this passenger."));
    }
}

async function addRemotePassenger() {
    const tripId = shareTripData?.id || currentRide?.parentTripId;
    if (!tripId) return;
    try {
        window.LiphtUpLoading?.showPageLoader?.(t('driver.adding_passenger', "Adding passenger..."));
        await callShareApi(`/trips/${encodeURIComponent(tripId)}/remote/add`);
    } catch (error) {
        console.error("Add remote passenger failed:", error);
        await showAlert(error?.message || t('driver.could_not_add_remote', "Could not add remote passenger."));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

async function dropRemotePassenger() {
    const tripId = shareTripData?.id || currentRide?.parentTripId;
    if (!tripId) return;
    try {
        window.LiphtUpLoading?.showPageLoader?.(t('driver.dropping_passenger', "Dropping passenger..."));
        await callShareApi(`/trips/${encodeURIComponent(tripId)}/remote/drop`);
        closeShareSheet();
    } catch (error) {
        console.error("Drop remote passenger failed:", error);
        await showAlert(error?.message || t('driver.could_not_drop_remote', "Could not drop remote passenger."));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

async function cancelShareTripByDriver() {
    const tripId = shareTripData?.id || currentRide?.parentTripId || currentRide?.sharedInfo?.parentTripId;
    if (!tripId) {
        await showAlert(t('driver.no_active_trip_to_cancel', "No active trip found to cancel."));
        return;
    }
    const confirmed = await showConfirm(t('driver.cancel_shared_ride_confirm', "Cancel this shared ride? Riders who are not picked up yet will be cancelled and riders on board will be marked as dropped."));
    if (!confirmed) return;
    try {
        window.LiphtUpLoading?.showPageLoader?.(t('driver.updating_trip_status', "Updating trip status..."));
        await callShareApi(`/trips/${encodeURIComponent(tripId)}/cancel`);
        closeShareSheet();
        shareTripData = null;
        shareChildRides = new Map();
        renderIdleState();
        await showAlert(t('driver.trip_cancelled_online', "Trip cancelled. You are back online."));
    } catch (error) {
        console.error("Share trip cancel failed:", error);
        await showAlert(error?.message || t('driver.cancel_trip_failed', "Could not cancel the active trip."));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

function handleShareSheetClick(event) {
    if (event.target.closest('[data-share-sheet-close]') || event.target.closest('#share-sheet-close-btn')) {
        closeShareSheet();
        return;
    }
    const actionBtn = event.target.closest('[data-share-action]');
    if (!actionBtn || actionBtn.disabled || !shareModalTarget) return;
    const action = actionBtn.dataset.shareAction;
    const rideId = shareModalTarget.rideId;
    if (action === "close") closeShareSheet();
    else if (action === "arrive") arriveAtShareRider(rideId);
    else if (action === "verify") verifySharePin(rideId);
    else if (action === "skip") skipShareRider(rideId);
    else if (action === "drop") completeRideJob(rideId);
    else if (action === "drop-remote") dropRemotePassenger();
}

function handleShareSheetInput(event) {
    const box = event.target.closest('.sheet-pin-box');
    if (!box) return;
    const boxes = Array.from(document.querySelectorAll('#share-sheet-body .sheet-pin-box'));
    const index = boxes.indexOf(box);
    const digit = box.value.replace(/[^\d]/g, "");
    box.value = digit ? digit.charAt(digit.length - 1) : "";
    if (box.value && index < boxes.length - 1) boxes[index + 1].focus();
    const pin = boxes.map((b) => b.value).join("");
    if (/^\d{4}$/.test(pin) && shareModalTarget?.type === "app") verifySharePin(shareModalTarget.rideId);
}

function handleShareSheetKeydown(event) {
    const box = event.target.closest('.sheet-pin-box');
    if (!box || event.key !== "Backspace" || box.value) return;
    const boxes = Array.from(document.querySelectorAll('#share-sheet-body .sheet-pin-box'));
    const index = boxes.indexOf(box);
    if (index > 0) {
        boxes[index - 1].value = "";
        boxes[index - 1].focus();
        event.preventDefault();
    }
}

function handleShareSheetPaste(event) {
    const box = event.target.closest('.sheet-pin-box');
    if (!box) return;
    event.preventDefault();
    const pasted = (event.clipboardData || window.clipboardData).getData('text').replace(/[^\d]/g, "");
    if (pasted.length < 4) return;
    const boxes = Array.from(document.querySelectorAll('#share-sheet-body .sheet-pin-box'));
    boxes.forEach((b, i) => { b.value = pasted.charAt(i) || ""; });
    boxes[3]?.focus();
    if (shareModalTarget?.type === "app") verifySharePin(shareModalTarget.rideId);
}

function showLifecyclePanel(status, rideData = currentRide) {
    if (isShareChildRide(rideData) && isShareRideOnBoard(rideData)) {
        hideLifecyclePanel();
        renderLifecycleState(status, rideData);
        return;
    }
    lifecyclePanel.classList.remove('d-none');
    renderLifecycleState(status, rideData);
}

function hideLifecyclePanel() {
    lifecyclePanel.classList.add('d-none');
}

let lastDriverMarkerFixAt = null;
let driverPendingOutlierPosition = null;
let driverLastAcceptedFixAt = null;
let lastRawPosition = null;

// Rejects a single noisy GPS/network-location fix on the driver's own
// marker instead of snapping to it: if the implied speed since the last
// accepted RAW fix is implausible, hold position. Comparing raw-to-raw
// (instead of raw-to-road-snapped) avoids false outlier triggers and false
// perpendicular vectors when the road snap offset is 20-50m.
function filterOwnPositionOutlier(rawPosition, now) {
    if (!lastRawPosition) {
        driverLastAcceptedFixAt = now;
        return rawPosition;
    }

    const elapsedSeconds = driverLastAcceptedFixAt
        ? Math.max(1, (now - driverLastAcceptedFixAt) / 1000)
        : 5;
    const jumpDistanceMeters = distanceMeters(lastRawPosition, rawPosition);
    const impliedSpeedMps = jumpDistanceMeters / elapsedSeconds;

    if (impliedSpeedMps <= DRIVER_MAX_PLAUSIBLE_SPEED_MPS) {
        driverPendingOutlierPosition = null;
        driverLastAcceptedFixAt = now;
        return rawPosition;
    }

    if (driverPendingOutlierPosition
        && distanceMeters(driverPendingOutlierPosition, rawPosition) <= DRIVER_OUTLIER_CONFIRM_RADIUS_METERS) {
        driverPendingOutlierPosition = null;
        driverLastAcceptedFixAt = now;
        return rawPosition;
    }

    driverPendingOutlierPosition = rawPosition;
    return lastRawPosition;
}

let driverIntervalEma = null;

let lastDriverCameraPanAt = 0;

function calculateForwardLookingCenter(position, heading, aheadMeters = 70) {
    if (!position || heading == null || !Number.isFinite(position.lat) || !Number.isFinite(position.lng)) return position;
    const rad = (heading * Math.PI) / 180;
    const dLat = (aheadMeters * Math.cos(rad)) / 111320;
    const cosLat = Math.cos((position.lat * Math.PI) / 180);
    const dLng = (aheadMeters * Math.sin(rad)) / (111320 * (Math.abs(cosLat) > 0.001 ? cosLat : 1));
    return {
        lat: position.lat + dLat,
        lng: position.lng + dLng
    };
}

function calculateOptimalNavZoom(speedKmh, distToTargetMeters = null) {
    if (distToTargetMeters != null && distToTargetMeters < 250) {
        return 16.2;
    }
    if (speedKmh > 55) return 15.2;
    if (speedKmh > 35) return 15.5;
    if (speedKmh > 15) return 15.8;
    return 16.0;
}

function updateDriverNavigationCameraTracking(markerPosition, vehicleHeading, speedMps = 0) {
    if (!map || driverUserInteracted || !navigationModeEnabled) return;

    const speedKmh = (speedMps || 0) * 3.6;
    const aheadMeters = Math.min(85, Math.max(45, speedKmh * 1.4));
    const forwardCenter = calculateForwardLookingCenter(markerPosition, vehicleHeading, aheadMeters);

    const now = performance.now();
    const bounds = map.getBounds?.();
    if (!bounds) {
        if (now - lastDriverCameraPanAt > 1500) {
            map.panTo(forwardCenter);
            lastDriverCameraPanAt = now;
        }
        return;
    }

    const ne = bounds.getNorthEast();
    const sw = bounds.getSouthWest();
    const latSpan = ne.lat() - sw.lat();
    const lngSpan = ne.lng() - sw.lng();

    // Inner 55% safe zone: 22.5% margin from borders to anticipate vehicle movement
    const safeNorth = ne.lat() - latSpan * 0.22;
    const safeSouth = sw.lat() + latSpan * 0.22;
    const safeEast = ne.lng() - lngSpan * 0.22;
    const safeWest = sw.lng() + lngSpan * 0.22;

    const isOutsideSafeZone =
        forwardCenter.lat > safeNorth ||
        forwardCenter.lat < safeSouth ||
        forwardCenter.lng > safeEast ||
        forwardCenter.lng < safeWest;

    const elapsedSincePan = now - lastDriverCameraPanAt;

    if (isOutsideSafeZone || (speedKmh > 5 && elapsedSincePan > 2400)) {
        const arrivalDistance = currentTarget ? distanceMeters(markerPosition, currentTarget.position) : null;
        const targetZoom = calculateOptimalNavZoom(speedKmh, arrivalDistance);
        const currentZoom = map.getZoom() || NAV_CAMERA_ZOOM;
        if (Math.abs(currentZoom - targetZoom) >= 0.5) {
            map.setZoom(targetZoom);
        }
        map.panTo(forwardCenter);
        lastDriverCameraPanAt = now;
    }
}

function updateDriverRouteProgressAtPosition(point) {
    if (!routeRemainingPolyline || !Array.isArray(activeRoutePath) || activeRoutePath.length < 2 || !point) return;

    if (driverHasPassedDestination) {
        routeRemainingPolyline.setPath([]);
        return;
    }

    // Check if passed destination when near the final route segments
    const dest = activeRoutePath[activeRoutePath.length - 1];
    const prev = activeRoutePath[activeRoutePath.length - 2];
    const nearEndZone = activeRoutePath.length <= 4 || driverRouteMatchIndex >= activeRoutePath.length - 4;
    const rawFrac = projectRawFractionOntoSegment(point, prev, dest);
    const distFromDest = distanceMeters(point, dest);
    if (nearEndZone && rawFrac > 1.02 && distFromDest > 6 && distFromDest <= 350) {
        // Vehicle has passed destination: latch state, hide green line, continue tracking vehicle
        driverHasPassedDestination = true;
        routeRemainingPolyline.setPath([]);
        return;
    }

    const match = resolveRouteMatch(point, lastDriverHeading);
    if (match && match.isPastDestination) {
        driverHasPassedDestination = true;
        routeRemainingPolyline.setPath([]);
        return;
    }

    // Check if vehicle is moving backward / reversing
    if (lastDriverHeading != null && match && match.heading != null) {
        const headingDiff = Math.abs(shortestHeadingDelta(match.heading, lastDriverHeading));
        if (headingDiff > 120) {
            // Reversing or moving backward: no green train
            routeRemainingPolyline.setPath([]);
            return;
        }
    }

    const index = match && match.index >= 0 ? match.index : driverRouteMatchIndex;
    if (index >= 0) {
        driverRouteMatchIndex = index;
        driverRouteMatchPoint = match?.point || point;
        if (index >= activeRoutePath.length - 1) {
            routeRemainingPolyline.setPath([]);
            return;
        }
        const remaining = [point].concat(activeRoutePath.slice(index + 1));
        if (remaining.length >= 2) {
            routeRemainingPolyline.setPath(remaining);
        } else {
            routeRemainingPolyline.setPath([]);
        }
    }
}

function animateDriverMarkerTo(position, heading = null, routePath = [], prevRouteIndex = -1, targetRouteIndex = -1) {
    if (driverMarkerAnimationFrame) cancelAnimationFrame(driverMarkerAnimationFrame);
    const current = driverMarker?.getPosition();
    const now0 = performance.now();

    const targetHeading = normalizeHeading(heading);
    const initialHeading = normalizeHeading(driverMarker?.heading ?? lastDriverHeading ?? targetHeading);

    if (!current || typeof requestAnimationFrame !== "function") {
        driverMarker?.setPosition(position);
        if (targetHeading != null) {
            driverMarker?.setHeading?.(targetHeading);
            lastDriverHeading = targetHeading;
        }
        if (Array.isArray(activeRoutePath) && activeRoutePath.length >= 2) {
            updateDriverRouteProgressAtPosition(position);
        }
        lastDriverMarkerFixAt = now0;
        if (navigationModeEnabled && !driverUserInteracted) applyNavigationCamera(position, targetHeading, true);
        return;
    }

    const start = { lat: current.lat(), lng: current.lng() };
    const latDelta = position.lat - start.lat;
    const lngDelta = position.lng - start.lng;
    if (Math.abs(latDelta) > 0.05 || Math.abs(lngDelta) > 0.05) {
        driverMarker.setPosition(position);
        if (targetHeading != null) {
            driverMarker.setHeading?.(targetHeading);
            lastDriverHeading = targetHeading;
        }
        if (Array.isArray(activeRoutePath) && activeRoutePath.length >= 2) {
            updateDriverRouteProgressAtPosition(position);
        }
        driverMarkerAnimationFrame = null;
        lastDriverMarkerFixAt = now0;
        if (navigationModeEnabled && !driverUserInteracted) applyNavigationCamera(position, targetHeading, true);
        return;
    }

    const distance = distanceMeters(start, position);
    if (distance < 0.8) {
        driverMarker.setPosition(position);
        if (targetHeading != null && initialHeading != null) {
            const nextH = smoothHeading(initialHeading, targetHeading, 0.35);
            driverMarker.setHeading?.(nextH);
            lastDriverHeading = nextH;
        } else if (targetHeading != null) {
            driverMarker.setHeading?.(targetHeading);
            lastDriverHeading = targetHeading;
        }
        if (Array.isArray(activeRoutePath) && activeRoutePath.length >= 2) {
            updateDriverRouteProgressAtPosition(position);
        }
        lastDriverMarkerFixAt = now0;
        return;
    }

    // Adaptive arrival interval using Exponential Moving Average (EMA)
    const sinceLastFix = lastDriverMarkerFixAt ? Math.max(150, now0 - lastDriverMarkerFixAt) : DRIVER_MARKER_ANIM_DEFAULT_MS;
    driverIntervalEma = driverIntervalEma ? (driverIntervalEma * 0.65 + sinceLastFix * 0.35) : sinceLastFix;
    const duration = Math.min(DRIVER_MARKER_ANIM_MAX_MS, Math.max(DRIVER_MARKER_ANIM_MIN_MS, driverIntervalEma));
    lastDriverMarkerFixAt = now0;

    const routeAnimData = (Array.isArray(routePath) && routePath.length >= 2 && prevRouteIndex >= 0 && targetRouteIndex >= prevRouteIndex)
        ? buildRouteAnimationWaypoints(start, position, routePath, prevRouteIndex, targetRouteIndex)
        : null;

    const startedAt = now0;
    const step = (now) => {
        const progress = Math.min(1, (now - startedAt) / duration);
        // Smooth linear-dominant interpolation prevents stop-and-go pulsing between consecutive GPS updates
        const eased = 0.25 * (progress < 0.5
            ? 4 * progress * progress * progress
            : 1 - Math.pow(-2 * progress + 2, 3) / 2) + 0.75 * progress;

        let framePosition;
        let segHeading = null;
        if (routeAnimData) {
            const sampled = sampleRouteAnimation(routeAnimData, eased);
            framePosition = sampled.point;
            segHeading = sampled.heading;
        } else {
            framePosition = sphericalInterpolate(start, position, eased);
        }
        driverMarker.setPosition(framePosition);

        // Synchronize route progress: erase travelled route directly behind current frame position
        if (Array.isArray(activeRoutePath) && activeRoutePath.length >= 2) {
            updateDriverRouteProgressAtPosition(framePosition);
        }

        let frameHeading = initialHeading;
        const desiredHeading = (segHeading != null) ? segHeading : targetHeading;
        if (desiredHeading != null && initialHeading != null) {
            const curDelta = shortestHeadingDelta(initialHeading, desiredHeading);
            frameHeading = normalizeHeading(initialHeading + (curDelta * eased));
            driverMarker.setHeading?.(frameHeading);
        } else if (desiredHeading != null) {
            frameHeading = desiredHeading;
            driverMarker.setHeading?.(frameHeading);
        }
        lastDriverHeading = frameHeading;

        if (navigationModeEnabled && !driverUserInteracted && firstRouteFitComplete) {
            const currentSpeedMps = duration > 0 ? (distanceMeters(start, position) / (duration / 1000)) : 0;
            updateDriverNavigationCameraTracking(framePosition, frameHeading, currentSpeedMps);
        }

        if (progress < 1) {
            driverMarkerAnimationFrame = requestAnimationFrame(step);
        } else {
            driverMarker.setPosition(position);
            // Keep the final road segment heading or targetHeading without snapping backward
            const finalHeading = (segHeading != null ? segHeading : targetHeading) ?? frameHeading ?? initialHeading;
            lastDriverHeading = finalHeading;
            if (lastDriverHeading != null) {
                driverMarker.setHeading?.(lastDriverHeading);
            }
            driverMarkerAnimationFrame = null;
        }
    };
    driverMarkerAnimationFrame = requestAnimationFrame(step);
}

let mapShell = null;
let map = null;
let driverMarker = null;
let targetMarker = null;
let routePolyline = null;
let locationWatchId = null;
let activeRideUnsubscribe = null;
let lastPosition = null;
let hasLiveGpsPosition = false;
let lastRoutePosition = null;
let lastRouteAt = 0;
let lastWritePosition = null;
let lastWriteAt = 0;
let routeRequestInFlight = false;
let routeRefreshQueued = false;
let firstRouteFitComplete = false;
let routeRetryTimer = null;
let activeRoutePath = [];
let driverRouteMatchIndex = -1;
let driverRouteMatchFraction = 0;
let driverRouteMatchPoint = null;
let driverLastRoutePathRef = null;
let driverHasPassedDestination = false;
let routeCompletedPolyline = null;
let routeRemainingPolyline = null;
let routeRevealFrame = null;
let navToggleButton = null;
let cameraAnimationFrame = null;
let lastCameraHeading = 0;
let navigationModeEnabled = readCachedNavigationModePreference();

function readCachedNavigationModePreference() {
    try {
        const cached = localStorage.getItem(DRIVER_NAV_MODE_CACHE_KEY);
        return cached === null ? true : cached === "1";
    } catch {
        return true;
    }
}

function rememberNavigationModePreference(enabled) {
    try {
        localStorage.setItem(DRIVER_NAV_MODE_CACHE_KEY, enabled ? "1" : "0");
    } catch {
        // Private browsing may block storage; navigation mode still works this session.
    }
}

function stopRouteReveal() {
    if (routeRevealFrame) {
        cancelAnimationFrame(routeRevealFrame);
        routeRevealFrame = null;
    }
}

function clearRoute() {
    stopRouteReveal();
    if (routePolyline?.setMap) routePolyline.setMap(null);
    routePolyline = null;
    if (routeCompletedPolyline?.setMap) routeCompletedPolyline.setMap(null);
    routeCompletedPolyline = null;
    if (routeRemainingPolyline?.setMap) routeRemainingPolyline.setMap(null);
    routeRemainingPolyline = null;
    activeRoutePath = [];
    driverRouteMatchIndex = -1;
    driverRouteMatchFraction = 0;
    driverRouteMatchPoint = null;
    driverLastRoutePathRef = null;
    driverHasPassedDestination = false;
}

function clearTarget() {
    if (targetMarker?.setMap) targetMarker.setMap(null);
    targetMarker = null;
    clearRoute();
    currentTarget = null;
    currentTargetKey = "";
    firstRouteFitComplete = false;
    if (routeRetryTimer) {
        window.clearTimeout(routeRetryTimer);
        routeRetryTimer = null;
    }
    resetCameraToOverview();
    updateGoogleMapsNavButtonVisibility();
    updateDriverRecenterVisibility();
}

function scheduleRouteRetry() {
    if (routeRetryTimer) window.clearTimeout(routeRetryTimer);
    routeRetryTimer = window.setTimeout(() => {
        routeRetryTimer = null;
        if (lastPosition && currentTarget) refreshRoute(lastPosition, true);
    }, 20000);
}

let ensureMapPromise = null;
let mapRetryTimer = null;
let mapRetryCount = 0;
const MAX_MAP_RETRIES = 6;

function scheduleMapAutoRetry(position) {
    if (map || mapRetryTimer) return;
    if (mapRetryCount >= MAX_MAP_RETRIES) {
        showMessage(
            "Map could not load",
            "Check your internet connection and tap 'Retry Map' to reload the map.",
            "map"
        );
        return;
    }
    mapRetryCount++;
    const delay = Math.min(8000, 1200 * Math.pow(1.35, mapRetryCount));
    console.log(`[driver-service] Scheduling auto map retry #${mapRetryCount} in ${Math.round(delay)}ms...`);
    mapRetryTimer = window.setTimeout(() => {
        mapRetryTimer = null;
        if (!map) {
            ensureMap(lastPosition || position || getInitialDriverLocation()).catch(() => {});
        }
    }, delay);
}

async function ensureMap(position) {
    if (map) return map;
    if (ensureMapPromise) return ensureMapPromise;

    ensureMapPromise = (async () => {
        try {
            mapShell = await createRideMapSurface(mapHost, {
                center: position || lastPosition || getInitialDriverLocation(),
                zoom: 17,
                minZoom: 9,
                maxZoom: 21,
                zoomControl: true,
                fullscreenControl: true,
                gestureHandling: "greedy",
                enableCameraRotation: true
            });
            map = mapShell.map;
            hideMessage();
            ensureNavToggleButton();
            ensureGoogleMapsNavButton();
            ensureDriverRecenterButton();
            map.addListener("dragstart", () => {
                driverUserInteracted = true;
                updateDriverRecenterVisibility();
            });
            map.addListener("zoom_changed", () => {
                driverUserInteracted = true;
                updateDriverRecenterVisibility();
            });
            if (mapRetryTimer) {
                window.clearTimeout(mapRetryTimer);
                mapRetryTimer = null;
            }
            mapRetryCount = 0;
            return map;
        } catch (error) {
            console.error("Driver Google Map failed to load:", error);
            setGpsState("error", "MAP");
            showMessage(
                "Map loading paused",
                "Retrying map connection automatically... Check your network connection if this persists.",
                "map"
            );
            scheduleMapAutoRetry(position);
            throw error;
        } finally {
            ensureMapPromise = null;
        }
    })();

    return ensureMapPromise;
}

function stopCameraAnimation() {
    if (cameraAnimationFrame) {
        cancelAnimationFrame(cameraAnimationFrame);
        cameraAnimationFrame = null;
    }
}

// Rotates + tilts the camera so the driver's direction of travel always
// points "up" on screen (heading-up navigation), following the driver from
// pickup to drop-off the same way Google Maps / Uber turn-by-turn does.
// Only takes effect once the driver actually has somewhere to drive to -
// while idle the map stays flat and north-up.
function applyNavigationCamera(position, heading, instant = false) {
    if (!map || !navigationModeEnabled || !position || (driverUserInteracted && !instant)) return;
    if (!currentTarget || !firstRouteFitComplete) return;

    stopCameraAnimation();
    const forwardCenter = calculateForwardLookingCenter(position, heading, 65);
    const targetZoom = calculateOptimalNavZoom(0, currentTarget ? distanceMeters(position, currentTarget.position) : null);
    
    if (instant) {
        map.panTo(forwardCenter);
        if (Math.abs((map.getZoom() || NAV_CAMERA_ZOOM) - targetZoom) >= 0.5) {
            map.setZoom(targetZoom);
        }
        return;
    }

    map.panTo(forwardCenter);
    if (Math.abs((map.getZoom() || NAV_CAMERA_ZOOM) - targetZoom) >= 0.5) {
        map.setZoom(targetZoom);
    }
}

function resetCameraToOverview() {
    stopCameraAnimation();
    if (!map || !map.moveCamera) return;
    map.moveCamera({
        center: lastPosition || map.getCenter?.(),
        heading: 0,
        tilt: 0,
        zoom: map.getZoom() || 16
    });
    lastCameraHeading = 0;
}

function setNavigationMode(enabled) {
    navigationModeEnabled = enabled;
    rememberNavigationModePreference(enabled);
    navToggleButton?.classList.toggle("is-active", enabled);
    navToggleButton?.setAttribute("aria-pressed", String(enabled));
    if (navToggleButton) navToggleButton.title = enabled ? "Navigation mode: on (tap for map view)" : "Map view (tap for navigation mode)";

    if (!map) return;
    if (enabled && currentTarget && lastPosition) {
        applyNavigationCamera(lastPosition, lastDriverHeading, true);
    } else {
        resetCameraToOverview();
    }
}

function ensureNavToggleButton() {
    if (navToggleButton) return;

    const existingBtn = document.getElementById("driver-nav-toggle-btn");
    if (existingBtn) {
        navToggleButton = existingBtn;
        navToggleButton.onclick = () => setNavigationMode(!navigationModeEnabled);
        setNavigationMode(navigationModeEnabled);
        return;
    }

    if (!mapHost?.parentElement) return;

    navToggleButton = document.createElement("button");
    navToggleButton.id = "driver-nav-toggle-btn";
    navToggleButton.type = "button";
    navToggleButton.className = "driver-nav-toggle-btn";
    navToggleButton.setAttribute("aria-label", "Toggle navigation camera");
    navToggleButton.innerHTML = '<span class="driver-nav-toggle-icon" aria-hidden="true"></span>';
    navToggleButton.onclick = () => setNavigationMode(!navigationModeEnabled);
    mapHost.parentElement.appendChild(navToggleButton);
    setNavigationMode(navigationModeEnabled);
}

let googleMapsNavBtn = null;
function ensureGoogleMapsNavButton() {
    if (googleMapsNavBtn) return;
    googleMapsNavBtn = document.getElementById("driver-open-gmaps-btn");
    if (googleMapsNavBtn) {
        googleMapsNavBtn.onclick = () => {
            if (currentTarget?.position) {
                openGoogleMapsNavigation(
                    currentTarget.position.lat,
                    currentTarget.position.lng,
                    currentTarget.place || "Destination"
                );
            }
        };
    }
}

function updateGoogleMapsNavButtonVisibility() {
    ensureGoogleMapsNavButton();
    const shouldShow = Boolean(currentTarget?.position);
    const wrapper = document.getElementById("driver-gmaps-nav-wrapper");
    if (wrapper) {
        wrapper.classList.toggle("d-none", !shouldShow);
    }
    if (googleMapsNavBtn) {
        googleMapsNavBtn.classList.toggle("d-none", !shouldShow);
    }
}

let driverRecenterBtn = null;
let driverUserInteracted = false;
let driverUserInteractionTimer = null;

function updateDriverRecenterVisibility() {
    if (driverRecenterBtn) {
        driverRecenterBtn.classList.toggle("d-none", !driverUserInteracted || !currentTarget);
    }
    if (driverUserInteracted) {
        if (driverUserInteractionTimer) clearTimeout(driverUserInteractionTimer);
        driverUserInteractionTimer = setTimeout(() => {
            driverUserInteracted = false;
            updateDriverRecenterVisibility();
        }, 15000);
    }
}

function ensureDriverRecenterButton() {
    if (driverRecenterBtn) return;
    const existing = document.getElementById("driver-recenter-btn");
    if (existing) {
        driverRecenterBtn = existing;
    } else if (mapHost?.parentElement) {
        driverRecenterBtn = document.createElement("button");
        driverRecenterBtn.id = "driver-recenter-btn";
        driverRecenterBtn.type = "button";
        driverRecenterBtn.className = "driver-recenter-btn d-none";
        driverRecenterBtn.setAttribute("aria-label", "Recenter on your vehicle");
        driverRecenterBtn.innerHTML = `
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="me-1" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/>
                <circle cx="12" cy="12" r="3"/>
                <line x1="12" y1="2" x2="12" y2="5"/>
                <line x1="12" y1="19" x2="12" y2="22"/>
                <line x1="2" y1="12" x2="5" y2="12"/>
                <line x1="19" y1="12" x2="22" y2="12"/>
            </svg>
            <span>Recenter</span>
        `;
        mapHost.parentElement.appendChild(driverRecenterBtn);
    }
    if (driverRecenterBtn) {
        driverRecenterBtn.onclick = () => {
            driverUserInteracted = false;
            updateDriverRecenterVisibility();
            if (lastPosition) {
                applyNavigationCamera(lastPosition, lastDriverHeading, true);
            }
        };
    }
}

function upsertDriverMarker(position, heading = null, routePath = [], prevRouteIndex = -1, targetRouteIndex = -1) {
    if (!map || !window.google?.maps) return;

    try {
        if (!driverMarker) {
            driverMarker = new RotatingVehicleMarker({
                map,
                position,
                title: "Your live location",
                vehicleType: inferVehicleType(currentUser),
                heading,
                zIndex: 1000,
                live: true
            });
            lastDriverHeading = normalizeHeading(heading) ?? lastDriverHeading;
            lastDriverMarkerFixAt = performance.now();
            if (navigationModeEnabled && currentTarget) applyNavigationCamera(position, heading, true);
            return;
        }

        animateDriverMarkerTo(position, heading, routePath, prevRouteIndex, targetRouteIndex);
    } catch (markerErr) {
        console.warn("[driver-service] Failed to upsert driver marker:", markerErr);
    }
}

function getTargetMarkerIcon(kind) {
    const maps = window.google.maps;
    const isPickup = kind === "pickup";
    const iconUrl = isPickup
        ? "/assets/icons/webicons/passenger-pickup-marker.png"
        : "/assets/icons/webicons/destination-flag-marker.png";
    return {
        url: iconUrl,
        scaledSize: new maps.Size(40, 50),
        anchor: new maps.Point(20, 48)
    };
}

function upsertTargetMarker() {
    if (!map || !currentTarget || !window.google?.maps) return;

    const markerIcon = getTargetMarkerIcon(currentTarget.kind);

    if (!targetMarker) {
        targetMarker = new window.google.maps.Marker({
            map,
            position: currentTarget.position,
            title: currentTarget.place,
            icon: markerIcon,
            animation: window.google.maps.Animation.DROP,
            zIndex: 900
        });
        return;
    }

    targetMarker.setPosition(currentTarget.position);
    targetMarker.setTitle(currentTarget.place);
    targetMarker.setIcon(markerIcon);
    targetMarker.setLabel(null);
}


let shareTripUnsubscribe = null;

let shareStopMarkers = new Map();
let lastShareStopOrderHash = "";
let lastShareRoutePositionBucket = "";
let shareRouteRequestInFlight = false;
let shareReturnToFollowTimer = null;
let lastKnownShareStops = [];

function clearShareMapState() {
    if (shareTripUnsubscribe) {
        shareTripUnsubscribe();
        shareTripUnsubscribe = null;
    }
    shareStopMarkers.forEach((marker) => {
        if (marker?.setMap) marker.setMap(null);
    });
    shareStopMarkers.clear();
    lastShareStopOrderHash = "";
    lastShareRoutePositionBucket = "";
    shareRouteRequestInFlight = false;
    lastKnownShareStops = [];
    if (shareReturnToFollowTimer) {
        clearTimeout(shareReturnToFollowTimer);
        shareReturnToFollowTimer = null;
    }
}

function getShareStopMarkerIcon(stop, sequenceNum, isNext) {
    const seatOrder = Number(stop.seatOrder) || 1;
    const colors = {
        1: "#2563eb",
        2: "#d97706",
        3: "#7c3aed"
    };
    const color = colors[seatOrder] || "#10b981";
    const isPickup = stop.kind === "pickup";
    const width = isNext ? 44 : 34;
    const height = isNext ? 54 : 42;
    const iconPath = isPickup
        ? `<path d="M${width / 2} ${height * 0.22}l-${width * 0.16} ${height * 0.14}h${width * 0.1}v${height * 0.14}h${width * 0.12}v-${height * 0.14}h${width * 0.1}z" fill="${color}"/>`
        : `<path d="M${width * 0.35} ${height * 0.2}h${width * 0.3}l-${width * 0.08} ${height * 0.1} ${width * 0.08} ${height * 0.1}h-${width * 0.3}v${height * 0.14}h-${width * 0.05}v-${height * 0.34}h${width * 0.05}z" fill="${color}"/>`;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        + `<path d="M${width / 2} 0C${width * 0.22} 0 0 ${height * 0.18} 0 ${height * 0.4}c0 ${height * 0.3} ${width / 2} ${height * 0.6} ${width / 2} ${height * 0.6}s${width / 2}-${height * 0.3} ${width / 2}-${height * 0.6}C${width} ${height * 0.18} ${width * 0.78} 0 ${width / 2} 0z" fill="${color}" stroke="#ffffff" stroke-width="${isNext ? 3 : 2}"/>`
        + `<circle cx="${width / 2}" cy="${height * 0.38}" r="${width * 0.32}" fill="#ffffff"/>`
        + iconPath
        + `<text x="${width / 2}" y="${height * 0.44}" font-family="system-ui,-apple-system,sans-serif" font-size="${isNext ? 13 : 11}" font-weight="700" fill="${color}" text-anchor="middle" dominant-baseline="middle">${sequenceNum}</text>`
        + `</svg>`;

    return {
        url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
        scaledSize: new window.google.maps.Size(width, height),
        anchor: new window.google.maps.Point(width / 2, height)
    };
}

function highlightShareRiderCard(rideId) {
    if (!rideId) return;
    const container = document.getElementById('share-mcard-riders-container');
    if (!container) return;
    const card = container.querySelector(`[data-ride-id="${rideId}"]`) || container.querySelector('.share-rider-card');
    if (card) {
        card.style.transition = 'all 0.3s ease';
        card.style.outline = '2px solid #2563eb';
        card.style.backgroundColor = '#eff6ff';
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        setTimeout(() => {
            card.style.outline = 'none';
            card.style.backgroundColor = '';
        }, 2000);
    }
}

function renderShareStopMarkers(remainingStops) {
    if (!map || !window.google?.maps || !Array.isArray(remainingStops)) return;

    const onboardCount = Array.from(shareChildRides.values()).filter(isShareRideOnBoard).length + (Number(shareTripData?.remoteOnBoard) || 0);
    const isFirstSharePickup = (onboardCount === 0) && remainingStops.length > 0 && remainingStops[0].kind === "pickup" && (shareChildRides.size <= 1);
    const stopsToRender = isFirstSharePickup ? [remainingStops[0]] : remainingStops;

    const currentKeys = new Set();
    const isNewStopAdded = stopsToRender.length > lastKnownShareStops.length;
    lastKnownShareStops = stopsToRender;

    stopsToRender.forEach((stop, index) => {
        const seq = index + 1;
        const isNext = index === 0;
        const stopLat = Number(stop.lat);
        const stopLng = Number(stop.lng);
        if (!Number.isFinite(stopLat) || !Number.isFinite(stopLng)) return;

        const key = `${stop.rideId || 'stop'}:${stop.kind}:${stopLat.toFixed(5)},${stopLng.toFixed(5)}`;
        currentKeys.add(key);
        const pos = { lat: stopLat, lng: stopLng };
        const icon = getShareStopMarkerIcon(stop, seq, isNext);
        const title = `${isNext ? 'Next: ' : ''}${stop.kind === 'pickup' ? 'Pickup' : 'Drop'} ${seq} — ${stop.name || 'Passenger'}`;

        const existing = shareStopMarkers.get(key);
        if (existing) {
            existing.setPosition(pos);
            existing.setIcon(icon);
            existing.setTitle(title);
            existing.setZIndex(isNext ? 950 : 910 - seq);
        } else {
            const marker = new window.google.maps.Marker({
                map,
                position: pos,
                title,
                icon,
                zIndex: isNext ? 950 : 910 - seq,
                animation: window.google.maps.Animation.DROP
            });
            marker.addListener('click', () => {
                highlightShareRiderCard(stop.rideId);
            });
            shareStopMarkers.set(key, marker);

            const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!prefersReducedMotion && map) {
                const pulseCircle = new window.google.maps.Circle({
                    map,
                    center: pos,
                    radius: 30,
                    strokeColor: stop.kind === 'pickup' ? '#2563eb' : '#d97706',
                    strokeOpacity: 0.8,
                    strokeWeight: 2,
                    fillColor: stop.kind === 'pickup' ? '#3b82f6' : '#f59e0b',
                    fillOpacity: 0.35,
                    zIndex: 905
                });
                const pulseStart = performance.now();
                const animatePulse = (now) => {
                    const elapsed = now - pulseStart;
                    if (elapsed < 3000) {
                        const frac = (elapsed % 1000) / 1000;
                        pulseCircle.setRadius(20 + frac * 40);
                        pulseCircle.setOptions({
                            strokeOpacity: 0.8 * (1 - frac),
                            fillOpacity: 0.35 * (1 - frac)
                        });
                        requestAnimationFrame(animatePulse);
                    } else {
                        pulseCircle.setMap(null);
                    }
                };
                requestAnimationFrame(animatePulse);

                if (isNewStopAdded && lastPosition) {
                    const bounds = new window.google.maps.LatLngBounds();
                    bounds.extend(lastPosition);
                    bounds.extend(pos);
                    map.fitBounds(bounds, { top: 90, right: 45, bottom: 80, left: 45 });
                    if (shareReturnToFollowTimer) clearTimeout(shareReturnToFollowTimer);
                    shareReturnToFollowTimer = setTimeout(() => {
                        shareReturnToFollowTimer = null;
                        if (navigationModeEnabled && lastPosition) {
                            applyNavigationCamera(lastPosition, lastDriverHeading, true);
                        }
                    }, 4000);
                }
            }
        }
    });

    shareStopMarkers.forEach((marker, key) => {
        if (!currentKeys.has(key)) {
            marker.setMap(null);
            shareStopMarkers.delete(key);
        }
    });
}

async function refreshShareRoute(position, remainingStops, force = false) {
    if (!map || !window.google?.maps || !Array.isArray(remainingStops) || remainingStops.length === 0 || !position) return;

    const onboardCount = Array.from(shareChildRides.values()).filter(isShareRideOnBoard).length + (Number(shareTripData?.remoteOnBoard) || 0);
    const isFirstSharePickup = (onboardCount === 0) && remainingStops.length > 0 && remainingStops[0].kind === "pickup" && (shareChildRides.size <= 1);

    if (remainingStops.length === 1 || isFirstSharePickup) {
        const single = remainingStops[0];
        currentTarget = {
            kind: single.kind,
            position: { lat: Number(single.lat), lng: Number(single.lng) },
            place: single.name || (single.kind === "pickup" ? "Passenger pickup" : "Passenger drop")
        };
        currentTargetKey = `${single.kind}:${single.lat}:${single.lng}`;
        routeLabel.innerText = single.kind === "pickup" ? "Next: Pickup" : "Next: Drop";
        routePlace.innerText = single.name || (single.kind === "pickup" ? "Passenger pickup" : "Passenger drop");
        statusText.innerText = single.kind === "pickup" ? `Next: Pickup — ${single.name || 'Passenger'}` : `Next: Drop — ${single.name || 'Passenger'}`;
        refreshRoute(position, force);
        return;
    }

    const stopOrderHash = remainingStops.map(s => `${s.rideId || ''}:${s.kind}:${s.lat},${s.lng}`).join("|");
    const positionBucket = `${Math.round(position.lat * 4000)}:${Math.round(position.lng * 4000)}`;

    if (!force && stopOrderHash === lastShareStopOrderHash && positionBucket === lastShareRoutePositionBucket && activeRoutePath.length) {
        return;
    }

    if (shareRouteRequestInFlight) return;
    shareRouteRequestInFlight = true;

    try {
        let fullPath = [];
        let totalDistanceKm = 0;
        let totalDurationMinutes = 0;

        let currentOrigin = position;
        for (let i = 0; i < remainingStops.length; i++) {
            const nextStop = { lat: Number(remainingStops[i].lat), lng: Number(remainingStops[i].lng) };
            const legDetails = await fetchRoadRouteDetails(currentOrigin, nextStop);
            if (legDetails && Array.isArray(legDetails.routePath) && legDetails.routePath.length) {
                if (fullPath.length > 0) {
                    fullPath = fullPath.concat(legDetails.routePath.slice(1));
                } else {
                    fullPath = fullPath.concat(legDetails.routePath);
                }
                totalDistanceKm += Number(legDetails.distanceKm || 0);
                totalDurationMinutes += Number(legDetails.durationMinutes || 0);
            }
            currentOrigin = nextStop;
        }

        if (fullPath.length >= 2) {
            lastShareStopOrderHash = stopOrderHash;
            lastShareRoutePositionBucket = positionBucket;
            hideRouteWarning();
            drawRoute(fullPath);
            updateRouteMetrics({
                distanceKm: totalDistanceKm,
                durationMinutes: totalDurationMinutes
            });
        }
    } catch (error) {
        console.warn("Share road route lookup error:", error);
    } finally {
        shareRouteRequestInFlight = false;
    }
}

function drawDashedRoute(path) {
    if (!map || !Array.isArray(path) || path.length < 2 || !window.google?.maps) return;
    clearRoute();
    activeRoutePath = path;
    const lineSymbol = {
        path: "M 0,-1 0,1",
        strokeOpacity: 1,
        scale: 4
    };
    routeRemainingPolyline = new window.google.maps.Polyline({
        map,
        path,
        strokeOpacity: 0,
        strokeColor: ROUTE_PROGRESS_REMAINING_COLOR,
        icons: [{
            icon: lineSymbol,
            offset: "0",
            repeat: "20px"
        }],
        zIndex: 500
    });
    fitActiveRoute(path);
}


function fitActiveRoute(path) {
    if (!map || !currentTarget || firstRouteFitComplete || !window.google?.maps) return;

    const bounds = new window.google.maps.LatLngBounds();
    path.forEach((point) => bounds.extend(point));
    bounds.extend(currentTarget.position);
    if (lastPosition) bounds.extend(lastPosition);
    map.fitBounds(bounds, { top: 110, right: 42, bottom: 70, left: 42 });
    firstRouteFitComplete = true;

    if (navigationModeEnabled && lastPosition) {
        window.setTimeout(() => applyNavigationCamera(lastPosition, lastDriverHeading, true), 900);
    }
}

// Animates the route being "drawn" onto the map point by point instead of
// appearing all at once, the first time it's calculated (or after a full
// reroute). Per-tick progress splitting (updateDriverRouteProgress) takes
// over once this finishes.
function revealRoute(path) {
    stopRouteReveal();
    if (!routeRemainingPolyline || !Array.isArray(path) || path.length < 2) return;

    const startedAt = performance.now();
    const step = (now) => {
        const progress = Math.min(1, (now - startedAt) / ROUTE_REVEAL_ANIM_MS);
        const pointCount = Math.max(2, Math.round(path.length * progress));
        routeRemainingPolyline.setPath(path.slice(0, pointCount));
        if (progress < 1) {
            routeRevealFrame = requestAnimationFrame(step);
        } else {
            routeRemainingPolyline.setPath(path);
            routeRevealFrame = null;
            updateDriverRouteProgress();
        }
    };
    routeRevealFrame = requestAnimationFrame(step);
}

function splitDriverRoutePathAtMatch(path, matchIndex, matchPoint) {
    if (!Array.isArray(path) || path.length < 2) {
        return { completed: [], remaining: path || [] };
    }
    const index = Number.isInteger(matchIndex) && matchIndex >= 0
        ? Math.max(0, Math.min(path.length - 2, matchIndex))
        : 0;
    const anchor = matchPoint || path[index];
    const completed = path.slice(0, index + 1).concat([anchor]);
    const remaining = [anchor].concat(path.slice(index + 1));
    return { completed, remaining };
}

// Splits the driver's own route into a muted "completed" segment behind
// them and a highlighted "remaining" segment ahead, updated on every GPS
// tick when not actively interpolating across animation frames.
function updateDriverRouteProgress() {
    if (!routeCompletedPolyline || !routeRemainingPolyline || routeRevealFrame) return;
    if (driverHasPassedDestination) {
        if (routeCompletedPolyline) routeCompletedPolyline.setPath([]);
        routeRemainingPolyline.setPath([]);
        return;
    }
    // While marker animation is active, updateDriverRouteProgressAtPosition(framePosition)
    // trims the green line on every frame so it never jumps ahead of the moving vehicle.
    if (driverMarkerAnimationFrame) return;
    if (driverRouteMatchIndex < 0 || !activeRoutePath.length) return;

    const { remaining } = splitDriverRoutePathAtMatch(
        activeRoutePath,
        driverRouteMatchIndex,
        driverRouteMatchPoint
    );
    if (routeCompletedPolyline) routeCompletedPolyline.setPath([]);
    routeRemainingPolyline.setPath(remaining);
}

function drawRoute(path) {
    if (!map || !Array.isArray(path) || path.length < 2 || !window.google?.maps) return;

    clearRoute();
    activeRoutePath = path;
    routeCompletedPolyline = new window.google.maps.Polyline({
        map,
        path: [],
        strokeColor: ROUTE_PROGRESS_COMPLETED_COLOR,
        strokeOpacity: 0,
        strokeWeight: 0,
        zIndex: 499
    });
    routeRemainingPolyline = new window.google.maps.Polyline({
        map,
        path: [],
        strokeColor: ROUTE_PROGRESS_REMAINING_COLOR,
        strokeOpacity: 0.96,
        strokeWeight: 6,
        zIndex: 500
    });
    revealRoute(path);
    fitActiveRoute(path);

    // Immediately snap the driver marker onto the newly loaded route and broadcast
    // the authoritative polyline + road-snapped position to the backend so the
    // passenger map updates in lockstep without waiting for the next GPS tick.
    const refPos = lastRawPosition || lastPosition;
    if (refPos) {
        const match = resolveRouteMatch(refPos, lastDriverHeading);
        if (match) {
            if (match.heading != null) {
                lastDriverHeading = match.heading;
            }
            upsertDriverMarker(match.point, lastDriverHeading, activeRoutePath, -1, match.index);
            if (currentRideId) {
                const syncPos = {
                    ...lastPosition,
                    lat: match.point.lat,
                    lng: match.point.lng,
                    driverHeading: lastDriverHeading
                };
                writeDriverLocation(syncPos, { immediate: true }).catch(() => {});
            }
        } else if (currentRideId && lastPosition) {
            writeDriverLocation(lastPosition, { immediate: true }).catch(() => {});
        }
    }
}

let driverOffRouteCount = 0;

// Finds where on the known route the driver's own vehicle currently is,
// snapping onto it (see matchPositionToRoute above) so this driver's own
// marker renders on the road instead of drifting off it, and so its heading
// tracks the route's direction instead of flipping backward on GPS jitter.
// Returns null when there's no usable route (falls back to GPS heading).
function resolveRouteMatch(position, vehicleHeading = null) {
    if (driverLastRoutePathRef !== activeRoutePath) {
        driverRouteMatchIndex = -1;
        driverRouteMatchFraction = 0;
        driverLastRoutePathRef = activeRoutePath;
        driverOffRouteCount = 0;
        driverHasPassedDestination = false;
    }
    if (driverHasPassedDestination && Array.isArray(activeRoutePath) && activeRoutePath.length >= 2) {
        const destPt = activeRoutePath[activeRoutePath.length - 1];
        const distFromDest = distanceMeters(position, destPt);
        if (distFromDest > 6) {
            driverRouteMatchIndex = activeRoutePath.length - 1;
            driverRouteMatchFraction = 1.0;
            driverRouteMatchPoint = position;
            return {
                index: activeRoutePath.length - 1,
                fraction: 1.0,
                point: position,
                distanceMeters: distFromDest,
                heading: normalizeHeading(vehicleHeading) ?? lastDriverHeading,
                isPastDestination: true,
                score: 0
            };
        }
    }
    const match = matchPositionToRoute(
        position,
        activeRoutePath,
        driverRouteMatchIndex,
        vehicleHeading,
        driverRouteMatchFraction
    );
    if (!match) {
        if (driverRouteMatchIndex >= 0 && driverOffRouteCount < 3) {
            driverOffRouteCount += 1;
            return {
                index: driverRouteMatchIndex,
                fraction: driverRouteMatchFraction,
                point: driverRouteMatchPoint || position,
                heading: lastDriverHeading,
                distanceMeters: 0,
                score: 0
            };
        }
        driverRouteMatchIndex = -1;
        driverRouteMatchFraction = 0;
        driverRouteMatchPoint = null;
        driverOffRouteCount = 0;
        return null;
    }
    driverOffRouteCount = 0;
    if (match.isPastDestination) {
        driverHasPassedDestination = true;
    }
    driverRouteMatchIndex = match.index;
    driverRouteMatchFraction = match.fraction ?? 0;
    driverRouteMatchPoint = match.point;
    return match;
}

function buildLocationTelemetry(coords, browserCoords, previousRawPosition, previousHeading) {
    const telemetry = {};
    const moved = previousRawPosition ? distanceMeters(previousRawPosition, coords) : 0;
    const speed = Number(browserCoords?.speed);
    const hasSpeed = Number.isFinite(speed) && speed >= 0;
    const isMoving = hasSpeed
        ? (speed >= 0.8 && (previousRawPosition == null || moved >= 1.5))
        : moved >= DRIVER_HEADING_MIN_DISTANCE_METERS;
    const rawGpsHeading = normalizeHeading(browserCoords?.heading);
    const reliableGpsHeading = (isMoving && rawGpsHeading != null && rawGpsHeading !== 0 && hasSpeed && speed >= 1.0)
        ? rawGpsHeading
        : null;

    const motionBearing = (isMoving && previousRawPosition && moved >= 2.5)
        ? calculateBearing(previousRawPosition, coords)
        : null;

    const hintHeading = reliableGpsHeading ?? motionBearing ?? normalizeHeading(previousHeading);
    const routeMatch = currentTarget ? resolveRouteMatch(coords, hintHeading) : null;

    // Road-aligned & true movement heading hierarchy:
    // 1. When on-route (within 35m and not past destination) and not diverging/reversing (> 65 deg),
    //    align longitudinal axis with road segment tangent so driver and passenger markers match road geometry.
    // 2. Otherwise use hardware GPS bearing or consecutive coordinate motion bearing when moving.
    // 3. Retain previous valid heading when stationary or low speed (prevent erratic rotation).
    let heading = null;
    if (isMoving) {
        const rawMoveHeading = reliableGpsHeading ?? motionBearing;
        const onRoadCorridor = routeMatch && !routeMatch.isPastDestination && routeMatch.heading != null && (routeMatch.distanceMeters ?? 0) <= 35;
        if (onRoadCorridor && (rawMoveHeading == null || Math.abs(shortestHeadingDelta(routeMatch.heading, rawMoveHeading)) <= 65)) {
            heading = routeMatch.heading;
        } else {
            heading = rawMoveHeading ?? routeMatch?.heading ?? null;
        }
    }
    if (heading == null) {
        if (previousHeading != null) {
            heading = normalizeHeading(previousHeading);
        } else if (routeMatch?.heading != null) {
            heading = routeMatch.heading;
        } else if (currentTarget) {
            heading = calculateBearing(coords, currentTarget.position);
        }
    }

    if (heading != null) telemetry.driverHeading = heading;
    if (Number.isFinite(Number(browserCoords?.speed))) telemetry.driverSpeed = Number(browserCoords.speed);
    if (Number.isFinite(Number(browserCoords?.accuracy))) telemetry.driverAccuracy = Number(browserCoords.accuracy);

    const renderPosition = (routeMatch && !routeMatch.isPastDestination) ? routeMatch.point : coords;

    return { telemetry, heading, renderPosition, routeMatch };
}

function updateRouteMetrics(routeDetails) {
    routeDistance.innerText = Number.isFinite(routeDetails?.distanceKm)
        ? `${routeDetails.distanceKm.toFixed(1)} km`
        : "-- km";
    routeDuration.innerText = Number.isFinite(routeDetails?.durationMinutes)
        ? `${Math.round(routeDetails.durationMinutes)} min`
        : "-- min";
}

async function refreshRoute(position, force = false, isDeviation = false) {
    if (!map || !currentTarget || !position) return;

    const moved = distanceMeters(lastRoutePosition, position);
    const elapsed = Date.now() - lastRouteAt;
    if (isDeviation) {
        if (elapsed < ROUTE_DEVIATION_RECALC_MIN_INTERVAL_MS || moved < 10) {
            return;
        }
    } else if (!force) {
        if (moved < ROUTE_RECALC_DISTANCE_METERS) return;
        if (elapsed < ROUTE_RECALC_MIN_INTERVAL_MS) {
            routeRefreshQueued = true;
            return;
        }
    }

    if (routeRequestInFlight) {
        routeRefreshQueued = true;
        return;
    }

    routeRequestInFlight = true;
    routeRefreshQueued = false;
    const requestTargetKey = currentTargetKey;

    try {
        const routeDetails = await fetchRoadRouteDetails(position, currentTarget.position);
        if (requestTargetKey !== currentTargetKey) return;
        if (!routeDetails?.routePath?.length) {
            showRouteWarning("Google could not find a driving route. Live driver and stop markers remain visible.");
            lastRoutePosition = position;
            lastRouteAt = Date.now();
            scheduleRouteRetry();
            return;
        }

        if (routeRetryTimer) {
            window.clearTimeout(routeRetryTimer);
            routeRetryTimer = null;
        }
        lastRoutePosition = position;
        lastRouteAt = Date.now();
        hideRouteWarning();
        updateRouteMetrics(routeDetails);
        drawRoute(routeDetails.routePath);
    } catch (error) {
        if (requestTargetKey !== currentTargetKey) return;
        console.warn("Driver route refresh failed:", error);
        showRouteWarning("Route refresh failed. Keeping the last route and live markers while we retry.");
        lastRoutePosition = position;
        lastRouteAt = Date.now();
        scheduleRouteRetry();
    } finally {
        routeRequestInFlight = false;
        if (routeRefreshQueued && (lastRawPosition || lastPosition) && currentTarget) {
            window.setTimeout(() => refreshRoute(lastRawPosition || lastPosition), ROUTE_RECALC_MIN_INTERVAL_MS);
        }
    }
}

async function updateDriverLocationThroughBackend(position, telemetry, rideId = null) {
    const payload = {
        lat: position.lat,
        lng: position.lng,
        rideId,
        clientTimestampMs: Date.now(),
        ...telemetry
    };
    if (rideId && Array.isArray(activeRoutePath) && activeRoutePath.length > 1) {
        try {
            payload.routePolyline = encodePolyline(activeRoutePath);
            payload.routePolylineLeg = currentTarget?.kind === "pickup" ? "pickup" : "destination";
        } catch (e) {
            console.warn("Could not encode routePolyline for driver telemetry:", e);
        }
    }
    const response = await authFetch("/api/rides/driver-location", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        const error = new Error(data.error || "Could not update driver GPS location.");
        error.backendUnavailable = [404, 405, 502, 503].includes(response.status);
        throw error;
    }
    return data;
}

async function writeDriverLocation(position, options = {}) {
    if (!currentUser?.uid) return;

    // In native Android app, when the app is backgrounded / hidden,
    // DriverLocationService directly transmits the location over HTTP to the backend.
    // Skip duplicate web HTTP requests when document is hidden and native tracking is active.
    if (document.hidden && Boolean(window.LiphtUpNativeStatus?.isTrackingActive?.())) {
        return;
    }

    const hasActiveRide = Boolean(currentRideId || options.rideId);
    const minDistanceMeters = hasActiveRide ? 3 : LOCATION_WRITE_DISTANCE_METERS;
    const minMovingInterval = hasActiveRide ? 2500 : 5000;
    const stationaryHeartbeatInterval = hasActiveRide ? 8000 : 30000;

    const elapsed = Date.now() - lastWriteAt;
    const moved = distanceMeters(lastWritePosition, position);

    if (!options.immediate) {
        if (moved < minDistanceMeters) {
            if (elapsed < stationaryHeartbeatInterval) return;
        } else {
            if (elapsed < minMovingInterval) return;
        }
    }

    lastWriteAt = Date.now();
    lastWritePosition = position;
    const telemetryData = {};
    if (Number.isFinite(Number(position.driverHeading))) telemetryData.driverHeading = Number(position.driverHeading);
    if (Number.isFinite(Number(position.driverSpeed))) telemetryData.driverSpeed = Number(position.driverSpeed);
    if (Number.isFinite(Number(position.driverAccuracy))) telemetryData.driverAccuracy = Number(position.driverAccuracy);
    const targetRideId = options.rideId || currentRideId;
    await updateDriverLocationThroughBackend(position, telemetryData, targetRideId);
}

let isLocationSettled = false;
let gpsSampleCount = 0;
let locationSettlementTimer = null;

function hideLocationLoadingOverlay() {
    isLocationSettled = true;
    const isOffline = (currentUser?.driverAvailability || "offline") === "offline" && !currentRideId;
    const overlay = document.getElementById("driver-location-loading-overlay");
    if (overlay) {
        if (isOffline) {
            setLocationOverlayOfflineState(true);
        } else {
            overlay.classList.add("d-none");
        }
    }
    driverMarker?.element?.classList.remove("is-locating");
}

function setLocationOverlayOfflineState(isOffline) {
    const overlay = document.getElementById("driver-location-loading-overlay");
    const spinner = document.getElementById("driver-location-loading-spinner") || overlay?.querySelector(".lu-spinner");
    const textEl = document.getElementById("driver-location-loading-text") || overlay?.querySelector("[data-i18n]");
    const mapLoadingEl = document.querySelector("#driver-service-map .driver-map-loading");

    if (isOffline && !currentRideId) {
        window.clearTimeout(locationSettlementTimer);
        if (overlay) overlay.classList.remove("d-none");
        if (spinner) spinner.classList.add("d-none");
        if (textEl) {
            textEl.setAttribute("data-i18n", "driver.currently_offline");
            textEl.textContent = t('driver.currently_offline', "You are currently offline");
        }
        if (mapLoadingEl) {
            const mapSpinner = mapLoadingEl.querySelector(".lu-spinner");
            const mapText = mapLoadingEl.querySelector("[data-i18n]") || mapLoadingEl.querySelector("span:last-child");
            if (mapSpinner) mapSpinner.classList.add("d-none");
            if (mapText) {
                mapText.setAttribute("data-i18n", "driver.currently_offline");
                mapText.textContent = t('driver.currently_offline', "You are currently offline");
            }
        }
    } else {
        if (spinner) spinner.classList.remove("d-none");
        if (textEl) {
            textEl.setAttribute("data-i18n", "driver.getting_location");
            textEl.textContent = t('driver.getting_location', "Getting your location...");
        }
        if (mapLoadingEl) {
            const mapSpinner = mapLoadingEl.querySelector(".lu-spinner");
            const mapText = mapLoadingEl.querySelector("[data-i18n]") || mapLoadingEl.querySelector("span:last-child");
            if (mapSpinner) mapSpinner.classList.remove("d-none");
            if (mapText) {
                mapText.setAttribute("data-i18n", "common.loading_map");
                mapText.textContent = t('common.loading_map', "Loading Map...");
            }
        }
        if (isLocationSettled && overlay) {
            overlay.classList.add("d-none");
        }
    }
}

function showLocationLoadingOverlay() {
    isLocationSettled = false;
    gpsSampleCount = 0;
    const isOffline = (currentUser?.driverAvailability || "offline") === "offline" && !currentRideId;
    if (isOffline) {
        setLocationOverlayOfflineState(true);
        return;
    }
    setLocationOverlayOfflineState(false);
    const overlay = document.getElementById("driver-location-loading-overlay");
    if (overlay) overlay.classList.remove("d-none");
    driverMarker?.element?.classList.add("is-locating");

    window.clearTimeout(locationSettlementTimer);
    locationSettlementTimer = window.setTimeout(() => {
        hideLocationLoadingOverlay();
    }, 4000);
}

async function handleLocation(position) {
    if (!position?.coords) return;
    gpsSampleCount++;
    const accuracy = Number(position?.coords?.accuracy) || 999;
    if (!isLocationSettled && (accuracy <= 100 || gpsSampleCount >= 2)) {
        hideLocationLoadingOverlay();
    }

    const rawInput = {
        lat: Number(position.coords.latitude),
        lng: Number(position.coords.longitude)
    };
    if (!Number.isFinite(rawInput.lat) || !Number.isFinite(rawInput.lng)) return;

    const previousRawPosition = lastRawPosition;
    const previousMatchIndex = driverRouteMatchIndex;
    const filteredRaw = filterOwnPositionOutlier(rawInput, performance.now());
    lastRawPosition = { lat: filteredRaw.lat, lng: filteredRaw.lng };

    const coords = {
        lat: filteredRaw.lat,
        lng: filteredRaw.lng
    };
    const telemetryResult = buildLocationTelemetry(coords, position.coords, previousRawPosition, lastDriverHeading);
    const effectivePosition = telemetryResult.renderPosition || coords;
    const syncedCoords = {
        lat: effectivePosition.lat,
        lng: effectivePosition.lng
    };

    if (telemetryResult.heading != null) {
        coords.driverHeading = telemetryResult.heading;
        syncedCoords.driverHeading = telemetryResult.heading;
        lastDriverHeading = telemetryResult.heading;
    }
    if (Number.isFinite(Number(telemetryResult.telemetry.driverSpeed))) {
        coords.driverSpeed = telemetryResult.telemetry.driverSpeed;
        syncedCoords.driverSpeed = telemetryResult.telemetry.driverSpeed;
    }
    if (Number.isFinite(Number(telemetryResult.telemetry.driverAccuracy))) {
        coords.driverAccuracy = telemetryResult.telemetry.driverAccuracy;
        syncedCoords.driverAccuracy = telemetryResult.telemetry.driverAccuracy;
    }

    lastPosition = syncedCoords;
    hasLiveGpsPosition = true;
    rememberDriverLocation(syncedCoords);
    updateDriverLocationDisplay(syncedCoords.lat, syncedCoords.lng);

    const isOffline = (currentUser?.driverAvailability || "offline") === "offline";
    if (!isOffline) {
        setGpsState("live", "LIVE");
        setLifecycleGpsText("GPS Active & Broadcasting");
        statusText.innerText = currentTarget
            ? currentTarget.kind === "pickup"
                ? "Live route to passenger pickup"
                : "Passenger verified - navigating to destination"
            : "Online and ready for ride requests";
    }
    hideMessage();

    if (!isOffline || Boolean(currentRideId)) {
        writeDriverLocation(syncedCoords).catch((error) => {
            console.warn("Driver location sync failed:", error);
        });
    }

    try {
        await ensureMap(syncedCoords);
    } catch {
        return;
    }

    try {
        upsertDriverMarker(
            effectivePosition,
            telemetryResult.heading,
            activeRoutePath,
            previousMatchIndex,
            driverRouteMatchIndex
        );

        const isShareRide = currentRide?.rideType === "share" || Boolean(currentRide?.parentTripId);
        if (isShareRide && lastKnownShareStops.length > 1) {
            updateDriverRouteProgress();
            const deviated = activeRoutePath.length > 1 && driverRouteMatchIndex === -1;
            refreshShareRoute(coords, lastKnownShareStops, deviated);
        } else if (currentTarget) {
            upsertTargetMarker();
            const arrivalDistance = distanceMeters(coords, currentTarget.position);
            driverMarker?.setArriving?.(Number.isFinite(arrivalDistance) && arrivalDistance <= DRIVER_ARRIVAL_THRESHOLD_METERS);
            updateDriverRouteProgress();
            const deviated = activeRoutePath.length > 1 && driverRouteMatchIndex === -1;
            refreshRoute(coords, deviated, deviated);
        } else {
            driverMarker?.setArriving?.(false);
            if (!driverUserInteracted) {
                map.panTo(syncedCoords);
            }
            hideRouteWarning();
        }
    } catch (renderErr) {
        console.warn("[driver-service] Location render error:", renderErr);
        if (!currentTarget && !driverUserInteracted) {
            map.panTo(syncedCoords);
        }
    }

}

function handleLocationError(error) {
    console.warn("Driver GPS update failed:", error);
    setGpsState("error", "GPS");
    setLifecycleGpsText("GPS signal interrupted");

    if (hasLiveGpsPosition && lastPosition) {
        statusText.innerText = "GPS signal lost. Showing your last known position.";
        showRouteWarning("GPS signal interrupted. Navigation will resume automatically when location returns.");
        return;
    }

    const denied = error?.code === error?.PERMISSION_DENIED || error?.code === 1;
    showMessage(
        denied ? "Location permission required" : "Current location unavailable",
        denied
            ? "Allow precise location access in your browser settings, then retry."
            : "Move to an open area, check GPS, and retry live location.",
        "location"
    );
}

async function startLocationTracking() {
    showLocationLoadingOverlay();
    const initialPosition = getInitialDriverLocation();
    lastPosition = lastPosition || initialPosition;

    // Immediately load map & display driver marker without blocking on background permission
    ensureMap(initialPosition).then(() => {
        upsertDriverMarker(initialPosition);
        if (currentTarget) {
            upsertTargetMarker();
            refreshRoute(initialPosition, true);
        } else {
            map.panTo(initialPosition);
        }
    }).catch((err) => {
        console.warn("[driver-service] ensureMap initial load:", err);
    });

    if (locationWatchId !== null) {
        if (typeof locationWatchId === "number") {
            navigator.geolocation.clearWatch(locationWatchId);
        }
        stopDriverTracking();
        locationWatchId = null;
    }

    setGpsState("loading", "GPS");
    setLifecycleGpsText("GPS locking...");
    if (statusText) statusText.innerText = "Finding your live position...";

    const trackingState = currentRideId ? "active_ride" : "on_duty";
    let token = "";
    let refreshToken = "";
    try {
        token = await auth.currentUser?.getIdToken() || "";
        refreshToken = auth.currentUser?.refreshToken || "";
    } catch (_) {}

    // Start location tracking immediately (foreground/web/native)
    locationWatchId = startDriverTracking({
        state: trackingState,
        rideId: currentRideId || "",
        authToken: token,
        refreshToken: refreshToken,
        apiBaseUrl: "https://liphtup.in",
        onLocation: handleLocation,
        onError: handleLocationError
    });

    // Request background tracking & battery optimization non-blockingly
    if (shouldShowDriverLocationDisclosure()) {
        showDriverLocationDisclosureModal().then((allowed) => {
            if (allowed && !isBatteryOptimizationIgnored()) {
                requestIgnoreBatteryOptimizations();
            }
        }).catch(() => {});
    } else if (!isBatteryOptimizationIgnored()) {
        const lastPrompt = Number(localStorage.getItem("liphtup_battery_prompt_shown") || "0");
        if (Date.now() - lastPrompt > 24 * 60 * 60 * 1000) {
            localStorage.setItem("liphtup_battery_prompt_shown", String(Date.now()));
            requestIgnoreBatteryOptimizations();
        }
    }
}

function getRideTarget(ride) {
    const isDestinationLeg = ride.status === "en_route" || ride.status === "started";
    const position = isDestinationLeg
        ? normalizeCoordinates(ride.drop_lat, ride.drop_lng)
        : normalizeCoordinates(ride.pickup_lat, ride.pickup_lng);

    if (!position) return null;

    return {
        kind: isDestinationLeg ? "destination" : "pickup",
        position,
        place: isDestinationLeg
            ? ride.drop_name || ride.drop_full_address || "Passenger destination"
            : ride.pickup_name || "Passenger pickup"
    };
}

function renderIdleState() {
    releaseWakeLock();
    clearShareMapState();
    clearTarget();
    currentRide = null;
    currentRideId = null;
    currentRideStatus = "";
    driverMarker?.setActiveRide?.(false);
    routePanel.classList.add('d-none');
    openConsoleButton.classList.add('d-none');
    const mcardSection = document.getElementById('driver-share-mcard-section');
    if (mcardSection) mcardSection.classList.add('d-none');
    shareUiVisible = false;
    closeShareSheet();
    hideLifecyclePanel();
    hideRouteWarning();
    updateGoogleMapsNavButtonVisibility();
    updateDriverRecenterVisibility();
    const isOffline = (currentUser?.driverAvailability || "offline") === "offline" || (currentUser?.desiredAvailability === "offline");
    if (isOffline) {
        stopDriverTracking();
        statusText.innerText = "You are currently offline";
    } else {
        auth.currentUser?.getIdToken().then((token) => {
            updateDriverTrackingState({
                state: "on_duty",
                rideId: "",
                authToken: token || "",
                refreshToken: auth.currentUser?.refreshToken || "",
                apiBaseUrl: "https://liphtup.in"
            });
        }).catch(() => {});
        statusText.innerText = "Online and ready for ride requests";
    }
    updateIncomingRequestsVisibility();
    if (lastPosition && map) map.panTo(lastPosition);
}

function renderActiveRideState(rideId, ride) {
    acquireWakeLock();
    currentRideId = rideId;
    currentRide = ride;
    currentRideStatus = ride.status || "accepted";
    driverMarker?.setActiveRide?.(true);
    openConsoleButton.classList.remove('d-none');
    updateIncomingRequestsVisibility();
    showLifecyclePanel(currentRideStatus, ride);
    auth.currentUser?.getIdToken().then((token) => {
        updateDriverTrackingState({
            state: "active_ride",
            rideId: rideId,
            authToken: token || "",
            refreshToken: auth.currentUser?.refreshToken || "",
            apiBaseUrl: "https://liphtup.in"
        });
    }).catch(() => {});

    const isShareRide = Boolean(ride?.rideType === "share" && (ride?.parentTripId || ride?.sharedInfo?.parentTripId));
    if (isShareRide && (ride.parentTripId || ride.sharedInfo?.parentTripId)) {
        const parentTripId = ride.parentTripId || ride.sharedInfo?.parentTripId;
        if (!shareTripUnsubscribe) {
            shareTripUnsubscribe = onSnapshot(doc(db, "shareTrips", parentTripId), (docSnap) => {
                if (!docSnap.exists()) return;
                const tripData = docSnap.data() || {};
                const remainingStops = (tripData.stopOrder || []).filter(s => s.status !== "completed");
                if (remainingStops.length > 0) {
                    if (targetMarker?.setMap) {
                        targetMarker.setMap(null);
                        targetMarker = null;
                    }
                    const nextStop = remainingStops[0];
                    currentTarget = {
                        kind: nextStop.kind,
                        position: { lat: Number(nextStop.lat), lng: Number(nextStop.lng) },
                        place: nextStop.name || (nextStop.kind === "pickup" ? "Passenger pickup" : "Passenger drop")
                    };
                    currentTargetKey = `${nextStop.kind}:${nextStop.lat}:${nextStop.lng}`;
                    routeLabel.innerText = nextStop.kind === "pickup" ? "Next: Pickup" : "Next: Drop";
                    routePlace.innerText = nextStop.name || (nextStop.kind === "pickup" ? "Passenger pickup" : "Passenger drop");
                    statusText.innerText = nextStop.kind === "pickup" ? `Next: Pickup — ${nextStop.name || 'Passenger'}` : `Next: Drop — ${nextStop.name || 'Passenger'}`;
                    routePanel.classList.remove('d-none');
                    updateGoogleMapsNavButtonVisibility();
                    updateDriverRecenterVisibility();
                    if (nextStop.kind === "pickup" && nextStop.rideId && shareChildRides.has(nextStop.rideId)) {
                        const targetChildRide = shareChildRides.get(nextStop.rideId);
                        if (targetChildRide && !isShareRideOnBoard(targetChildRide)) {
                            currentRideId = nextStop.rideId;
                            currentRide = targetChildRide;
                            currentRideStatus = targetChildRide.status || "accepted";
                            showLifecyclePanel(currentRideStatus, targetChildRide);
                        }
                    }
                    renderShareStopMarkers(remainingStops);
                    if (lastPosition) {
                        refreshShareRoute(lastPosition, remainingStops);
                    }
                }
            });
        }
    } else {
        clearShareMapState();
    }

    const target = getRideTarget(ride);
    if (!target && (!isShareRide || lastKnownShareStops.length === 0)) {
        clearTarget();
        routePanel.classList.add('d-none');
        statusText.innerText = "Active ride coordinates are unavailable";
        showRouteWarning("This ride is missing map coordinates. Open the Duty Console for ride details.");
        return;
    }

    if (!isShareRide || lastKnownShareStops.length <= 1) {
        if (!target) return;
        const nextTargetKey = `${target.kind}:${target.position.lat}:${target.position.lng}`;
        const targetChanged = nextTargetKey !== currentTargetKey;
        if (targetChanged) {
            if (targetMarker?.setMap) targetMarker.setMap(null);
            targetMarker = null;
            clearRoute();
            currentTargetKey = nextTargetKey;
            firstRouteFitComplete = false;
            lastRoutePosition = null;
            lastRouteAt = 0;
            routeRefreshQueued = false;
            if (routeRetryTimer) {
                window.clearTimeout(routeRetryTimer);
                routeRetryTimer = null;
            }
        }

        currentTarget = target;
        updateGoogleMapsNavButtonVisibility();
        updateDriverRecenterVisibility();
        if (targetChanged) driverMarker?.pulseSelect?.();
        routeLabel.innerText = target.kind === "pickup" ? "Navigate to pickup" : "Navigate to destination";
        routePlace.innerText = target.place;
        routePanel.classList.remove('d-none');
        statusText.innerText = target.kind === "pickup"
            ? "Live route to passenger pickup"
            : "Passenger verified - navigating to destination";

        if (map) upsertTargetMarker();
        if (lastPosition) refreshRoute(lastPosition, targetChanged);
    }
}


let isVerifyingPin = false;

async function verifyAndStartTrip(rideId) {
    if (!rideId) {
        await showAlert(t('driver.no_active_ride_pin', "No active ride found for PIN verification."));
        return;
    }
    if (isVerifyingPin) return;

    const typedPin = getEnteredPin();

    if (!/^\d{4}$/.test(typedPin)) {
        await showAlert(t('driver.enter_4digit_pin', "Please enter the 4-digit passenger PIN."));
        return;
    }

    isVerifyingPin = true;
    try {
        const result = await transitionRideThroughBackend(rideId, "verify_pin", typedPin);
        const updatedRide = result.ride || { ...currentRide, status: "en_route", pinVerifiedAt: Date.now() };
        if (shareChildRides.has(rideId)) {
            patchShareChildStatus(rideId, "en_route");
        }
        renderActiveRideState(rideId, updatedRide);
        renderShareSection();
        checkAndRecoverLocationInconsistencyInBackground(updatedRide, lastPosition);
    } catch (error) {
        console.error("PIN verification failed:", error);
        const errorMsg = error?.message || t('driver.verify_pin_failed', "Could not verify PIN. Please try again.");
        await showAlert(errorMsg);
        const boxes = document.querySelectorAll('.at-pin-digit-box');
        if (boxes.length) {
            boxes.forEach(b => { b.value = ''; });
            boxes[0]?.focus();
        }
    } finally {
        isVerifyingPin = false;
    }
}

function checkAndRecoverLocationInconsistencyInBackground(ride, driverPos) {
    if (!ride || !driverPos) return;
    setTimeout(() => {
        try {
            const pickupCoords = normalizeCoordinates(ride.pickup_lat, ride.pickup_lng);
            if (!pickupCoords) return;

            const distanceToPickup = distanceMeters(driverPos, pickupCoords);
            // Diagnostic threshold for location inconsistency (e.g. > 350 meters)
            if (Number.isFinite(distanceToPickup) && distanceToPickup > 350) {
                console.log(`[DIAGNOSTIC] PIN verified with location discrepancy: driver is ~${Math.round(distanceToPickup)}m from pickup. Initiating background location refresh.`);
                if (navigator.geolocation?.getCurrentPosition) {
                    navigator.geolocation.getCurrentPosition(
                        (freshPosition) => {
                            const freshCoords = {
                                lat: freshPosition.coords.latitude,
                                lng: freshPosition.coords.longitude
                            };
                            const freshDistance = distanceMeters(freshCoords, pickupCoords);
                            console.log(`[DIAGNOSTIC] Refreshed GPS position (accuracy ${freshPosition.coords.accuracy}m): distance to pickup is ~${Math.round(freshDistance)}m.`);
                            handleLocation(freshPosition);
                        },
                        (err) => {
                            console.warn("[DIAGNOSTIC] Background location refresh skipped/timed out:", err.message);
                        },
                        {
                            enableHighAccuracy: true,
                            maximumAge: 0,
                            timeout: 6000
                        }
                    );
                }
            }
        } catch (diagErr) {
            console.warn("[DIAGNOSTIC] Background location recovery error (non-fatal):", diagErr);
        }
    }, 0);
}

async function transitionRideThroughBackend(rideId, action, pin = "") {
    window.LiphtUpLoading?.showPageLoader?.(t('driver.updating_trip_status', "Updating trip status..."));
    try {
        const response = await authFetch(`/api/rides/${encodeURIComponent(rideId)}/transition`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, pin })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
            const error = new Error(data.error || "Could not update this ride.");
            error.backendUnavailable = [404, 405, 502, 503].includes(response.status);
            throw error;
        }
        return data;
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

async function completeRideJob(targetRideId) {
    const explicitRideId = typeof targetRideId === "string" ? targetRideId : "";
    const completedRideId = explicitRideId || currentRideId;
    if (!completedRideId) {
        await showAlert(t('driver.no_active_trip_complete', "No active trip found to complete."));
        return;
    }

    const completedIsShare = Boolean(explicitRideId) && shareChildRides.has(explicitRideId);
    pendingPaymentRideId = completedRideId;

    try {
        const result = await transitionRideThroughBackend(completedRideId, "complete");
        const rideData = result.ride || shareChildRides.get(completedRideId) || currentRide || {};
        const totalFarePaise = Number(rideData.farePaise) || Math.round(parseFloat(rideData.fare || 0) * 100);
        const walletPaidPaise = Number(rideData.walletPaidAmountPaise) || Math.round(parseFloat(rideData.wallet_paid_amount || 0) * 100);
        const couponApplied = rideData.couponApplied;
        const couponDiscountPaise = couponApplied ? (Number(couponApplied.discountPaise) || Math.round(parseFloat(couponApplied.discountAmount || 0) * 100)) : 0;
        const couponDiscountAmount = couponDiscountPaise / 100.0;

        const remainingFarePaise = (rideData.remainingFarePaise !== undefined) ? Number(rideData.remainingFarePaise) : Math.max(0, totalFarePaise - (walletPaidPaise + couponDiscountPaise));

        const totalFare = totalFarePaise / 100.0;
        const walletPaidAmount = walletPaidPaise / 100.0;
        const subsidyPaidAmount = (walletPaidPaise + couponDiscountPaise) / 100.0;
        const remainingFare = remainingFarePaise / 100.0;

        const summaryTotalEl = document.getElementById('driver-service-summary-total');
        const summaryPaidEl = document.getElementById('driver-service-summary-paid');
        const summaryCollectEl = document.getElementById('driver-service-summary-collect');
        const paymentTitle = document.getElementById('driver-service-payment-title');
        const paymentSubtitle = document.getElementById('driver-service-payment-subtitle');
        if (finalFareEl) finalFareEl.innerText = `₹${Math.round(remainingFare)}`;
        if (summaryTotalEl) summaryTotalEl.innerText = `₹${Math.round(totalFare)}`;
        if (summaryPaidEl) summaryPaidEl.innerText = `₹${Math.round(subsidyPaidAmount)}`;
        if (summaryCollectEl) summaryCollectEl.innerText = `₹${Math.round(remainingFare)}`;
        if (paymentTitle) {
            paymentTitle.innerText = (remainingFare === 0 && (walletPaidAmount > 0 || couponDiscountAmount > 0))
                ? t('wallet.payment_success', 'Ride Fully Covered')
                : t('driver.collect_fare_title', 'Collect Your Fare');
        }
        if (paymentSubtitle) {
            paymentSubtitle.innerText = (remainingFare === 0 && (walletPaidAmount > 0 || couponDiscountAmount > 0))
                ? (couponDiscountAmount > 0 ? `Fare of ₹${Math.round(totalFare)} covered by platform promotion.` : t('wallet.paid_via_wallet_no_cash', { amount: Math.round(walletPaidAmount) }))
                : t('driver.upi_qr_notice', 'Show this screen to the passenger to collect the fare easily.');
        }

        const driverUPI = (currentUser?.upiId || currentUser?.upi_id || getCachedProfile()?.upiId || "").trim();
        const driverName = currentUser?.name || getCachedProfile()?.name || "Driver";

        await renderDriverFareQr({
            containerSelector: '.driver-fare-qr-box',
            imgElementId: 'driver-service-upi-qr-image',
            driverUpi: driverUPI,
            driverName: driverName,
            remainingFare: remainingFare,
            walletPaidAmount: walletPaidAmount,
            couponDiscountAmount: couponDiscountAmount
        });

        if (completedIsShare) closeShareSheet();
        paymentModal.classList.remove('d-none');
        renderFareAdjustmentNote('driver-service-fare-note', result.ride);
        if (!completedIsShare) {
            await setServiceDriverAvailability(driverPostRideAvailability);
            hideLifecyclePanel();
        }
    } catch (error) {
        console.error("Error finalizing ride transaction:", error);
        await showAlert(t('driver.db_dropped_checkout', "Database connection dropped during checkout."));
    }
}

async function cancelRideByDriver() {
    if (isShareTripOpen(shareTripData) || isShareChildRide(currentRide)) {
        await cancelShareTripByDriver();
        return;
    }
    if (!currentRideId) {
        await showAlert(t('driver.no_active_trip_to_cancel', "No active trip found to cancel."));
        return;
    }

    if (!(await showConfirm(t('driver.cancel_warning_confirm', "Are you sure that you want to cancel the ride?")))) return;

    try {
        const rideId = currentRideId;
        const result = await transitionRideThroughBackend(rideId, "cancel");
        renderIdleState();
        await showAlert(fareAdjustmentMessage(result.ride, t('driver.trip_cancelled_online', "Trip cancelled. You are back online.")));
    } catch (error) {
        console.error("Driver cancel execution failure:", error);
        const errorMsg = error?.message || t('driver.cancel_trip_failed', "Could not cancel the active trip.");
        await showAlert(errorMsg);
        if (/already|not found|cancelled/i.test(errorMsg)) {
            renderIdleState();
        }
    }
}

let isDriverSosInProgress = false;

async function sendDriverSos() {
    if (isDriverSosInProgress) return;
    const sosRideId = currentRideId || shareTripData?.anchorRideId || (shareTripData?.childRideIds || [])[0] || "";
    if (!sosRideId) {
        await showAlert(t('driver.no_active_ride_sos', "No active ride found to trigger SOS emergency."));
        return;
    }

    isDriverSosInProgress = true;
    try {
        const confirmSos = await showConfirm(
            t('driver.sos_confirm_message', "This alerts LiphtUp's safety team immediately with your location. For any life-threatening emergency, call local emergency services first."),
            { okText: t('driver.send_sos', "Send SOS"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmSos) return;

        window.LiphtUpLoading?.showPageLoader?.(t('driver.sending_emergency_sos', "Sending Emergency SOS..."));
        const response = await authFetch(`/api/rides/${encodeURIComponent(sosRideId)}/sos`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ role: "driver" })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
            throw new Error(data.error || "Could not send emergency alert.");
        }
        await showAlert(t('driver.driver_sos_sent', "Emergency SOS Alert Sent! Our safety team has received your live location and is responding."));
    } catch (error) {
        console.error("Driver SOS alert failed:", error);
        await showAlert(t('driver.sos_send_error', "Could not send SOS alert. Please call emergency services (112) directly if in immediate danger."));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
        isDriverSosInProgress = false;
    }
}

async function markRidePaidAndCreateHistory(rideId) {
    if (!rideId) {
        await showAlert(t('driver.no_completed_ride_payment', "No completed ride found for payment confirmation."));
        return false;
    }

    try {
        await transitionRideThroughBackend(rideId, "mark_paid");
        return true;
    } catch (error) {
        console.error("Trip history creation failed:", error);
        await showAlert(error.message || t('driver.confirm_payment_failed', "Could not confirm payment and save trip history."));
        return false;
    }
}

function startActiveRideListener() {
    if (!currentUser?.uid) return;
    if (activeRideUnsubscribe) activeRideUnsubscribe();

    const requestedRideId = new URLSearchParams(window.location.search).get("rideId");

    let lastObservedWalletPaidPaise = 0;
    let lastObservedCouponDiscountPaise = 0;
    const activeRideQuery = query(
        collection(db, "rides"),
        where("driver_id", "==", currentUser.uid),
        where("status", "in", ACTIVE_RIDE_STATUSES)
    );

    activeRideUnsubscribe = onSnapshot(activeRideQuery, async (snapshot) => {
        const previousShareIds = new Set(shareChildRides.keys());
        const nextShareChildren = new Map();
        snapshot.docs.forEach((rideDoc) => {
            const rideValue = rideDoc.data() || {};
            if (isShareChildRide(rideValue)) nextShareChildren.set(rideDoc.id, { ...rideValue, id: rideDoc.id });
        });
        shareChildRides = nextShareChildren;
        shareActiveRidesLoaded = true;
        if (!snapshot.empty && previousShareIds.size > 0) {
            notifyRemovedShareChildren(previousShareIds, new Set(nextShareChildren.keys()));
        }

        if (snapshot.empty) {
            lastObservedWalletPaidPaise = 0;
            lastObservedCouponDiscountPaise = 0;
            if (requestedRideId) {
                try {
                    const directSnap = await getDoc(doc(db, "rides", requestedRideId));
                    if (directSnap.exists()) {
                        const directData = directSnap.data() || {};
                        if (directData.driver_id === currentUser.uid && ACTIVE_RIDE_STATUSES.includes(directData.status)) {
                            renderActiveRideState(directSnap.id, directData);
                            return;
                        }
                    }
                } catch (e) {
                    console.warn("Direct ride fallback fetch skipped:", e);
                }
            }
            if (currentRideId) {
                try {
                    const rideSnap = await getDoc(doc(db, "rides", currentRideId));
                    const ride = rideSnap.exists() ? rideSnap.data() : null;
                    if (ride?.status === "cancelled_by_passenger") {
                        await showAlert("Passenger cancelled this ride. You are back online.");
                    } else if (ride?.status === "cancelled_by_driver" || ride?.status === "cancelled") {
                        await showAlert("Trip cancelled. You are back online.");
                    }
                } catch (error) {
                    console.warn("Could not check final ride status:", error);
                }
            }
            if (isShareTripOpen(shareTripData) && (Number(shareTripData.remoteOnBoard) || 0) > 0) {
                currentRide = null;
                currentRideId = null;
                currentRideStatus = "";
                reconcileShareUI();
                return;
            }
            renderIdleState();
            maybeFinalizeStaleShareTrip();
            return;
        }

        const requestedRide = requestedRideId
            ? snapshot.docs.find((rideDoc) => rideDoc.id === requestedRideId)
            : null;
        const existingRide = currentRideId
            ? snapshot.docs.find((rideDoc) => rideDoc.id === currentRideId)
            : null;
        const activeRideDoc = requestedRide || existingRide || snapshot.docs[0];
        const rideData = activeRideDoc.data() || {};

        // Detect new wallet payment during active trip
        const currentWalletPaidPaise = Number(rideData.walletPaidAmountPaise) || Math.round(parseFloat(rideData.wallet_paid_amount || 0) * 100);
        if (lastObservedWalletPaidPaise > 0 && currentWalletPaidPaise > lastObservedWalletPaidPaise) {
            const addedInr = (currentWalletPaidPaise - lastObservedWalletPaidPaise) / 100.0;
            const remainingFarePaise = (rideData.remainingFarePaise !== undefined) ? Number(rideData.remainingFarePaise) : Math.max(0, (Number(rideData.farePaise) || 0) - currentWalletPaidPaise);
            const remainingInr = remainingFarePaise / 100.0;
            showAlert(t('wallet.passenger_paid_alert_driver', { amount: addedInr.toLocaleString('en-IN'), remaining: remainingInr.toLocaleString('en-IN') }));
        } else if (lastObservedWalletPaidPaise === 0 && currentWalletPaidPaise > 0 && currentRideId === activeRideDoc.id) {
            const totalPaidInr = currentWalletPaidPaise / 100.0;
            const remainingFarePaise = (rideData.remainingFarePaise !== undefined) ? Number(rideData.remainingFarePaise) : Math.max(0, (Number(rideData.farePaise) || 0) - currentWalletPaidPaise);
            const remainingInr = remainingFarePaise / 100.0;
            showAlert(t('wallet.passenger_paid_alert_driver', { amount: totalPaidInr.toLocaleString('en-IN'), remaining: remainingInr.toLocaleString('en-IN') }));
        }
        lastObservedWalletPaidPaise = currentWalletPaidPaise;

        // Detect coupon promotion applied during active trip
        const couponApplied = rideData.couponApplied;
        const currentCouponDiscountPaise = couponApplied 
            ? (Number(couponApplied.discountPaise) || Math.round(parseFloat(couponApplied.discountAmount || 0) * 100)) 
            : (Number(rideData.couponDiscountAmountPaise) || 0);
        if (lastObservedCouponDiscountPaise === 0 && currentCouponDiscountPaise > 0 && currentRideId === activeRideDoc.id) {
            const discInr = currentCouponDiscountPaise / 100.0;
            const remainingFarePaise = (rideData.remainingFarePaise !== undefined) ? Number(rideData.remainingFarePaise) : Math.max(0, (Number(rideData.farePaise) || 0) - currentCouponDiscountPaise);
            const remainingInr = remainingFarePaise / 100.0;
            showAlert(t('wallet.coupon_applied_alert_driver', { amount: discInr.toLocaleString('en-IN'), remaining: remainingInr.toLocaleString('en-IN') }));
        }
        lastObservedCouponDiscountPaise = currentCouponDiscountPaise;

        renderActiveRideState(activeRideDoc.id, rideData);
    }, (error) => {
        console.error("Driver active ride listener failed:", error);
        showRouteWarning("Could not sync the active ride. Check your connection; live GPS remains active.");
    });
}

retryButton.addEventListener('click', () => {
    hideMessage();
    if (retryButton.dataset.action === "map" && !lastPosition) {
        window.location.reload();
        return;
    }

    if (retryButton.dataset.action === "map" && lastPosition) {
        if (driverMarkerAnimationFrame) {
            cancelAnimationFrame(driverMarkerAnimationFrame);
            driverMarkerAnimationFrame = null;
        }
        mapShell?.destroy();
        mapShell = null;
        map = null;
        driverMarker = null;
        targetMarker = null;
        routePolyline = null;
        ensureMap(lastPosition).then(() => {
            upsertDriverMarker(lastPosition);
            if (currentTarget) {
                upsertTargetMarker();
                refreshRoute(lastPosition, true);
            }
        }).catch(() => {});
        return;
    }

    if (currentRideId || (currentUser?.driverAvailability === "searching")) {
        startLocationTracking();
    }
});

openConsoleButton?.addEventListener('click', () => {
    window.location.href = '/driver.html';
});

completeButton?.addEventListener('click', completeRideJob);
cancelButton?.addEventListener('click', cancelRideByDriver);
ridesContainer?.addEventListener('click', (event) => {
    const infoBtn = event.target.closest('.js-share-info-modal-btn');
    if (infoBtn) {
        const fare = infoBtn.closest('.ride-request-card')?.dataset?.fare || '10';
        showAlert(t('driver.share_ride_info_modal_desc', { fare }, `Shared Ride: You can pick up up to 3 additional passengers through app requests or along the way. Each passenger pays a fixed ₹${fare}. Pickup requests are not guaranteed.`));
        return;
    }

    const ignoreButton = event.target.closest('.driver-service-ignore-btn');
    if (ignoreButton) {
        ignoreRideRequest(ignoreButton.dataset.rideId, ignoreButton.dataset.isAddon === "true");
        return;
    }

    const acceptButton = event.target.closest('.driver-service-accept-btn');
    if (!acceptButton) return;
    acceptIncomingRide(acceptButton.dataset.rideId, acceptButton);
});

document.getElementById('driver-share-add-remote-btn')?.addEventListener('click', addRemotePassenger);

document.getElementById('share-mcard-riders-container')?.addEventListener('click', (event) => {
    const card = event.target.closest('.share-rider-card');
    if (!card) return;
    if (card.dataset.rideId) {
        openShareSheet({ type: "app", rideId: card.dataset.rideId });
    } else if (card.dataset.remoteIndex) {
        openShareSheet({ type: "remote", index: Number(card.dataset.remoteIndex) || 1 });
    }
});

const shareSheetOverlay = document.getElementById('share-passenger-modal');
shareSheetOverlay?.addEventListener('click', handleShareSheetClick);
shareSheetOverlay?.addEventListener('input', handleShareSheetInput);
shareSheetOverlay?.addEventListener('keydown', handleShareSheetKeydown);
shareSheetOverlay?.addEventListener('paste', handleShareSheetPaste);
document.addEventListener('keydown', (event) => {
    if (event.key === "Escape" && shareModalTarget) closeShareSheet();
});

document.getElementById('driver-share-cancel-btn')?.addEventListener('click', cancelRideByDriver);
document.getElementById('driver-share-sos-btn')?.addEventListener('click', sendDriverSos);
document.getElementById('driver-service-sos-btn')?.addEventListener('click', sendDriverSos);

const shareKebabBtn = document.getElementById('share-mcard-kebab-btn');
const shareKebabMenu = document.getElementById('share-mcard-menu');
shareKebabBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    const willOpen = shareKebabMenu?.classList.contains('d-none');
    shareKebabMenu?.classList.toggle('d-none', !willOpen);
    shareKebabBtn.setAttribute('aria-expanded', String(Boolean(willOpen)));
});
document.addEventListener('click', () => {
    shareKebabMenu?.classList.add('d-none');
    shareKebabBtn?.setAttribute('aria-expanded', 'false');
});
document.getElementById('share-menu-console-btn')?.addEventListener('click', () => {
    window.location.href = '/driver.html';
});

closePaymentButton?.addEventListener('click', async () => {
    closePaymentButton.disabled = true;
    closePaymentButton.innerText = t('driver.saving_trip_history', "Saving trip history...");

    const saved = await markRidePaidAndCreateHistory(pendingPaymentRideId);
    if (!saved) {
        closePaymentButton.disabled = false;
        closePaymentButton.innerText = t('driver.fare_received_clear', "Fare Received & Clear");
        return;
    }

    paymentModal?.classList.add('d-none');
    window.location.reload();
});

document.getElementById('driver-service-close-payment-icon-btn')?.addEventListener('click', () => {
    closePaymentButton?.click();
});

window.addEventListener('beforeunload', () => {
    if (locationWatchId !== null) navigator.geolocation.clearWatch(locationWatchId);
    if (activeRideUnsubscribe) activeRideUnsubscribe();
    if (incomingRideUnsubscribe) incomingRideUnsubscribe();
    if (shareTripsWatchUnsubscribe) shareTripsWatchUnsubscribe();
    if (driverMarkerAnimationFrame) cancelAnimationFrame(driverMarkerAnimationFrame);
    mapShell?.destroy();
});

async function checkDriverAccountHoldStatus(user) {
    try {
        if (!user) return;
        const token = await user.getIdToken();
        const response = await fetch('/api/account/driver-payments/status', {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!response.ok) return;
        const data = await response.json();
        if (data.isAccountOnHold) {
            renderAccountHoldModal();
        }
    } catch (e) {
        console.warn("Account hold check error:", e);
    }
}

function renderAccountHoldModal() {
    let overlay = document.getElementById('account-hold-modal-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'account-hold-modal-overlay';
        overlay.className = 'py-modal-overlay non-closable';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,0.85);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px;';
        overlay.innerHTML = `
            <div class="py-modal-card text-center" style="max-width: 400px; border: 2px solid #DC2626; background:#fff; border-radius:18px; box-shadow:0 20px 40px rgba(0,0,0,0.3); overflow:hidden;">
                <div class="py-modal-body p-4">
                    <div class="py-hold-icon-circle mb-3" style="width:64px;height:64px;border-radius:50%;background:#FEE2E2;display:flex;align-items:center;justify-content:center;margin:0 auto;">
                        <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#DC2626" stroke-width="2">
                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                        </svg>
                    </div>
                    <h3 class="text-danger fw-extrabold mb-2" style="font-size: 1.25rem;">Account Temporarily On Hold</h3>
                    <p class="text-secondary small mb-4" style="line-height: 1.5;">
                        Your driver account has been placed on hold because weekly fee payments for <strong>10 or more weeks</strong> have not been received. Please pay your outstanding fees to resume receiving ride requests.
                    </p>
                    <a href="/driver-payments.html" class="py-main-pay-btn w-100 text-decoration-none d-inline-flex justify-content-center align-items-center" style="padding: 14px; background: linear-gradient(135deg, #059669 0%, #047857 100%); color: #fff; font-weight: 800; border-radius: 12px;">
                        Pay Outstanding Weekly Fees
                    </a>
                    <p class="text-muted mt-3 mb-0" style="font-size: 0.75rem;">
                        This non-closable dialog will be removed automatically after your payment review is completed by our accounts team.
                    </p>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
    }
    overlay.classList.remove('d-none');
}

async function bootstrapDriverService() {
    showPageLoader(t('driver.opening_trip_console', "Opening trip console…"));
    const user = await waitForAuth();

    if (!user) {
        hidePageLoader({ force: true });
        hideInitialLoader();
        window.location.replace('/login.html');
        return;
    }

    try {
        const profileSnap = await getDoc(doc(db, "users", user.uid));
        if (!profileSnap.exists()) {
            hidePageLoader({ force: true });
            hideInitialLoader();
            window.location.replace('/login.html');
            return;
        }

        const profile = profileSnap.data();
        const isCurrent = window.isCurrentPage || ((p) => window.location.pathname.includes(p));

        if (profile.role !== "driver") {
            hidePageLoader({ force: true });
            hideInitialLoader();
            if (!isCurrent('index.html')) {
                window.location.replace('/index.html');
            }
            return;
        }

        if (profile.verificationStatus !== "approved") {
            hidePageLoader({ force: true });
            hideInitialLoader();
            if (!isCurrent('driver.html')) {
                window.location.replace('/driver.html');
            }
            return;
        }

        currentUser = profile;
        cacheProfile(profile);
        updateDriverAvailabilityUI(currentUser.driverAvailability);
        checkDriverAccountHoldStatus(user);
        paymentReminderManager.init(user);
        registerDriverPushToken(db, currentUser.uid).catch((error) => {
            console.warn("Driver service push token registration failed:", error);
        });

        // Bind control buttons
        document.getElementById("driver-go-online-btn")?.addEventListener("click", () => {
            toggleDriverOnlineStatus("searching");
        });
        document.getElementById("driver-empty-go-online-link")?.addEventListener("click", (e) => {
            e.preventDefault();
            toggleDriverOnlineStatus("searching");
        });
        document.getElementById("driver-service-live-pill")?.addEventListener("click", () => {
            if (currentRideId) return;
            const isCurrentlyOffline = (currentUser?.driverAvailability || "offline") === "offline";
            toggleDriverOnlineStatus(isCurrentlyOffline ? "searching" : "offline");
        });
        document.getElementById("driver-location-retry-btn")?.addEventListener("click", () => {
            hideMessage();
            mapRetryCount = 0;
            if (mapRetryTimer) {
                window.clearTimeout(mapRetryTimer);
                mapRetryTimer = null;
            }
            if (currentRideId || (currentUser?.driverAvailability === "searching")) {
                startLocationTracking();
            }
            if (!map) {
                ensureMap(lastPosition || getInitialDriverLocation()).catch(() => {});
            }
        });
        document.getElementById("driver-recenter-btn")?.addEventListener("click", () => {
            if (map && lastPosition) map.panTo(lastPosition);
        });
        document.getElementById("driver-zoom-in-btn")?.addEventListener("click", () => {
            if (map) map.setZoom((map.getZoom() || 15) + 1);
        });
        document.getElementById("driver-zoom-out-btn")?.addEventListener("click", () => {
            if (map) map.setZoom((map.getZoom() || 15) - 1);
        });

        startShareTripsWatcher();
        startActiveRideListener();
        startIncomingRideListener();
        if (currentRideId || (currentUser?.driverAvailability === "searching")) {
            startLocationTracking();
        } else {
            stopDriverTracking();
            setLocationOverlayOfflineState(true);
        }
        hidePageLoader({ force: true });
        hideInitialLoader();
    } catch (error) {
        console.error("Driver service authentication failed:", error);
        hidePageLoader({ force: true });
        hideInitialLoader();
        showMessage("Could not load driver account", "Check your connection and retry the page.", "map");
    }
}

let geocoderInstance = null;
function updateDriverLocationDisplay(lat, lng) {
    const nameEl = document.getElementById("driver-location-name");
    if (!nameEl || !window.google?.maps?.Geocoder) return;

    if (!geocoderInstance) geocoderInstance = new window.google.maps.Geocoder();
    geocoderInstance.geocode({ location: { lat, lng } }, (results, status) => {
        if (status === "OK" && results?.[0]) {
            const comps = results[0].address_components || [];
            const sublocality = comps.find(c => c.types.includes("sublocality") || c.types.includes("locality") || c.types.includes("neighborhood"))?.long_name;
            const state = comps.find(c => c.types.includes("administrative_area_level_1"))?.long_name;
            if (sublocality || state) {
                nameEl.textContent = [sublocality, state || "Tripura"].filter(Boolean).join(", ");
            } else {
                nameEl.textContent = results[0].formatted_address.split(",").slice(0, 2).join(",");
            }
        }
    });
}

function updateDriverAvailabilityUI(statusOverride) {
    const status = String(statusOverride || currentUser?.driverAvailability || "searching").toLowerCase();
    const isOffline = status === "offline";

    const offlineCard = document.getElementById("driver-offline-card");
    if (offlineCard) {
        offlineCard.classList.toggle("d-none", !isOffline);
    }

    const emptyTitle = document.querySelector("#driver-service-no-rides-msg .driver-empty-title");
    const emptySubtext = document.getElementById("driver-empty-subtext");
    if (emptyTitle && emptySubtext) {
        if (isOffline) {
            emptyTitle.textContent = t('driver.driver_offline', "Driver is offline");
            emptySubtext.innerHTML = t('driver.go_online_hint', "Go online to start receiving ride requests.");
        } else {
            emptyTitle.textContent = t('driver.no_active_requests', "No active requests");
            emptySubtext.innerHTML = t('driver.searching_nearby_passengers', "We are searching for nearby passengers.");
        }
    }

    const listeningIndicator = document.getElementById("driver-service-listening-indicator");
    if (listeningIndicator) listeningIndicator.classList.toggle("d-none", isOffline);

    const statusPill = document.getElementById("driver-service-live-pill");
    if (statusPill) {
        statusPill.dataset.state = isOffline ? "loading" : "ready";
        statusPill.textContent = isOffline ? t('driver.offline_pill', "OFFLINE") : t('driver.live_pill', "LIVE");
    }

    const statusText = document.getElementById("driver-service-status");
    if (statusText) {
        statusText.textContent = isOffline
            ? t('driver.currently_offline', "You are currently offline")
            : t('driver.online_searching', "Online & searching for passengers");
    }

    setLocationOverlayOfflineState(isOffline);
}

let isTogglingOnlineStatus = false;

async function toggleDriverOnlineStatus(targetStatus) {
    if (isTogglingOnlineStatus) return;
    const user = auth.currentUser || await waitForAuth().catch(() => null);
    if (!user) {
        await showAlert(t('common.auth_required', "Authentication is required."));
        return;
    }

    if (targetStatus === "searching" && shouldShowDriverLocationDisclosure()) {
        showDriverLocationDisclosureModal().then((allowed) => {
            if (allowed && !isBatteryOptimizationIgnored()) {
                requestIgnoreBatteryOptimizations();
            }
        }).catch(() => {});
    }

    isTogglingOnlineStatus = true;
    const prevStatus = currentUser?.driverAvailability || "offline";
    const prevDesired = currentUser?.desiredAvailability || "offline";

    try {
        // 1. Instant Optimistic UI Update (0ms latency)
        if (currentUser) {
            currentUser.driverAvailability = targetStatus;
            currentUser.desiredAvailability = targetStatus === "offline" ? "offline" : "online";
            cacheProfile(currentUser);
        }
        updateDriverAvailabilityUI(targetStatus);

        if (targetStatus === "searching") {
            pollDriverNearbyDemand();
            if (!demandPollInterval) {
                demandPollInterval = setInterval(pollDriverNearbyDemand, 30000);
            }
            startLocationTracking();
            setTimeout(() => {
                registerDriverPushToken(db, currentUser?.uid).catch((error) => {
                    console.warn("Driver push token registration failed:", error);
                });
            }, 0);
        } else {
            if (locationWatchId !== null) {
                if (typeof locationWatchId === "number") {
                    navigator.geolocation.clearWatch(locationWatchId);
                }
                locationWatchId = null;
            }
            stopDriverTracking();
            if (demandPollInterval) {
                clearInterval(demandPollInterval);
                demandPollInterval = null;
            }
            hideDriverDemandChip();
        }

        // 2. Fast background sync
        const locationData = lastPosition ? { lat: lastPosition.lat, lng: lastPosition.lng } : null;
        await updateDriverAvailabilityThroughBackend(targetStatus, locationData);
    } catch (err) {
        console.error("Toggle driver availability failed:", err);
        // Rollback state on error
        if (currentUser) {
            currentUser.driverAvailability = prevStatus;
            currentUser.desiredAvailability = prevDesired;
            cacheProfile(currentUser);
        }
        updateDriverAvailabilityUI(prevStatus);
        const displayMsg = (err?.message && err.message !== "Failed to fetch" && !err.backendUnavailable)
            ? err.message
            : t('driver.update_status_network_failed', "Could not update online status. Check your connection.");
        await showAlert(displayMsg);
    } finally {
        isTogglingOnlineStatus = false;
    }
}

bootstrapDriverService();

window.addEventListener('languageChanged', () => {
    const status = currentUser?.driverAvailability || "offline";
    updateDriverAvailabilityUI(status);
});

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data || {};
        if (data.type === 'RIDE_CANCELLED' || data.eventType === 'RIDE_CANCELLED') {
            const rideId = data.rideId || data.ride_id;
            if (rideId) {
                removeExpiredRideCard(rideId);
            }
        }
    });
}

window.addEventListener('ride-cancelled', (event) => {
    const rideId = event.detail?.rideId || event.detail?.ride_id;
    if (rideId) {
        removeExpiredRideCard(rideId);
    }
});

window.addEventListener('online', () => {
    if (lastPosition) {
        writeDriverLocation(lastPosition, { immediate: true }).catch(() => {});
    }
    if ((currentUser?.driverAvailability || "offline") === "searching") {
        setServiceDriverAvailability("searching").catch(() => {});
    }
    if (currentRideId) {
        startActiveRideListener();
    } else {
        startIncomingRideListener();
    }
});

// Keep native background tracking service synchronized with fresh Firebase auth tokens
// when app is restored from background or every 20 minutes during long active tracking sessions.
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && auth.currentUser) {
        const isOffline = (currentUser?.driverAvailability || "offline") === "offline";
        if (!currentRideId && isOffline) {
            return;
        }
        auth.currentUser.getIdToken().then((token) => {
            if (token) {
                updateDriverTrackingState({
                    state: currentRideId ? "active_ride" : "on_duty",
                    rideId: currentRideId || "",
                    authToken: token,
                    refreshToken: auth.currentUser?.refreshToken || "",
                    apiBaseUrl: "https://liphtup.in"
                });
            }
        }).catch(() => {});
    }
});

setInterval(async () => {
    try {
        if (!auth.currentUser) return;
        const isOffline = (currentUser?.driverAvailability || "offline") === "offline";
        if (!currentRideId && isOffline) {
            return;
        }
        const freshToken = await auth.currentUser.getIdToken();
        if (freshToken) {
            updateDriverTrackingState({
                state: currentRideId ? "active_ride" : "on_duty",
                rideId: currentRideId || "",
                authToken: freshToken,
                refreshToken: auth.currentUser?.refreshToken || "",
                apiBaseUrl: "https://liphtup.in"
            });
        }
    } catch (_) {}
}, 20 * 60 * 1000);

