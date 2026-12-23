import { auth, db } from '../platform/firebase-init.js';
import {
    collection,
    doc,
    getDoc,
    getDocs,
    query,
    where,
    onSnapshot,
    serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { acquireWakeLock, releaseWakeLock } from '../platform/wake-lock.js';
import { showAlert, showConfirm } from '../shared/dialog.js';
import { showPageLoader, hidePageLoader, setButtonBusy, hideInitialLoader } from '../shared/loading.js';
import { waitForAuth, getAuthToken, authFetch } from '../shared/auth.js';
import { t } from '../shared/i18n.js';
import {
    registerDriverPushToken,
    startRideRequestRing,
    stopRideRequestRing
} from '../shared/messaging.js';
import { unregisterDevicePushToken } from '../platform/notifications.js';
import { stopDriverTracking } from '../platform/geolocation.js';
import { shouldShowDriverLocationDisclosure, showDriverLocationDisclosureModal } from './driver-location-disclosure.js';
import { driverStatusManager } from './driver-status-manager.js';
import { paymentReminderManager } from './driver-payment-reminder.js';
import { renderDriverFareQr } from '../shared/upi-qr-helper.js';

const PROFILE_CACHE_KEY = "liphtup_user_profile";
const DRIVER_LOCATION_CACHE_KEY = "liphtup_last_driver_location";
const DEFAULT_DRIVER_LOCATION = Object.freeze({ lat: 24.3124, lng: 92.0135 });

function readCachedDriverLocation() {
    try {
        const cached = JSON.parse(localStorage.getItem(DRIVER_LOCATION_CACHE_KEY) || "null");
        if (cached && Number.isFinite(Number(cached.lat)) && Number.isFinite(Number(cached.lng))) {
            return { lat: Number(cached.lat), lng: Number(cached.lng) };
        }
    } catch {}
    if (currentUser?.driverLocation && Number.isFinite(Number(currentUser.driverLocation.lat)) && Number.isFinite(Number(currentUser.driverLocation.lng))) {
        return { lat: Number(currentUser.driverLocation.lat), lng: Number(currentUser.driverLocation.lng) };
    }
    return DEFAULT_DRIVER_LOCATION;
}

function rememberDriverLocation(position) {
    if (!position || !Number.isFinite(Number(position.lat)) || !Number.isFinite(Number(position.lng))) return;
    try {
        localStorage.setItem(DRIVER_LOCATION_CACHE_KEY, JSON.stringify({
            lat: Number(position.lat),
            lng: Number(position.lng),
            savedAt: Date.now()
        }));
    } catch {}
}

const DRIVER_ACTIVE_STATUSES = ["accepted", "arrived", "started", "en_route"];
const DRIVER_HEADING_MIN_DISTANCE_METERS = 5;
const DRIVER_NOTIFICATION_ELIGIBLE_MS = 12 * 60 * 60 * 1000;
// Raw GPS fixes jitter by a few metres even while a vehicle is parked. Writing
// every single watchPosition callback straight to Firestore is what made the
// auto icon "glitch"/shift on both the driver's and the rider's map -- each
// noisy fix was rendered as if the vehicle had actually moved. These gates
// throttle writes to real movement, while still refreshing on a heartbeat so
// the driver doesn't look stale/offline while stationary.
const DRIVER_LOCATION_WRITE_DISTANCE_METERS = 8;
const DRIVER_LOCATION_WRITE_MIN_INTERVAL_MS = 4000;
// Slightly tighter gate while a ride is active, since the rider is watching
// the car move in real time and expects more frequent updates than the
// idle "searching for a ride" loop.
const DRIVER_ACTIVE_LOCATION_WRITE_DISTANCE_METERS = 5;
const DRIVER_ACTIVE_LOCATION_WRITE_MIN_INTERVAL_MS = 2500;

let currentUser = null;
let activeDriverLocationWatchId = null;
let driverPresenceWatchId = null;
let activeDriverTripListener = null;
let activeDriverJobsListener = null;
let driverDailyStatsUnsub = null;
let currentlyAssignedRideId = null;
let pendingDriverPaymentRideId = null;
let activeDriverRenderedStatus = null;
let activeConsoleUid = null;
let activeDriverRideData = null;
let lastPresenceHeadingPosition = null;
let lastPresenceHeading = null;
let lastActiveHeadingPosition = null;
let lastActiveHeading = null;
let driverDutyOnline = true;
let driverPostRideAvailability = "searching";
let ignoredRideIds = [];
const DRIVER_IGNORED_RIDES_PREFIX = "liphtup_driver_ignored_requests_";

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

function renderOfflineEmptyState(container) {
    if (!container) return;
    const t = (k, f) => (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') ? window.LiphtUpI18n.t(k) : f;
    const tOfflineTitle = t('driver.offline_title', "You're Offline");
    const tOfflineSub = t('driver.duty_switch_off', "Duty switch is off");
    const tOfflineDesc = t('driver.turn_online_desc', "Turn online to get new ride requests and start earning.");
    const tGoOnline = t('driver.go_online', "Go Online");

    container.className = "offline-empty-card";
    container.innerHTML = `
        <div class="offline-illustration-wrapper mb-3">
            <img src="assets/driver-offline-illustration.png" alt="${tOfflineTitle}" class="offline-illustration-img">
        </div>
        <h4 class="fw-bold text-dark mb-1">${tOfflineTitle}</h4>
        <p class="offline-subtitle fw-bold text-secondary mb-2">${tOfflineSub}</p>
        <p class="offline-desc text-muted small mb-4">${tOfflineDesc}</p>
        <button id="go-online-btn" class="btn-go-online" type="button">
            <span>⚡</span> ${tGoOnline}
        </button>
    `;
    const goOnlineBtn = container.querySelector('#go-online-btn');
    if (goOnlineBtn) {
        goOnlineBtn.addEventListener('click', () => {
            const dutySwitch = document.getElementById('driver-duty-switch');
            if (dutySwitch && !dutySwitch.checked) {
                dutySwitch.click();
            }
        });
    }
}

function renderOnlineEmptyState(container) {
    if (!container) return;
    const t = (k, f) => (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') ? window.LiphtUpI18n.t(k) : f;
    const tAllSet = t('driver.all_set', "You're all set!");
    const tRequestsNotice = t('driver.new_requests_appear', "New ride requests will appear here.");

    container.className = "online-empty-card";
    container.innerHTML = `
        <div class="searching-icon-circle">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/></svg>
        </div>
        <h4 class="fw-bold text-dark mb-1">${tAllSet}</h4>
        <p class="text-muted small mb-0">${tRequestsNotice}</p>
    `;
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
    const card = document.querySelector(`.ride-request-card[data-ride-id="${rideId}"], .card[data-ride-id="${rideId}"]`);
    if (card) {
        card.classList.add('fade-out');
        setTimeout(() => {
            if (card) card.remove();
            recheckAvailableRidesCount();
        }, 280);
    } else {
        recheckAvailableRidesCount();
    }
}

function recheckAvailableRidesCount() {
    const ridesContainer = document.getElementById('available-rides-list');
    const remainingCards = ridesContainer ? ridesContainer.querySelectorAll('.ride-request-card, .card[data-ride-id]').length : 0;
    const requestsBadge = document.getElementById('incoming-requests-badge');
    const requestsCount = document.getElementById('incoming-requests-count');
    const noRidesMsg = document.getElementById('no-rides-msg');

    if (remainingCards === 0) {
        stopRideRequestRing();
        if (noRidesMsg) {
            noRidesMsg.classList.remove('d-none');
            if (isDriverDutyOnline()) {
                renderOnlineEmptyState(noRidesMsg);
            } else {
                renderOfflineEmptyState(noRidesMsg);
            }
        }
        if (requestsBadge) requestsBadge.classList.add('d-none');
    } else if (requestsBadge && requestsCount) {
        requestsCount.textContent = `${remainingCards} New`;
        requestsBadge.classList.remove('d-none');
    }
}

function attachRideCardCountdown(rideId, ride) {
    clearRideRequestTimer(rideId);
    const initialRemaining = getRideRemainingMs(ride);
    if (initialRemaining <= 0) {
        removeExpiredRideCard(rideId);
        return;
    }

    const timer = setInterval(() => {
        const remaining = getRideRemainingMs(ride);
        const timerVal = document.getElementById(`req-timer-val-${rideId}`);
        const timerPill = document.getElementById(`req-timer-${rideId}`);

        if (remaining <= 0) {
            clearRideRequestTimer(rideId);
            removeExpiredRideCard(rideId);
            return;
        }

        if (timerVal) {
            timerVal.textContent = formatCountdownTimer(remaining);
        }
        if (timerPill) {
            timerPill.classList.toggle('is-urgent', remaining <= 60000);
        }
    }, 1000);

    activeRideRequestTimers.set(rideId, timer);
}

function ignoreRideRequest(rideId) {
    if (!rideId || !currentUser?.uid) return;
    clearRideRequestTimer(rideId);

    const ignored = new Set(loadIgnoredRideIds());
    ignored.add(rideId);
    saveIgnoredRideIds(Array.from(ignored));

    removeExpiredRideCard(rideId);

    rejectRideThroughBackend(rideId).catch((error) => {
        console.warn("Could not record ride decline server-side:", error);
    });
}

// ==========================================
// PASSENGER SAFETY: EMERGENCY SOS (Feature 3)
// ==========================================
function getQuickPosition(timeoutMs = 4000) {
    return new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        const timer = setTimeout(() => resolve(null), timeoutMs);
        navigator.geolocation.getCurrentPosition(
            (position) => {
                clearTimeout(timer);
                resolve({ lat: position.coords.latitude, lng: position.coords.longitude });
            },
            () => {
                clearTimeout(timer);
                resolve(null);
            },
            { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 15000 }
        );
    });
}

let isDriverSosInProgress = false;

async function sendDriverSos() {
    if (isDriverSosInProgress) return;
    if (!currentlyAssignedRideId) {
        await showAlert(t('driver.start_trip_first_sos', "Start or accept a trip first, then use SOS during that trip."));
        return;
    }
    isDriverSosInProgress = true;
    try {
        const confirmed = await showConfirm(
            t('driver.sos_confirm_message', "This alerts LiphtUp's safety team immediately with your location. For any life-threatening emergency, call local emergency services first."),
            { okText: t('driver.send_sos', "Send SOS"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmed) return;

        const position = await getQuickPosition();
        const response = await authFetch(`/api/rides/${encodeURIComponent(currentlyAssignedRideId)}/sos`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(position ? { lat: position.lat, lng: position.lng } : {})
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not send the SOS alert.");
        await showAlert("SOS sent. LiphtUp's safety team has been alerted with your trip and location.");
    } catch (error) {
        console.error("SOS failed:", error);
        await showAlert(error.message || "Could not send the SOS alert. Please call local emergency services directly.");
    } finally {
        isDriverSosInProgress = false;
    }
}

async function rejectRideThroughBackend(rideId) {
    const response = await authFetch(`/api/rides/${encodeURIComponent(rideId)}/reject`, {
        method: "POST"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        throw new Error(data.error || "Could not decline this ride.");
    }
}

// Smoothed (exponential moving average) coordinates + write-gate bookkeeping,
// tracked separately for the "searching" presence watch and the "on trip" watch.
let lastPresenceSmoothedPosition = null;
let lastPresenceWrittenPosition = null;
let lastPresenceWriteAt = 0;
let lastActiveSmoothedPosition = null;
let lastActiveWrittenPosition = null;
let lastActiveWriteAt = 0;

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

function addOptionalClickListener(elementId, handler) {
    const element = document.getElementById(elementId);
    if (element) {
        element.addEventListener('click', handler);
    }
}

window.LIPHTUP_USER_ROLE = "driver";

function cacheProfile(profile) {
    const { createdAt, cachedAt, ...cacheableProfile } = profile;
    window.LIPHTUP_USER_ROLE = "driver";
    if (window.LiphtUpNative && typeof window.LiphtUpNative.setUserRole === 'function') {
        window.LiphtUpNative.setUserRole("driver");
    }
    if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'SET_USER_ROLE', role: 'driver' });
    }
    try {
        sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify({
            ...cacheableProfile,
            cachedAt: Date.now()
        }));
    } catch (error) {
        console.warn("Could not cache profile for fast navigation:", error);
    }
}

function clearCachedProfile() {
    activeConsoleUid = null;
    try {
        sessionStorage.removeItem(PROFILE_CACHE_KEY); try { localStorage.removeItem(PROFILE_CACHE_KEY); } catch (_) {}
    } catch {
        // Ignore storage failures; Firebase sign-out is the important operation.
    }
}

function getCachedProfile() {
    try {
        const cached = JSON.parse(sessionStorage.getItem(PROFILE_CACHE_KEY) || "null");
        if (!cached?.uid || Date.now() - Number(cached.cachedAt || 0) > 6 * 60 * 60 * 1000) {
            return null;
        }
        return cached;
    } catch {
        return null;
    }
}

function inferVehicleTypeFromProfile(driver) {
    const text = [
        driver.vehicle_type,
        driver.vehicleType,
        driver.vehicle_model,
        driver.vehicleModel,
        driver.vehicleName
    ].filter(Boolean).join(" ").toLowerCase();

    if (text.includes("auto") || text.includes("rickshaw") || text.includes("tuk")) return "auto";
    if (text.includes("bike") || text.includes("scooter") || text.includes("activa") || text.includes("motorcycle")) return "bike";
    return "";
}

function getServiceLabel(vehicleType) {
    return vehicleType === "auto" ? "Auto" : "Bike / Scooty";
}

function normalizeHeading(value) {
    const heading = Number(value);
    return Number.isFinite(heading) ? ((heading % 360) + 360) % 360 : null;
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

function calculateBearing(from, to) {
    if (!from || !to) return null;

    const lat1 = from.lat * Math.PI / 180;
    const lat2 = to.lat * Math.PI / 180;
    const deltaLng = (to.lng - from.lng) * Math.PI / 180;
    const y = Math.sin(deltaLng) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2)
        - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLng);
    return normalizeHeading(Math.atan2(y, x) * 180 / Math.PI);
}

// Blends a new raw GPS fix into the previous smoothed position instead of
// trusting each fix outright. Fixes reported with poor accuracy are trusted
// less, so a single noisy reading can't yank the marker sideways.
function smoothGpsCoordinate(previousSmoothed, rawCoords, accuracyMeters) {
    if (!previousSmoothed) return rawCoords;

    const accuracyWeight = Number.isFinite(accuracyMeters)
        ? Math.max(0.2, Math.min(1, 12 / Math.max(accuracyMeters, 6)))
        : 0.6;

    return {
        lat: previousSmoothed.lat + ((rawCoords.lat - previousSmoothed.lat) * accuracyWeight),
        lng: previousSmoothed.lng + ((rawCoords.lng - previousSmoothed.lng) * accuracyWeight)
    };
}

// Only write a location update when the vehicle actually moved a meaningful
// distance, or enough time has passed that a heartbeat write is due anyway
// (so the driver doesn't fall out of "online" freshness checks while parked).
function shouldWriteDriverLocation(
    lastWrittenPosition,
    lastWriteAt,
    candidatePosition,
    distanceThresholdMeters = DRIVER_LOCATION_WRITE_DISTANCE_METERS,
    minIntervalMs = DRIVER_LOCATION_WRITE_MIN_INTERVAL_MS
) {
    if (!lastWrittenPosition) return true;

    const elapsed = Date.now() - lastWriteAt;
    const moved = distanceMeters(lastWrittenPosition, candidatePosition);
    if (elapsed < minIntervalMs && moved < distanceThresholdMeters) {
        return false;
    }
    return true;
}

function buildDriverTelemetry(coords, browserCoords, previousPosition, previousHeading) {
    const telemetry = {};
    const gpsHeading = normalizeHeading(browserCoords?.heading);
    const moved = distanceMeters(previousPosition, coords);
    const calculatedHeading = moved >= DRIVER_HEADING_MIN_DISTANCE_METERS
        ? calculateBearing(previousPosition, coords)
        : null;
    const heading = gpsHeading ?? calculatedHeading ?? normalizeHeading(previousHeading);

    if (heading != null) telemetry.driverHeading = heading;
    if (Number.isFinite(Number(browserCoords?.speed))) telemetry.driverSpeed = Number(browserCoords.speed);
    if (Number.isFinite(Number(browserCoords?.accuracy))) telemetry.driverAccuracy = Number(browserCoords.accuracy);

    return { telemetry, heading };
}

function showDriverReview(profile) {
    document.getElementById('driver-view')?.classList.add('d-none');
    document.getElementById('driver-view')?.classList.remove('d-flex');

    const vehicleModel = profile.vehicleModel || profile.vehicle_model || "";
    const vehicleNumber = profile.vehicleNumber || profile.vehicle_number || "";
    const vehicleSummary = [vehicleModel, vehicleNumber].filter(Boolean).join(" - ") || "Not submitted";

    document.getElementById('driver-review-status').innerText = profile.verificationStatus || "pending_review";
    document.getElementById('driver-review-vehicle').innerText = vehicleSummary;
    document.getElementById('driver-review-license').innerText = profile.drivingLicenseNumber || "Not submitted";
    document.getElementById('driver-review-view')?.classList.remove('d-none');
    document.getElementById('driver-review-view')?.classList.add('d-flex');
}

function getGreetingPrefix() {
    const now = new Date();
    const utcMillis = now.getTime() + (now.getTimezoneOffset() * 60000);
    const istHour = new Date(utcMillis + (3600000 * 5.5)).getHours();
    const t = (k, f) => (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') ? window.LiphtUpI18n.t(k) : f;
    if (istHour >= 4 && istHour < 12) return t('home.greeting_morning', "Good morning");
    if (istHour >= 12 && istHour < 17) return t('home.greeting_afternoon', "Good afternoon");
    return t('home.greeting_evening', "Good evening");
}

function showDriverHome(profile) {
    document.getElementById('driver-review-view')?.classList.add('d-none');
    document.getElementById('driver-review-view')?.classList.remove('d-flex');
    document.getElementById('driver-view')?.classList.remove('d-none');
    document.getElementById('driver-view')?.classList.add('d-flex');

    const welcomeName = document.getElementById('driver-welcome-name');
    if (welcomeName) {
        const rawName = String(profile.name || profile.displayName || "Driver").trim();
        const prefix = getGreetingPrefix();
        welcomeName.innerText = `${prefix}, ${rawName} 👋`;
    }

    const initialsEl = document.getElementById('driver-avatar-initials');
    const avatarCircle = document.getElementById('driver-greeting-avatar');
    if (avatarCircle) {
        if (profile.profile_photo_url || profile.avatarUrl) {
            avatarCircle.innerHTML = `<img src="${profile.profile_photo_url || profile.avatarUrl}" alt="Avatar">`;
        } else if (initialsEl) {
            const rawName = String(profile.name || "Driver").trim();
            const initials = rawName.split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase() || "DR";
            initialsEl.innerText = initials;
        }
    }
}

function getNotificationEligibleUntilDate() {
    return new Date(Date.now() + DRIVER_NOTIFICATION_ELIGIBLE_MS);
}

let isDutySwitchTransitioning = false;

function getDriverDutyStatus(profile = currentUser) {
    if (!profile) return "offline";
    if (profile.desiredAvailability) {
        return profile.desiredAvailability === "online" ? "online" : "offline";
    }
    if (profile.driverAvailability) {
        return profile.driverAvailability === "offline" ? "offline" : "online";
    }
    return "offline";
}

function isDriverDutyOnline() {
    return driverDutyOnline === true;
}

function stopPresenceTracking({ keepNative = false } = {}) {
    if (driverPresenceWatchId !== null) {
        navigator.geolocation.clearWatch(driverPresenceWatchId);
        driverPresenceWatchId = null;
    }
    if (driverDailyStatsUnsub) {
        driverDailyStatsUnsub();
        driverDailyStatsUnsub = null;
    }
    if (!keepNative) {
        stopDriverTracking();
    }
    releaseWakeLock();
}

async function ensureNativeDriverForegroundTracking() {
    // Keep the Android foreground service alive while the driver is online so
    // GPS keeps flowing when the app is minimized or the screen is locked.
    if (!window.LiphtUpNativeStatus?.startDriverTracking || !auth.currentUser) return;
    try {
        const token = await auth.currentUser.getIdToken();
        window.LiphtUpNativeStatus.startDriverTracking(JSON.stringify({
            state: "on_duty",
            rideId: "",
            authToken: token || "",
            refreshToken: auth.currentUser.refreshToken || "",
            apiBaseUrl: "https://liphtup.in"
        }));
    } catch (err) {
        console.warn("Could not start native driver foreground tracking:", err);
    }
}

function updateDutySwitchUi() {
    const switchInput = document.getElementById('driver-duty-switch');
    const pill = document.getElementById('driver-duty-pill');
    const pillText = document.getElementById('driver-duty-pill-text') || document.getElementById('driver-duty-status-text');
    const label = document.getElementById('driver-duty-state');
    const helper = document.getElementById('driver-duty-helper');
    const badge = document.getElementById('incoming-requests-badge');
    const noRidesMsg = document.getElementById('no-rides-msg');
    const listeningIndicator = document.getElementById('listening-indicator');

    const online = isDriverDutyOnline();

    if (switchInput) switchInput.checked = online;
    if (pill) {
        pill.classList.toggle('online', online);
        pill.classList.toggle('offline', !online);
    }
    if (pillText) {
        pillText.textContent = online ? t('driver.duty_online', "Online") : t('driver.duty_offline', "Offline");
    }
    if (label && (!switchInput || switchInput.dataset.busy !== "true")) {
        label.textContent = online ? t('driver.duty_online', "Online") : t('driver.duty_offline', "Offline");
    }
    if (helper) {
        helper.textContent = online
            ? t('driver.duty_helper', "Ride alerts can continue while you stay online, even if the app is minimized.")
            : t('driver.duty_helper_offline', "Passengers cannot see you and ride alerts are paused.");
    }
    if (listeningIndicator) {
        if (online) {
            listeningIndicator.classList.remove('d-none');
        } else {
            listeningIndicator.classList.add('d-none');
        }
    }

    // Dominant Online/Offline card & button UI update
    const dominantCard = document.getElementById('driver-status-card');
    const dominantPillBadge = document.getElementById('driver-status-pill-badge');
    const dominantPillText = document.getElementById('driver-status-pill-text');
    const dominantBtn = document.getElementById('driver-dominant-duty-btn');
    const dominantBtnText = document.getElementById('dominant-btn-text');
    const dominantBtnIcon = document.getElementById('dominant-btn-icon');

    if (dominantCard) {
        dominantCard.classList.toggle('online', online);
        dominantCard.classList.toggle('offline', !online);
    }
    if (dominantPillBadge) {
        dominantPillBadge.classList.toggle('online', online);
        dominantPillBadge.classList.toggle('offline', !online);
    }
    if (dominantPillText) {
        dominantPillText.textContent = online ? t('driver.you_are_online', "You are Online") : t('driver.you_are_offline', "You are Offline");
    }
    if (dominantBtn) {
        dominantBtn.classList.toggle('online-action', !online);
        dominantBtn.classList.toggle('offline-action', online);
        if (switchInput && switchInput.dataset.busy === "true") {
            if (dominantBtnText) dominantBtnText.textContent = t('common.updating', "Updating...");
            if (dominantBtnIcon) dominantBtnIcon.innerHTML = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true" style="width:16px;height:16px;border-width:2px;"></span>`;
        } else {
            if (dominantBtnText) {
                dominantBtnText.textContent = online ? t('driver.go_offline', "Go Offline") : t('driver.go_online', "Go Online");
            }
            if (dominantBtnIcon) {
                dominantBtnIcon.innerHTML = online
                    ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
                    : `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
            }
        }
    }

    if (noRidesMsg) {
        if (!online) {
            renderOfflineEmptyState(noRidesMsg);
            if (badge) badge.classList.add('d-none');
        } else {
            const ridesContainer = document.getElementById('available-rides-list');
            const hasCards = ridesContainer ? ridesContainer.querySelectorAll('.ride-request-card, .card[data-ride-id]').length > 0 : false;
            if (!hasCards) {
                renderOnlineEmptyState(noRidesMsg);
                if (badge) badge.classList.add('d-none');
            }
        }
    }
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
            console.warn("Token refresh retry failed:", retryErr);
        }
    }
    if ([502, 503, 504].includes(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        response = await doRequest(idToken);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        const error = new Error(data.error || data.detail || "Could not update driver availability.");
        error.backendUnavailable = [404, 405, 502, 503, 504].includes(response.status);
        error.status = response.status;
        error.details = data.details || null;
        throw error;
    }
    return data;
}

async function setDriverAvailability(status, locationData = null) {
    if (!auth.currentUser || !currentUser || currentUser.role !== "driver") return;
    const previousStatus = currentUser.driverAvailability;
    const previousDesired = currentUser.desiredAvailability;

    if (!locationData && status !== "offline") {
        locationData = readCachedDriverLocation();
    }

    // 1. Instant local & UI update (0ms latency)
    currentUser.driverAvailability = status;
    currentUser.desiredAvailability = status === "offline" ? "offline" : "online";
    driverDutyOnline = currentUser.desiredAvailability === "online";
    updateDutySwitchUi();
    cacheProfile(currentUser);

    if (status === "offline") {
        stopPresenceTracking();
        stopRideRequestRing();
    } else {
        startDriverPresenceTracking();
        setTimeout(() => {
            registerDriverPushToken(db, currentUser.uid).catch((error) => {
                console.warn("Driver push token registration failed:", error);
            });
        }, 0);
    }

    // 2. Fast background sync
    try {
        await updateDriverAvailabilityThroughBackend(status, locationData);
    } catch (error) {
        console.warn("Driver availability background sync failed:", error);
        // Rollback state if server rejected
        currentUser.driverAvailability = previousStatus;
        currentUser.desiredAvailability = previousDesired;
        driverDutyOnline = previousDesired === "online";
        updateDutySwitchUi();
        cacheProfile(currentUser);
        throw error;
    }
}

let presenceUpdateAbortController = null;
let presenceUpdateTimeoutId = null;

async function updateDriverPresenceLocation(lat, lng, fallbackAvailability = "searching", telemetry = {}) {
    try {
        const user = auth.currentUser;
        if (!user || !currentUser || currentUser.role !== "driver") return;
        if (!isDriverDutyOnline() && fallbackAvailability !== "busy") return;

        rememberDriverLocation({ lat, lng });
        if (currentUser) {
            currentUser.driverLocation = { lat, lng };
        }

        // Abort previous in-flight location update if a newer fix is being sent
        if (presenceUpdateAbortController) {
            try { presenceUpdateAbortController.abort(); } catch {}
            presenceUpdateAbortController = null;
        }
        if (presenceUpdateTimeoutId) {
            clearTimeout(presenceUpdateTimeoutId);
            presenceUpdateTimeoutId = null;
        }

        const controller = new AbortController();
        presenceUpdateAbortController = controller;
        presenceUpdateTimeoutId = setTimeout(() => {
            try { controller.abort(); } catch {}
        }, 8000);

        const idToken = await user.getIdToken(false);
        const response = await fetch("/api/rides/driver-location", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
            body: JSON.stringify({ lat, lng, rideId: currentlyAssignedRideId || null, ...telemetry }),
            signal: controller.signal
        });
        if (presenceUpdateAbortController === controller) {
            presenceUpdateAbortController = null;
            if (presenceUpdateTimeoutId) {
                clearTimeout(presenceUpdateTimeoutId);
                presenceUpdateTimeoutId = null;
            }
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
            console.warn("Driver presence update error:", data.error);
        }
    } catch (error) {
        if (error?.name === "AbortError") return;
        console.warn("Driver presence update failed:", error);
    }
}

function startDriverPresenceTracking() {
    if (!currentUser || currentUser.role !== "driver" || currentUser.verificationStatus !== "approved") return;
    if (!isDriverDutyOnline()) {
        stopPresenceTracking();
        return;
    }
    if (!navigator.geolocation) {
        console.warn("Driver presence tracking needs browser location access.");
        return;
    }

    stopPresenceTracking({ keepNative: true });
    ensureNativeDriverForegroundTracking();
    acquireWakeLock(); so the driver is visible on map immediately
    const cachedPos = readCachedDriverLocation();
    const now = Date.now();
    if (cachedPos && isDriverDutyOnline() && (now - (lastPresenceWriteAt || 0) > 4000)) {
        lastPresenceWrittenPosition = cachedPos;
        lastPresenceWriteAt = now;
        updateDriverPresenceLocation(cachedPos.lat, cachedPos.lng, "searching");
    }

    getQuickPosition(3000).then((pos) => {
        if (pos && isDriverDutyOnline() && (Date.now() - (lastPresenceWriteAt || 0) > 3000)) {
            rememberDriverLocation(pos);
            lastPresenceWrittenPosition = pos;
            lastPresenceWriteAt = Date.now();
            updateDriverPresenceLocation(pos.lat, pos.lng, "searching");
        }
    }).catch(() => {});

    driverPresenceWatchId = navigator.geolocation.watchPosition(
        async (position) => {
            try {
                if (!isDriverDutyOnline()) {
                    stopPresenceTracking();
                    return;
                }
                const rawCoords = { lat: position.coords.latitude, lng: position.coords.longitude };
                const smoothed = smoothGpsCoordinate(
                    lastPresenceSmoothedPosition,
                    rawCoords,
                    position.coords.accuracy
                );
                lastPresenceSmoothedPosition = smoothed;

                if (!shouldWriteDriverLocation(lastPresenceWrittenPosition, lastPresenceWriteAt, smoothed)) {
                    return;
                }
                lastPresenceWrittenPosition = smoothed;
                lastPresenceWriteAt = Date.now();

                const { lat, lng } = smoothed;
                const coords = { lat, lng };
                rememberDriverLocation(coords);
                const telemetryResult = buildDriverTelemetry(
                    coords,
                    position.coords,
                    lastPresenceHeadingPosition,
                    lastPresenceHeading
                );
                lastPresenceHeadingPosition = coords;
                lastPresenceHeading = telemetryResult.heading;
                await updateDriverPresenceLocation(lat, lng, "searching", telemetryResult.telemetry);
            } catch (error) {
                console.warn("Driver presence update failed:", error);
            }
        },
        (error) => {
            console.warn("Driver presence GPS failed:", error);
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );
}

function resetActiveTripButtons(status = "accepted") {
    const arrivedBtn = document.getElementById('arrived-trip-btn');
    const startBtn = document.getElementById('start-trip-btn');
    const completeBtn = document.getElementById('complete-trip-btn');

    arrivedBtn.classList.add('d-none');
    startBtn.classList.add('d-none');
    completeBtn.classList.toggle('d-none', status !== "en_route");
    completeBtn.disabled = status !== "en_route";
}

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function renderActivePassengerContact(ride = {}) {
    const rawPassengerName = String(ride.passenger_name || "Passenger").trim() || "Passenger";
    const passengerName = escapeHtml(rawPassengerName);
    const passengerInitial = escapeHtml(rawPassengerName.charAt(0).toUpperCase() || "P");
    const passengerPhone = String(ride.passenger_phone || "").trim();
    const callablePhone = passengerPhone.replace(/[^\d+]/g, "");

    return `
        <div class="active-passenger-contact">
            <div class="active-passenger-avatar" aria-hidden="true">${passengerInitial}</div>
            <div class="active-passenger-copy">
                <span>${t('common.passenger', "Passenger")}</span>
                <strong>${passengerName}</strong>
            </div>
            ${callablePhone ? `
                <a class="active-passenger-call" href="tel:${callablePhone}" aria-label="${t('driver.call_btn', 'Call')} ${passengerName}">
                    <span class="webicon webicon-call" aria-hidden="true" style="width:14px;height:14px;"></span>
                    <small>${t('driver.call_btn', 'Call')}</small>
                </a>
            ` : `
                <button class="active-passenger-call" type="button" disabled aria-label="Passenger phone unavailable">
                    <span class="webicon webicon-call" aria-hidden="true" style="width:14px;height:14px;"></span>
                    <small>${t('driver.call_btn', 'Call')}</small>
                </button>
            `}
        </div>
    `;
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

function renderActiveTripRoute(ride = {}) {
    const pickup = escapeHtml(getRideDisplayAddress(ride, "pickup"));
    const destination = escapeHtml(getRideDisplayAddress(ride, "drop"));
    const distanceLabel = formatRideDistance(ride.distance_km);
    const durationLabel = formatRideDuration(ride.duration_minutes);

    return `
        <div class="active-trip-route" aria-label="Active trip route">
            <div class="active-trip-place">
                <span class="active-route-dot pickup" aria-hidden="true"></span>
                <div>
                    <small>${t('driver.pickup_tag', 'Pickup')}</small>
                    <strong>${pickup}</strong>
                </div>
            </div>
            <div class="active-route-line" aria-hidden="true"></div>
            <div class="active-trip-place">
                <span class="active-route-dot destination" aria-hidden="true"></span>
                <div>
                    <small>${t('driver.destination_tag', 'Destination')}</small>
                    <strong>${destination}</strong>
                </div>
            </div>
            <div class="active-trip-metrics">
                <div><small>${t('history.total_distance', 'Distance')}</small><strong>${distanceLabel}</strong></div>
                <div><small>${t('driver.estimated_time', 'Estimated time')}</small><strong>${durationLabel}</strong></div>
            </div>
        </div>
    `;
}

function renderActiveTripStatus(status, rideData = activeDriverRideData) {
    activeDriverRenderedStatus = status;
    activeDriverRideData = { ...(activeDriverRideData || {}), ...(rideData || {}), status };

    const labels = {
        accepted: t('driver.pin_verification_required', "PIN verification required"),
        arrived: t('driver.arrived_ready_to_start', "Arrived at pickup - ready to start"),
        started: t('driver.trip_started_drive', "Trip started - drive to destination"),
        en_route: t('driver.trip_in_progress_title', "Trip in Progress")
    };

    const activeTripDetails = document.getElementById('active-trip-details');
    const gpsStatusText = document.getElementById('gps-status')?.innerText || "GPS locking...";
    const pinVerificationHtml = status === "accepted" ? `
        <div id="verification-pin-panel" class="mt-3">
            <label for="verification-pin-input" class="form-label fw-semibold mb-1">${t('driver.passenger_pin_label', "Passenger PIN")}</label>
            <input id="verification-pin-input" type="tel" maxlength="4" inputmode="numeric" class="form-control text-center fw-bold mb-2" placeholder="${t('driver.enter_pin_placeholder', "Enter 4-digit PIN")}">
            <button id="verify-pin-btn" class="btn btn-success w-100 fw-bold">
                ${t('driver.start_trip_action', "Start Trip")}
            </button>
        </div>
    ` : "";

    activeTripDetails.innerHTML = `
        ${renderActivePassengerContact(activeDriverRideData)}
        ${renderActiveTripRoute(activeDriverRideData)}
        <p class="mb-1"><strong>Status:</strong> ${labels[status] || status}</p>
        <p class="mb-0 text-secondary" id="gps-status">${gpsStatusText}</p>
        ${pinVerificationHtml}
    `;

    resetActiveTripButtons(status);

    const verifyPinBtn = document.getElementById('verify-pin-btn');
    if (verifyPinBtn) {
        verifyPinBtn.addEventListener('click', () => verifyAndStartTrip(currentlyAssignedRideId));
    }
}

function showDriverActiveTripPanel(status, rideData = activeDriverRideData) {
    document.getElementById('active-trip-container').classList.remove('d-none');
    document.getElementById('active-trip-details').innerHTML = `
        <p class="mb-1"><strong>Status:</strong> Restoring active trip...</p>
        <p class="mb-0 text-secondary" id="gps-status">GPS locking...</p>
    `;
    renderActiveTripStatus(status, rideData);
}

function buildTripHistoryRecord(rideId, rideData) {
    const status = rideData.status || "verified";
    const isCancelled = status === "cancelled_by_passenger" || status === "cancelled_by_driver";
    const isCompleted = status === "completed";
    const cancelledBy = status === "cancelled_by_passenger"
        ? "passenger"
        : status === "cancelled_by_driver"
            ? "driver"
            : "";

    return {
        ride_id: rideId,
        passenger_id: rideData.passenger_id || null,
        driver_id: rideData.driver_id || null,
        pickup_location: getRideDisplayAddress(rideData, "pickup") || "Pickup not recorded",
        pickup_display_address: rideData.pickup_display_address || "",
        pickup_formatted_address: rideData.pickup_formatted_address || "",
        pickup_landmark: rideData.pickup_landmark || "",
        drop_location: getRideDisplayAddress(rideData, "drop") || "Drop not recorded",
        drop_display_address: rideData.drop_display_address || "",
        drop_formatted_address: rideData.drop_formatted_address || rideData.drop_full_address || "",
        drop_full_address: rideData.drop_full_address || "",
        drop_landmark: rideData.drop_landmark || "",
        verifiedAt: rideData.pinVerifiedAt || rideData.verifiedAt || serverTimestamp(),
        completedAt: isCompleted ? rideData.completedAt || serverTimestamp() : null,
        cancelledAt: isCancelled ? rideData.cancelledAt || serverTimestamp() : null,
        finalStatusAt: isCompleted
            ? rideData.completedAt || serverTimestamp()
            : isCancelled
                ? rideData.cancelledAt || serverTimestamp()
                : null,
        paidAt: rideData.payment_status === "paid" ? rideData.paidAt || serverTimestamp() : null,
        distance_km: Number(rideData.distance_km || 0),
        duration_minutes: Number(rideData.duration_minutes || 0),
        fare_amount: Number(rideData.fare || 0),
        trip_status: status,
        final_status: isCompleted ? "completed" : isCancelled ? "cancelled" : "verified",
        cancelled_by: cancelledBy,
        payment_status: rideData.payment_status || "pending",
        driver_name: rideData.driver_name || "Driver",
        passenger_name: rideData.passenger_name || "Passenger",
        vehicle_model: rideData.vehicle_model || "Vehicle",
        vehicle_number: rideData.vehicle_number || "Number not recorded",
        vehicle_details: `${rideData.vehicle_model || "Vehicle"} - ${rideData.vehicle_number || "Number not recorded"}`,
        vehicle_type: rideData.vehicle_type || "",
        service_name: rideData.service_name || getServiceLabel(rideData.vehicle_type),
        passenger_capacity: Number(rideData.passenger_capacity || (rideData.vehicle_type === "auto" ? 4 : 1)),
        source: rideData.source || "client_verification",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
    };
}

async function markRidePaidAndCreateHistory(rideId) {
    if (!rideId) {
        await showAlert("No completed ride found for payment confirmation.");
        return false;
    }

    try {
        await transitionRideThroughBackend(rideId, "mark_paid");
        return true;
    } catch (error) {
        console.error("Trip history creation failed:", error);
        await showAlert(error.message || "Could not confirm payment and save trip history.");
        return false;
    }
}

async function transitionRideThroughBackend(rideId, action, pin = "") {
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
}

async function restoreDriverActiveRide() {
    if (!currentUser || currentUser.role !== "driver" || currentUser.verificationStatus !== "approved") return;

    try {
        const activeRideQuery = query(
            collection(db, "rides"),
            where("driver_id", "==", currentUser.uid),
            where("status", "in", DRIVER_ACTIVE_STATUSES)
        );
        const activeRideSnap = await getDocs(activeRideQuery);

        if (activeRideSnap.empty) return;

        const activeRideDoc = activeRideSnap.docs[0];
        const rideRef = doc(db, "rides", activeRideDoc.id);
        currentlyAssignedRideId = activeRideDoc.id;
        await setDriverAvailability("busy");
        activeDriverRideData = activeRideDoc.data();
        showDriverActiveTripPanel(activeDriverRideData.status, activeDriverRideData);
        attachDriverTripListener(rideRef);
        startDriverGpsBroadcast(rideRef);
    } catch (error) {
        console.error("Driver active ride restoration failed:", error);
    }
}

function initDriverJobsStream() {
    if (activeDriverJobsListener) {
        activeDriverJobsListener();
        activeDriverJobsListener = null;
    }

    const ridesContainer = document.getElementById('available-rides-list');
    const noRidesMsg = document.getElementById('no-rides-msg');
    const requestsBadge = document.getElementById('incoming-requests-badge');
    const requestsCount = document.getElementById('incoming-requests-count');

    if (!ridesContainer || !currentUser?.uid) return;

    const q = query(
        collection(db, "rides"),
        where("eligible_driver_ids", "array-contains", currentUser.uid)
    );

    activeDriverJobsListener = onSnapshot(q, (querySnapshot) => {
        ridesContainer.innerHTML = "";
        ridesContainer.appendChild(noRidesMsg);

        if (querySnapshot.empty || !isDriverDutyOnline()) {
            clearAllRideRequestTimers();
            stopRideRequestRing();
            noRidesMsg.classList.remove('d-none');
            if (!isDriverDutyOnline()) {
                renderOfflineEmptyState(noRidesMsg);
            } else {
                renderOnlineEmptyState(noRidesMsg);
            }
            if (requestsBadge) requestsBadge.classList.add('d-none');
            return;
        }

        const validSnapshotRideIds = new Set();
        querySnapshot.forEach((docSnapshot) => validSnapshotRideIds.add(docSnapshot.id));

        // Clear timers for any ride that is no longer active / pending in the snapshot
        activeRideRequestTimers.forEach((_, trackedRideId) => {
            if (!validSnapshotRideIds.has(trackedRideId)) {
                clearRideRequestTimer(trackedRideId);
            }
        });

        let renderedRideCount = 0;
        let firstPendingRide = null;

        const ignored = loadIgnoredRideIds();
        const driverVehicleType = inferVehicleTypeFromProfile(currentUser);
        querySnapshot.forEach((docSnapshot) => {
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
            if (!isEligibleTarget && ride.vehicle_type && driverVehicleType && ride.vehicle_type !== driverVehicleType && ride.vehicle_type !== "share") {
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

            const isShare = ride.rideType === "share";
            const passengerPhone = String(ride.passenger_phone || ride.passengerPhone || "").trim();
            const callablePhone = passengerPhone.replace(/[^\d+]/g, "");
            const passengerName = escapeHtml(ride.passenger_name || "Passenger");
            const fareAmount = Math.round(Number(ride.fare) || 0);
            const passCount = ride.passenger_capacity || (ride.vehicle_type === "auto" ? 3 : 1);
            const passLabel = Number(passCount) === 1 ? t('common.passenger', "passenger") : t('driver.passengers_count', "passengers");
            const pickupAddr = escapeHtml(getRideDisplayAddress(ride, "pickup"));
            const dropAddr = escapeHtml(getRideDisplayAddress(ride, "drop"));

            const card = document.createElement('div');
            if (isShare) {
                card.className = "ride-request-card card shadow-sm mb-3 driver-first-share-request-card";
                card.dataset.rideId = rideId;
                card.dataset.rideType = "share";
                card.dataset.fare = String(fareAmount);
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
                            <div class="df-share-timer-pill ${remainingMs <= 60000 ? 'is-urgent' : ''}" id="req-timer-${rideId}">
                                <span class="df-share-timer-icon">⏳</span>
                                <span>${t('driver.expires_in', 'Expires in')}</span>
                                <strong id="req-timer-val-${rideId}">${formatCountdownTimer(remainingMs)}</strong>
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

                    <button class="df-share-accept-btn accept-job-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}" data-ride-type="share" data-fare="${fareAmount}">
                        <div class="df-share-accept-main">
                            <span class="df-share-check-icon">✓</span>
                            <span>${t('driver.share_ride_accept_btn', 'Accept Share Ride Request')}</span>
                        </div>
                        <div class="df-share-accept-sub">${t('driver.share_ride_accept_sub', 'Pick up other rider(s) en route')}</div>
                    </button>
                    <button class="df-share-ignore-btn ignore-job-btn" type="button" data-id="${rideId}" data-ride-id="${rideId}">
                        <span>✕</span> ${t('driver.ignore_btn', 'Ignore')}
                    </button>
                `;
            } else {
                card.className = "ride-request-card card shadow-sm p-3 mb-3";
                card.dataset.rideId = rideId;
                card.dataset.rideType = ride.rideType || "normal";
                card.dataset.fare = String(fareAmount);
                card.innerHTML = `
                    <div class="request-header-row">
                        <div class="passenger-name-wrap">
                            <h5 class="passenger-name mb-1">${passengerName}</h5>
                            <span class="vehicle-capacity-badge">
                                <span>👤</span> ${ride.service_name || getServiceLabel(ride.vehicle_type)} · ${passCount} ${passLabel}
                            </span>
                        </div>
                        <div class="d-flex flex-column align-items-end gap-1">
                            <span class="fare-badge">₹${fareAmount}</span>
                            <div class="request-timer-pill ${remainingMs <= 60000 ? 'is-urgent' : ''}" id="req-timer-${rideId}">
                                <span class="timer-icon">⏳</span>
                                <span class="timer-label">${t('driver.expires_in', "Expires in")}</span>
                                <strong class="timer-val" id="req-timer-val-${rideId}">${formatCountdownTimer(remainingMs)}</strong>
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
                                <span class="route-address">${pickupAddr}</span>
                            </div>
                        </div>
                        <div class="route-step drop">
                            <span class="route-dot red"></span>
                            <div class="route-text-group">
                                <span class="route-label">${t('driver.to_label', "To: ")}</span>
                                <span class="route-address">${dropAddr}</span>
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

                    <button class="btn-accept-ride accept-job-btn" data-id="${rideId}">
                        <span>✓</span> ${t('driver.accept_ride_request_btn', "Accept Ride Request")}
                    </button>
                    <button class="btn-ignore-ride ignore-job-btn" data-id="${rideId}">
                        <span>✕</span> ${t('driver.ignore_btn', "Ignore")}
                    </button>
                `;
            }

            ridesContainer.appendChild(card);
            attachRideCardCountdown(rideId, ride);
        });

        if (renderedRideCount === 0) {
            stopRideRequestRing();
            noRidesMsg.classList.remove('d-none');
            renderOnlineEmptyState(noRidesMsg);
            if (requestsBadge) requestsBadge.classList.add('d-none');
        } else {
            noRidesMsg.classList.add('d-none');
            if (requestsBadge && requestsCount) {
                requestsCount.textContent = `${renderedRideCount} New`;
                requestsBadge.classList.remove('d-none');
            }
            startRideRequestRing(firstPendingRide || {});
        }

        document.querySelectorAll('.accept-job-btn').forEach(btn => {
            btn.addEventListener('click', (event) => acceptRideJob(event.currentTarget.getAttribute('data-id')));
        });
        document.querySelectorAll('.ignore-job-btn').forEach(btn => {
            btn.addEventListener('click', (event) => ignoreRideRequest(event.currentTarget.getAttribute('data-id')));
        });
        document.querySelectorAll('.js-share-info-modal-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                showAlert(t('driver.share_ride_info_modal_desc', "On a Shared Ride, you can pick up up to 3 additional passengers along the way or nearby. Each passenger pays a fixed fare."));
            });
        });
    });
}

function attachDriverTripListener(rideRef) {
    if (activeDriverTripListener) activeDriverTripListener();

    activeDriverTripListener = onSnapshot(rideRef, (docSnap) => {
        if (!docSnap.exists()) return;
        const currentRideData = docSnap.data();

        if (["cancelled_by_passenger", "cancelled_by_driver", "cancelled"].includes(currentRideData.status)) {
            const cancelledMsg = currentRideData.status === "cancelled_by_passenger"
                ? "Passenger cancelled this ride. You are back online."
                : "Trip cancelled. You are back online.";
            showAlert(cancelledMsg);
            releaseWakeLock();

            if (activeDriverLocationWatchId !== null) {
                navigator.geolocation.clearWatch(activeDriverLocationWatchId);
                activeDriverLocationWatchId = null;
            }

            document.getElementById('active-trip-container')?.classList.add('d-none');
            currentlyAssignedRideId = null;
            activeDriverRideData = null;
            activeDriverRenderedStatus = null;
            setDriverAvailability("searching");

            if (activeDriverTripListener) {
                activeDriverTripListener();
                activeDriverTripListener = null;
            }
            return;
        }

        if (DRIVER_ACTIVE_STATUSES.includes(currentRideData.status)) {
            const passengerChanged = currentRideData.passenger_name !== activeDriverRideData?.passenger_name
                || currentRideData.passenger_phone !== activeDriverRideData?.passenger_phone;
            activeDriverRideData = currentRideData;
            if (currentRideData.status !== activeDriverRenderedStatus || passengerChanged) {
                renderActiveTripStatus(currentRideData.status, currentRideData);
            }
        }
    });
}

function startDriverGpsBroadcast(rideRef) {
    if (!navigator.geolocation) return;

    if (activeDriverLocationWatchId !== null) {
        navigator.geolocation.clearWatch(activeDriverLocationWatchId);
        activeDriverLocationWatchId = null;
    }

    lastActiveSmoothedPosition = null;
    lastActiveWrittenPosition = null;
    lastActiveWriteAt = 0;
    lastActiveHeadingPosition = null;
    lastActiveHeading = null;

    activeDriverLocationWatchId = navigator.geolocation.watchPosition(
        async (position) => {
            const rawCoords = { lat: position.coords.latitude, lng: position.coords.longitude };
            const smoothed = smoothGpsCoordinate(
                lastActiveSmoothedPosition,
                rawCoords,
                position.coords.accuracy
            );
            lastActiveSmoothedPosition = smoothed;

            if (!shouldWriteDriverLocation(
                lastActiveWrittenPosition,
                lastActiveWriteAt,
                smoothed,
                DRIVER_ACTIVE_LOCATION_WRITE_DISTANCE_METERS,
                DRIVER_ACTIVE_LOCATION_WRITE_MIN_INTERVAL_MS
            )) {
                return;
            }

            lastActiveWrittenPosition = smoothed;
            lastActiveWriteAt = Date.now();

            const lat = smoothed.lat;
            const lng = smoothed.lng;
            const coords = { lat, lng };
            const telemetryResult = buildDriverTelemetry(
                coords,
                position.coords,
                lastActiveHeadingPosition,
                lastActiveHeading
            );
            lastActiveHeadingPosition = coords;
            lastActiveHeading = telemetryResult.heading;

            if (currentlyAssignedRideId) {
                await updateDriverPresenceLocation(lat, lng, "busy", telemetryResult.telemetry);
                document.getElementById('gps-status').innerText = "GPS Active & Broadcasting";
            }
        },
        (error) => {
            console.error("GPS Tracking Error:", error);
            document.getElementById('gps-status').innerText = "GPS Signal Lost. Please enable location.";
        },
        { enableHighAccuracy: true, maximumAge: 0 }
    );
}

function setRideListBusy(busy) {
    document.querySelectorAll('.accept-job-btn, .ignore-job-btn').forEach((btn) => {
        if (busy) {
            btn.dataset.luWasDisabled = btn.disabled ? "1" : "0";
            btn.disabled = true;
        } else if (btn.dataset.luWasDisabled !== undefined) {
            btn.disabled = btn.dataset.luWasDisabled === "1";
            delete btn.dataset.luWasDisabled;
        }
    });
}

let isAcceptingRideJob = false;

async function acceptRideJob(rideId) {
    if (!rideId || isAcceptingRideJob) return;

    const clickedBtn = document.querySelector(`.accept-job-btn[data-id="${CSS.escape(rideId)}"]`);
    if (clickedBtn && (clickedBtn.dataset.busy === "true" || clickedBtn.disabled)) return;

    const rideCard = clickedBtn?.closest('.ride-request-card, .card');
    const rideType = rideCard?.dataset?.rideType || clickedBtn?.dataset?.rideType || "";
    const rideFare = rideCard?.dataset?.fare || clickedBtn?.dataset?.fare || "";
    if (rideType === "share") {
        const confirmed = await showConfirm(
            `Shared Ride: You can pick up up to 3 additional passengers through app requests or along the way. Each passenger pays a fixed ₹${rideFare || '10'}. Pickup requests are not guaranteed.`,
            { okText: t('common.confirm', "Confirm"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmed) return;
    }

    if (isAcceptingRideJob) return;
    isAcceptingRideJob = true;

    setRideListBusy(true);
    const restoreBtn = setButtonBusy(clickedBtn, t('driver.accepting', "Accepting…"));

    try {
        clearRideRequestTimer(rideId);
        stopRideRequestRing();
        driverPostRideAvailability = currentUser?.desiredAvailability === "offline" ? "offline" : "searching";

        // 1. Transactional backend acceptance (server atomically updates ride status to 'accepted' and driver availability to 'busy')
        const result = await acceptRideThroughBackend(rideId);
        const acceptedRideData = result.ride || {};

        // 2. Synchronize in-memory profile and state
        currentlyAssignedRideId = rideId;
        activeDriverRideData = acceptedRideData;
        if (currentUser) {
            currentUser.driverAvailability = "busy";
            currentUser.desiredAvailability = "online";
            cacheProfile(currentUser);
        }
        driverDutyOnline = true;
        updateDutySwitchUi();

        // 3. Show smooth page loader
        window.LiphtUpLoading?.showPageLoader?.(t('driver.ride_accepted_opening', "Ride accepted — opening trip console…"));

        // 4. Smooth, immediate navigation to Driver Services page (compatible with web and Capacitor Android)
        const targetPath = `/driver-service.html?rideId=${encodeURIComponent(rideId)}`;
        const destUrl = window.getPlatformUrl ? window.getPlatformUrl(targetPath) : targetPath;
        if (window.navigateToPage) {
            window.navigateToPage(destUrl);
        } else {
            window.location.replace(destUrl);
        }
    } catch (error) {
        console.error("Failed to accept ride request:", error);
        isAcceptingRideJob = false;
        restoreBtn();
        setRideListBusy(false);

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
            await showAlert(error.message || t('driver.could_not_accept_ride', "Could not accept this ride."));
        }
    }
}

async function acceptRideThroughBackend(rideId) {
    let idToken = await getAuthToken(false);
    if (!idToken) throw new Error(t('common.auth_required', "Authentication is required."));
    let response = await fetch(`/api/rides/${encodeURIComponent(rideId)}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` }
    });
    if (response.status === 401) {
        try {
            idToken = await getAuthToken(true);
            if (idToken) {
                response = await fetch(`/api/rides/${encodeURIComponent(rideId)}/accept`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${idToken}` }
                });
            }
        } catch (retryErr) {
            console.warn("Token refresh retry for accept failed:", retryErr);
        }
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        const error = new Error(data.error || "Could not accept this ride.");
        error.backendUnavailable = [404, 405, 502, 503].includes(response.status);
        throw error;
    }
    return data;
}

async function updateActiveRideStatus(nextStatus) {
    if (!currentlyAssignedRideId) {
        console.error("Cannot update trip status: active ride tracker lost.");
        return;
    }

    try {
        const backendAction = { arrived: "arrive", started: "start" }[nextStatus];
        if (!backendAction) throw new Error(`Unsupported ride status: ${nextStatus}.`);
        const result = await transitionRideThroughBackend(currentlyAssignedRideId, backendAction);
        activeDriverRideData = result.ride || { ...activeDriverRideData, status: nextStatus };
        renderActiveTripStatus(nextStatus, activeDriverRideData);
    } catch (error) {
        console.error("Trip status update failed:", error);
        await showAlert("Could not update trip status. Please try again.");
    }
}

let isOnboardingVerifyingPin = false;

async function verifyAndStartTrip(rideId) {
    if (!rideId) {
        await showAlert("No active ride found for PIN verification.");
        return;
    }
    if (isOnboardingVerifyingPin) return;

    const pinInput = document.getElementById('verification-pin-input');
    const typedPin = pinInput ? pinInput.value.trim() : "";

    if (!/^\d{4}$/.test(typedPin)) {
        await showAlert("Please enter the 4-digit passenger PIN.");
        return;
    }

    isOnboardingVerifyingPin = true;
    try {
        const result = await transitionRideThroughBackend(rideId, "verify_pin", typedPin);
        activeDriverRideData = result.ride || { ...activeDriverRideData, status: "en_route" };

        const verificationPanel = document.getElementById('verification-pin-panel');
        if (verificationPanel) verificationPanel.classList.add('d-none');

        renderActiveTripStatus("en_route", activeDriverRideData);
    } catch (error) {
        console.error("PIN verification failed:", error);
        await showAlert(error?.message || "Could not verify PIN. Please try again.");
    } finally {
        isOnboardingVerifyingPin = false;
    }
}

async function completeRideJob() {
    if (!currentlyAssignedRideId) {
        console.error("Cannot complete trip: active tracker lost.");
        return;
    }

    const completedRideId = currentlyAssignedRideId;
    try {
        const result = await transitionRideThroughBackend(completedRideId, "complete");
        const rideData = result.ride || activeDriverRideData || {};
        const totalFarePaise = Number(rideData.farePaise) || Math.round(parseFloat(rideData.fare || 0) * 100);
        const walletPaidPaise = Number(rideData.walletPaidAmountPaise) || Math.round(parseFloat(rideData.wallet_paid_amount || 0) * 100);
        const couponApplied = rideData.couponApplied;
        const couponDiscountPaise = couponApplied 
            ? (Number(couponApplied.discountPaise) || Math.round(parseFloat(couponApplied.discountAmount || 0) * 100)) 
            : (Number(rideData.couponDiscountAmountPaise) || 0);

        const remainingFarePaise = (rideData.remainingFarePaise !== undefined) 
            ? Number(rideData.remainingFarePaise) 
            : Math.max(0, totalFarePaise - (walletPaidPaise + couponDiscountPaise));

        const totalFare = totalFarePaise / 100.0;
        const walletPaidAmount = walletPaidPaise / 100.0;
        const couponDiscountAmount = couponDiscountPaise / 100.0;
        const subsidyPaidAmount = (walletPaidPaise + couponDiscountPaise) / 100.0;
        const remainingFare = remainingFarePaise / 100.0;

        pendingDriverPaymentRideId = completedRideId;
        const finalFareEl = document.getElementById('driver-final-fare');
        if (finalFareEl) finalFareEl.innerText = `₹${Math.round(remainingFare)}`;

        const summaryTotalEl = document.getElementById('driver-summary-total');
        if (summaryTotalEl) summaryTotalEl.innerText = `₹${Math.round(totalFare)}`;

        const summaryPaidEl = document.getElementById('driver-summary-paid');
        if (summaryPaidEl) summaryPaidEl.innerText = `₹${Math.round(subsidyPaidAmount)}`;

        const summaryCollectEl = document.getElementById('driver-summary-collect');
        if (summaryCollectEl) summaryCollectEl.innerText = `₹${Math.round(remainingFare)}`;

        const driverUPI = (currentUser?.upiId || currentUser?.upi_id || getCachedProfile()?.upiId || "").trim();
        const driverName = currentUser?.name || getCachedProfile()?.name || "Driver";

        await renderDriverFareQr({
            containerSelector: '.driver-fare-qr-box',
            imgElementId: 'upi-qr-image',
            driverUpi: driverUPI,
            driverName: driverName,
            remainingFare: remainingFare,
            walletPaidAmount: walletPaidAmount,
            couponDiscountAmount: couponDiscountAmount
        });

        document.getElementById('driver-payment-view').classList.remove('d-none');
        renderFareAdjustmentNote('driver-fare-note', result.ride);
        if (activeDriverTripListener) activeDriverTripListener();
        activeDriverRideData = null;
        activeDriverRenderedStatus = null;
        currentlyAssignedRideId = null;
        releaseWakeLock();
        await setDriverAvailability(driverPostRideAvailability);
    } catch (error) {
        console.error("Error finalizing ride transaction:", error);
        await showAlert("Database connection dropped during checkout.");
    }
}

async function cancelRideByDriver(rideId) {
    rideId = rideId || currentlyAssignedRideId;
    if (!rideId) {
        await showAlert("No active trip found to cancel.");
        return;
    }

    if (!(await showConfirm(t('driver.cancel_trip_confirm', "Are you sure that you want to cancel the ride?")))) return;

    try {
        const result = await transitionRideThroughBackend(rideId, "cancel");
        if (activeDriverTripListener) activeDriverTripListener();

        if (activeDriverLocationWatchId !== null) {
            navigator.geolocation.clearWatch(activeDriverLocationWatchId);
            activeDriverLocationWatchId = null;
        }

        document.getElementById('active-trip-container').classList.add('d-none');
        activeDriverRideData = null;
        activeDriverRenderedStatus = null;
        await showAlert(fareAdjustmentMessage(result.ride, "Trip cancelled. You are back online."));

        currentlyAssignedRideId = null;
        releaseWakeLock();
        await setDriverAvailability("searching").catch((err) => {
            console.warn("Availability sync after cancel failed:", err);
        });
    } catch (error) {
        console.error("Driver cancel execution failure:", error);
    }
}

function subscribeDriverDailyStats(uid) {
    if (driverDailyStatsUnsub) {
        driverDailyStatsUnsub();
        driverDailyStatsUnsub = null;
    }
    if (!uid) return;

    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istDate = new Date(now.getTime() + (now.getTimezoneOffset() * 60000) + istOffset);
    const dayStr = istDate.toISOString().slice(0, 10);

    const updateUi = (earn, trips) => {
        const earnEl = document.getElementById('driver-home-today-earnings');
        const tripsEl = document.getElementById('driver-home-today-trips');
        if (earnEl) {
            const amount = Number(earn) || 0;
            earnEl.textContent = `₹${Math.round(amount).toLocaleString('en-IN')}`;
        }
        if (tripsEl) {
            const count = Math.max(0, Math.floor(Number(trips) || 0));
            tripsEl.textContent = count.toLocaleString('en-IN');
        }
    };

    try {
        driverDailyStatsUnsub = onSnapshot(doc(db, "driverDailyStats", `${uid}_${dayStr}`), (snap) => {
            if (snap.exists()) {
                const data = snap.data() || {};
                updateUi(data.earnings, data.completed_rides);
            }
        }, (err) => {
            console.warn("Daily stats subscription notice:", err);
        });
    } catch (e) {
        console.warn("Could not attach daily stats listener:", e);
    }

    authFetch("/api/rides/driver-dashboard")
        .then(res => res.json())
        .then(data => {
            if (data?.ok && data.today) {
                updateUi(data.today.earnings, data.today.completedRides);
            }
        })
        .catch(() => {});
}

function startDriverConsole(profile) {
    if (activeConsoleUid === profile.uid) {
        currentUser = { ...(currentUser || {}), ...profile };
        if (!isDutySwitchTransitioning) {
            driverDutyOnline = getDriverDutyStatus(currentUser) === "online";
            showDriverHome(currentUser);
            updateDutySwitchUi();
        }
        if (isDriverDutyOnline()) {
            if (driverPresenceWatchId === null) {
                startDriverPresenceTracking();
            }
        } else {
            stopPresenceTracking();
        }
        return;
    }

    activeConsoleUid = profile.uid;
    subscribeDriverDailyStats(profile.uid);
    currentUser = { ...(currentUser || {}), ...profile };
    if (!isDutySwitchTransitioning) {
        driverDutyOnline = getDriverDutyStatus(currentUser) === "online";
        showDriverHome(currentUser);
        updateDutySwitchUi();
    }

    if (isDriverDutyOnline()) {
        const initialLoc = readCachedDriverLocation();
        setDriverAvailability(currentUser.driverAvailability === "busy" ? "busy" : "searching", initialLoc).catch((error) => {
            console.warn("Initial driver availability sync failed:", error);
        });
        startDriverPresenceTracking();
        registerDriverPushToken(db, currentUser.uid).catch((error) => {
            console.warn("Initial driver push token registration failed:", error);
        });
    } else {
        stopPresenceTracking();
    }

    initDriverJobsStream();
    restoreDriverActiveRide();
}

function routeDriverProfile(profile) {
    const isCurrent = window.isCurrentPage || ((p) => window.location.pathname.includes(p));

    if (profile.role !== "driver") {
        if (!isCurrent('index.html')) {
            window.location.replace("/index.html");
        }
        return;
    }

    const urlParams = new URLSearchParams(window.location.search);
    let pendingRideId = urlParams.get('rideId');
    if (!pendingRideId && window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.consumePendingRideId === 'function') {
        pendingRideId = window.LiphtUpNativeStatus.consumePendingRideId();
    }
    if (pendingRideId && profile.verificationStatus === "approved") {
        const targetUrl = `/driver-service.html?rideId=${encodeURIComponent(pendingRideId)}&from=push`;
        window.location.replace(window.getPlatformUrl ? window.getPlatformUrl(targetUrl) : targetUrl);
        return;
    }

    currentUser = profile;
    cacheProfile(profile);

    const status = profile.verificationStatus || "pending_review";

    // Evaluate account status modal
    const isModalActive = driverStatusManager.evaluateStatus(profile, {
        onAcknowledged: (updatedProfile) => {
            currentUser = updatedProfile;
            cacheProfile(updatedProfile);
            startDriverConsole(updatedProfile);
        },
        onReapplied: (updatedProfile) => {
            currentUser = updatedProfile;
            cacheProfile(updatedProfile);
            stopPresenceTracking();
            stopRideRequestRing();
            driverDutyOnline = false;
            updateDutySwitchUi();
        }
    });

    if (status === "approved" && !isModalActive) {
        startDriverConsole(profile);
    } else if (status !== "approved") {
        // Stop active background presence tracking and ride rings if not approved
        stopPresenceTracking();
        stopRideRequestRing();
        driverDutyOnline = false;
        updateDutySwitchUi();
    }
}

const cachedProfile = getCachedProfile();
if (cachedProfile) {
    routeDriverProfile(cachedProfile);
    hideInitialLoader();
}

addOptionalClickListener('arrived-trip-btn', () => updateActiveRideStatus("arrived"));
addOptionalClickListener('start-trip-btn', () => updateActiveRideStatus("started"));
addOptionalClickListener('complete-trip-btn', completeRideJob);
addOptionalClickListener('cancel-driver-trip-btn', () => cancelRideByDriver());
addOptionalClickListener('driver-sos-btn', () => sendDriverSos());
addOptionalClickListener('driver-history-btn', () => {
    window.location.href = '/history.html';
});
addOptionalClickListener('driver-earnings-btn', () => {
    window.location.href = '/history.html';
});
addOptionalClickListener('logout-btn-review', async () => {
    window.LiphtUpLoading?.showPageLoader?.("Logging out...");
    try {
        const user = auth.currentUser;
        if (user) {
            const token = await user.getIdToken().catch(() => null);
            if (token) {
                await fetch('/api/auth/logout', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${token}` }
                }).catch(() => {});
            }
        }
        clearCachedProfile();
        await unregisterDevicePushToken().catch(() => {});
        await setDriverAvailability("offline").catch(() => {});
        await signOut(auth);
        window.location.href = "/login.html";
    } catch (error) {
        console.error("Logout failed:", error);
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
        await showAlert("Could not logout. Please try again.");
    }
});
addOptionalClickListener('driver-dominant-duty-btn', () => {
    const sw = document.getElementById('driver-duty-switch');
    if (sw && sw.dataset.busy !== "true") {
        sw.click();
    }
});

addOptionalClickListener('driver-duty-switch', async (event) => {
    const switchInput = event.target;
    if (isDutySwitchTransitioning || switchInput.dataset.busy === "true") {
        event.preventDefault();
        return;
    }

    const checked = switchInput.checked;

    if (checked && shouldShowDriverLocationDisclosure()) {
        showDriverLocationDisclosureModal().catch(() => {});
    }
    const targetStatus = checked ? (currentlyAssignedRideId ? "busy" : "searching") : "offline";
    const prevStatus = currentUser?.driverAvailability || "offline";
    const prevDesired = currentUser?.desiredAvailability || "offline";
    const prevDutyOnline = isDriverDutyOnline();

    // Guard transition against re-entry or background onSnapshot overwriting
    isDutySwitchTransitioning = true;
    switchInput.dataset.busy = "true";

    // Optimistically update in-memory duty and UI state immediately
    driverDutyOnline = checked;
    if (currentUser) {
        currentUser.driverAvailability = targetStatus;
        currentUser.desiredAvailability = checked ? "online" : "offline";
        cacheProfile(currentUser);
    }
    updateDutySwitchUi();

    const dutyStateLabel = document.getElementById('driver-duty-state');
    if (dutyStateLabel) {
        dutyStateLabel.innerHTML = `<span class="duty-toggle-spinner me-1"></span><span>${t('common.updating', 'Updating...')}</span>`;
    }

    // Fast location: read cache immediately (0ms delay) so backend call triggers without waiting
    let quickCoords = readCachedDriverLocation();
    const locationData = quickCoords ? { lat: quickCoords.lat, lng: quickCoords.lng } : null;

    try {
        // Backend availability update
        await updateDriverAvailabilityThroughBackend(targetStatus, locationData);

        // Success! Synchronously commit in-memory and UI state together
        driverDutyOnline = checked;
        if (currentUser) {
            currentUser.driverAvailability = targetStatus;
            currentUser.desiredAvailability = checked ? "online" : "offline";
            cacheProfile(currentUser);
        }

        if (checked) {
            try {
                startDriverPresenceTracking();
            } catch (err) {
                console.warn("Driver presence tracking startup error:", err);
            }
            setTimeout(() => {
                registerDriverPushToken(db, currentUser?.uid).catch((error) => {
                    console.warn("Driver push token registration failed:", error);
                });
            }, 0);

            // Refine location in background without blocking UI toggle
            getQuickPosition(1500).then((refinedCoords) => {
                if (refinedCoords) {
                    rememberDriverLocation(refinedCoords);
                    updateDriverPresenceLocation(refinedCoords.lat, refinedCoords.lng, targetStatus);
                }
            }).catch(() => {});

            try {
                initDriverJobsStream();
            } catch (err) {
                console.warn("Driver jobs stream startup error:", err);
            }
        } else {
            stopRideRequestRing();
            stopPresenceTracking();
        }

        updateDutySwitchUi();
    } catch (error) {
        console.error("Failed to update driver duty status on server:", error);
        // Rollback switch and state
        driverDutyOnline = prevDutyOnline;
        if (currentUser) {
            currentUser.driverAvailability = prevStatus;
            currentUser.desiredAvailability = prevDesired;
            cacheProfile(currentUser);
        }
        updateDutySwitchUi();
        const isTimeout = error?.name === 'TimeoutError' || (error?.message && error.message.toLowerCase().includes('timed out'));
        const displayMsg = isTimeout
            ? t('driver.update_status_timeout', "Request timed out while updating status. Please try again.")
            : (error?.message && error.message !== "Failed to fetch" && !error.backendUnavailable)
                ? error.message
                : t('driver.update_status_network_failed', "Could not update online status. Check your connection.");
        await showAlert(displayMsg);
    } finally {
        isDutySwitchTransitioning = false;
        switchInput.dataset.busy = "false";
        updateDutySwitchUi();
    }
});

addOptionalClickListener('close-driver-payment-btn', async () => {
    const closeBtn = document.getElementById('close-driver-payment-btn');
    if (closeBtn) closeBtn.disabled = true;
    window.LiphtUpLoading?.showPageLoader?.(t('common.saving', "Saving..."));

    const saved = await markRidePaidAndCreateHistory(pendingDriverPaymentRideId);
    window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    if (!saved) {
        if (closeBtn) closeBtn.disabled = false;
        return;
    }

    document.getElementById('driver-payment-view')?.classList.add('d-none');
    window.location.reload();
});

addOptionalClickListener('close-driver-payment-icon-btn', () => {
    document.getElementById('close-driver-payment-btn')?.click();
});

addOptionalClickListener('logout-btn', async () => {
    try {
        const user = auth.currentUser;
        if (user) {
            const token = await user.getIdToken().catch(() => null);
            if (token) {
                await fetch('/api/auth/logout', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${token}` }
                }).catch(() => {});
            }
        }
        clearCachedProfile();
        await unregisterDevicePushToken().catch(() => {});
        await setDriverAvailability("offline").catch(() => {});
        await signOut(auth);
        window.location.href = "/login.html";
    } catch (error) {
        console.error("Logout failed:", error);
        await showAlert("Could not logout. Please try again.");
    }
});

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data?.type !== "OPEN_DRIVER_RIDE") return;
        document.getElementById('available-rides-list')?.scrollIntoView({ behavior: "smooth", block: "start" });
        startRideRequestRing();
    });
}

let lastAccountHoldCheckAt = 0;
async function checkDriverAccountHoldStatus(user, force = false) {
    try {
        if (!user) return;
        const now = Date.now();
        if (!force && now - lastAccountHoldCheckAt < 5 * 60 * 1000) return;
        lastAccountHoldCheckAt = now;
        const response = await authFetch('/api/account/driver-payments/status', {
            signal: AbortSignal.timeout(10000)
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

let userDocUnsubscribe = null;

async function bootstrapDriver() {
    const user = await waitForAuth();
    if (!user) {
        window.location.replace("/login.html");
        return;
    }

    try {
        if (userDocUnsubscribe) {
            userDocUnsubscribe();
            userDocUnsubscribe = null;
        }

        userDocUnsubscribe = onSnapshot(doc(db, "users", user.uid), (docSnap) => {
            if (!docSnap.exists()) {
                clearCachedProfile();
                window.location.replace("/login.html");
                return;
            }
            const profileData = docSnap.data();
            profileData.uid = user.uid;
            routeDriverProfile(profileData);
            checkDriverAccountHoldStatus(user);
            paymentReminderManager.init(user);
            hideInitialLoader();
        }, (error) => {
            console.warn("Driver profile realtime listener error:", error);
            hideInitialLoader();
        });
    } catch (error) {
        console.warn("Driver auth session lookup failed:", error);
        hideInitialLoader();
    }
}

bootstrapDriver();

window.addEventListener('languageChanged', () => {
    if (currentUser) {
        showDriverHome(currentUser);
        updateDutySwitchUi();
        driverStatusManager.evaluateStatus(currentUser, {
            onAcknowledged: (updatedProfile) => {
                currentUser = updatedProfile;
                cacheProfile(updatedProfile);
                startDriverConsole(updatedProfile);
            },
            onReapplied: (updatedProfile) => {
                currentUser = updatedProfile;
                cacheProfile(updatedProfile);
            }
        });
    }
    const jobsContainer = document.getElementById('driver-jobs-list');
    if (jobsContainer && (jobsContainer.classList.contains('offline-empty-card') || jobsContainer.classList.contains('online-empty-card') || !jobsContainer.children.length)) {
        if (!driverDutyOnline) {
            renderOfflineEmptyState(jobsContainer);
        } else {
            renderOnlineEmptyState(jobsContainer);
        }
    }
    if (activeDriverRideData) {
        renderActiveTripStatus(activeDriverRideData.status, activeDriverRideData);
    }
});
