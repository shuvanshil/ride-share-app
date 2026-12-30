import { auth, db } from '../platform/firebase-init.js';
import { 
    collection, 
    doc, 
    getDoc,
    getDocs,
    query, 
    where,
    onSnapshot,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { calculateServiceFare, getServiceFarePolicy } from '../shared/fare-policy.js';
import { showAlert, showConfirm } from '../shared/dialog.js';
import { share, copyToClipboard } from '../platform/share.js';
import { getCurrentPosition, openGoogleMapsNavigation } from '../platform/geolocation.js';
import { schedulePrompt as triggerRideFeedback } from './passenger-feedback.js';
import { showFareSummaryModal } from './passenger-fare-summary.js';
import { t } from '../shared/i18n.js';
import { registerForPush, sendTokenToBackend } from '../platform/notifications.js';
import { authFetch, getAuthToken } from '../shared/auth.js';

const ACTIVE_RIDE_STATUSES = ["pending", "accepted", "arrived", "started", "en_route"];
const DISPATCH_BATCH_SIZE = 10;
const DISPATCH_TIMEOUT_MS = 15000;
const MAX_SEARCH_DURATION_MS = 100000; // 100 seconds search timeout limit
const DRIVER_LOCATION_VISIBLE_MS = 150 * 1000; // 2.5 minutes freshness window for live map presence
const APP_SHARE_URL = "https://liphtup.in/";
const APP_SHARE_TITLE = "LiphtUp";
const APP_SHARE_TEXT = "Ride Together, Save Together. Invite friends and unlock exciting LiphtUp discounts.";
const UNCLEAR_LOCATION_LABELS = new Set(["current location", "current", "my location", "pinned pickup", "pinned destination"]);

const AVAILABILITY_THRESHOLDS = {
    HIGH: 3,
    MODERATE: 1,
    VERY_LOW: 0
};
const DEFAULT_SEARCH_RADIUS_METERS = 5000;
const EXPANDED_SEARCH_RADIUS_METERS = 12000;
const SEARCH_WINDOW_SECONDS = 35;

// Global variables
let currentUser = null;
let activeRideListener = null;          // For Passenger monitoring
let activeDispatchExpansionTimer = null;
let activeSearchTimeoutTimer = null;
const passengerSearchStartTimes = {};

let currentPassengerRideId = null;
let currentPassengerRideData = null;

let cachedPassengerWalletBalance = null;
let isFetchingWalletBalance = false;

let cachedEligibleCoupons = null;
let cachedSuggestedCoupon = null;
let isFetchingEligibleCoupons = false;
let lastCouponCheckedRideId = null;

function fetchPassengerWalletBalance(callback) {
    if (isFetchingWalletBalance) return;
    isFetchingWalletBalance = true;
    authFetch('/api/wallet', { headers: { Accept: 'application/json' } })
        .then(res => res.json())
        .then(data => {
            if (data?.ok && data?.wallet) {
                cachedPassengerWalletBalance = Number(data.wallet.balance || 0);
                if (typeof callback === 'function') callback(cachedPassengerWalletBalance);
            }
        })
        .catch(e => {
            console.warn("Failed to check wallet balance:", e);
        })
        .finally(() => {
            isFetchingWalletBalance = false;
        });
}

function fetchEligibleCouponsForRide(rideId, callback) {
    if (isFetchingEligibleCoupons || !rideId) return;
    isFetchingEligibleCoupons = true;
    authFetch(`/api/coupons/eligible?rideId=${encodeURIComponent(rideId)}`, {
        headers: { Accept: 'application/json' }
    })
        .then(res => res.json())
        .then(data => {
            if (data?.ok) {
                cachedEligibleCoupons = data.eligibleCoupons || [];
                cachedSuggestedCoupon = data.suggestedCoupon || null;
                lastCouponCheckedRideId = rideId;
                if (typeof callback === 'function') callback(data);
            }
        })
        .catch(e => {
            console.warn("Failed to fetch coupons:", e);
        })
        .finally(() => {
            isFetchingEligibleCoupons = false;
        });
}

let currentSearchRadiusMeters = DEFAULT_SEARCH_RADIUS_METERS;
let searchStateInterval = null;
let searchDotsCycle = 0;
let searchStartedAt = 0;
let activePendingRequestId = null;
let activePendingRequestData = null;
let activePendingRequestListener = null;


function getSearchStatusMessages() {
    return [
        { maxSec: 7, headline: t('services.finding_driver_headline', "Finding the best driver for you..."), subline: t('services.finding_driver_subline', "This usually takes less than 35s") },
        { maxSec: 15, headline: t('services.checking_drivers_headline', "Checking nearby drivers..."), subline: t('services.checking_drivers_subline', "Reaching out to vehicles near your pickup") },
        { maxSec: 25, headline: t('services.waiting_driver_headline', "Waiting on driver confirmation..."), subline: t('services.waiting_driver_subline', "Almost there, securing your ride") },
        { maxSec: 999, headline: t('services.still_looking_headline', "Still looking for available drivers..."), subline: t('services.still_looking_subline', "It's a quiet hour, expanding our search") }
    ];
}

function formatFareAmount(value) {
    const amount = Number(value);
    return Number.isFinite(amount) ? `Rs ${Math.round(amount)}` : "Rs 0";
}

function fareAdjustmentMessage(ride, fallback = "") {
    const adjustment = ride?.fare_adjustment;
    if (adjustment?.message) return adjustment.message;
    if (ride?.status !== "cancelled" && ride?.status !== "cancelled_by_passenger" && ride?.status !== "cancelled_by_driver") {
        if (Number.isFinite(Number(ride?.fare))) return `Final fare: ${formatFareAmount(ride.fare)}.`;
    }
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

function cleanAddressPart(value) {
    return String(value || "").trim();
}

function compactAddressParts(parts = []) {
    const seen = new Set();
    return parts
        .map(cleanAddressPart)
        .filter(Boolean)
        .filter((part) => {
            const key = part.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function isUnclearLocationLabel(value) {
    const label = cleanAddressPart(value).toLowerCase();
    return !label || UNCLEAR_LOCATION_LABELS.has(label);
}

async function reverseGeocodeRidePoint(lat, lng) {
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;

    try {
        const params = new URLSearchParams({ lat: String(lat), lng: String(lng) });
        const response = await fetch(`/api/google-reverse-geocode?${params.toString()}`, {
            headers: { Accept: "application/json" }
        });
        if (response.ok) {
            const data = await response.json().catch(() => ({}));
            if (data?.result) return data.result;
        }
    } catch (error) {
        console.warn("Ride address reverse geocode failed:", error);
    }

    if (window.google?.maps?.Geocoder) {
        try {
            const geocoder = new window.google.maps.Geocoder();
            const result = await new Promise((resolve) => {
                geocoder.geocode({ location: { lat: Number(lat), lng: Number(lng) } }, (results, status) => {
                    if (status === "OK" && results && results[0]) {
                        resolve(results[0]);
                    } else {
                        resolve(null);
                    }
                });
            });
            if (result) {
                const formatted = result.formatted_address || "";
                return {
                    name: formatted.split(",")[0] || "Pinned location",
                    displayAddress: formatted,
                    fullAddress: formatted,
                    placeId: result.place_id || "",
                    lat: Number(lat),
                    lng: Number(lng),
                    source: "google-client-fallback",
                    provider: "google"
                };
            }
        } catch (clientErr) {
            console.warn("Client-side Geocoder fallback for ride point failed:", clientErr);
        }
    }

    return null;
}

function buildRideAddressFields(prefix, geocode, originalLabel = "") {
    const displayAddress = compactAddressParts([
        geocode?.displayAddress,
        geocode?.fullAddress
    ])[0] || "";
    const fallbackAddress = !isUnclearLocationLabel(originalLabel) ? cleanAddressPart(originalLabel) : "";

    return {
        [`${prefix}_display_address`]: displayAddress || fallbackAddress,
        [`${prefix}_formatted_address`]: cleanAddressPart(geocode?.fullAddress),
        [`${prefix}_landmark`]: cleanAddressPart(geocode?.landmark || geocode?.name),
        [`${prefix}_road`]: cleanAddressPart(geocode?.road),
        [`${prefix}_locality`]: cleanAddressPart(geocode?.locality),
        [`${prefix}_city`]: cleanAddressPart(geocode?.city),
        [`${prefix}_district`]: cleanAddressPart(geocode?.district),
        [`${prefix}_pin_code`]: cleanAddressPart(geocode?.pinCode),
        [`${prefix}_reverse_geocoded_at`]: geocode ? new Date().toISOString() : ""
    };
}

function setPassengerDestinationLocked(locked, destinationName = "", pickupName = "") {
    const dropInput = document.getElementById('drop-input');
    if (!dropInput) return;

    const pickupInput = document.getElementById('pickup-input');
    if (pickupInput) {
        if (locked && pickupName) pickupInput.value = pickupName;
        pickupInput.readOnly = locked;
        pickupInput.setAttribute('aria-readonly', String(locked));
        pickupInput.classList.toggle('destination-locked', locked);
    }

    const refreshLocationBtn = document.getElementById('refresh-location-btn');
    if (refreshLocationBtn) {
        refreshLocationBtn.disabled = locked;
        refreshLocationBtn.classList.toggle('d-none', locked);
    }
    const inlineCurrentLocBtn = document.getElementById('pickup-current-loc-inline-btn');
    if (inlineCurrentLocBtn) {
        inlineCurrentLocBtn.disabled = locked;
        inlineCurrentLocBtn.classList.toggle('d-none', locked);
    }

    if (locked && destinationName) {
        dropInput.value = destinationName;
    }

    dropInput.readOnly = locked;
    dropInput.setAttribute('aria-readonly', String(locked));
    dropInput.classList.toggle('destination-locked', locked);
    dropInput.title = locked
        ? "Destination is fixed for this ride. Cancel the ride to choose another destination."
        : "";

    const clearDropBtn = document.getElementById('clear-drop-btn');
    if (clearDropBtn) {
        clearDropBtn.disabled = locked;
        clearDropBtn.classList.toggle('d-none', locked);
    }

    window.dispatchEvent(new CustomEvent('passenger-destination-lock-changed', {
        detail: { locked }
    }));
}

function setPassengerServiceLocked(locked, ride = {}) {
    const isShare = ride.rideType === "share" || ride.service_name === "Shared Ride" || ride.serviceType === "share" || ride.vehicle_type === "share" || ride.vehicleType === "share";
    const vehicleType = isShare ? "share" : (ride.vehicle_type || ride.vehicleType || ride.id || "");
    window.dispatchEvent(new CustomEvent('passenger-service-lock-changed', {
        detail: {
            locked,
            vehicleType,
            rideType: isShare ? "share" : (ride.rideType || "normal"),
            serviceName: ride.service_name || ride.name || (isShare ? "Shared Ride" : ""),
            fare: Number(ride.fare ?? ride.fare_original ?? ride.fareLocked),
            distanceKm: Number(ride.distance_km)
        }
    }));
}

function hasPassengerLifecycleSurface() {
    return Boolean(
        document.getElementById('request-ride-btn') &&
        document.getElementById('drop-input')
    );
}

function addOptionalClickListener(elementId, handler) {
    const element = document.getElementById(elementId);
    if (element) {
        element.addEventListener('click', handler);
    }
}


function setInviteFriendsStatus(message = "") {
    const statusEl = document.getElementById('invite-friends-status');
    if (statusEl) statusEl.innerText = message;
}

async function inviteFriends() {
    const shareData = {
        title: APP_SHARE_TITLE,
        text: APP_SHARE_TEXT,
        url: APP_SHARE_URL
    };

    setInviteFriendsStatus("Opening share...");

    try {
        const result = await share(shareData);
        if (result && result.ok) {
            setInviteFriendsStatus("");
            return;
        }
        if (result && result.reason === 'aborted') {
            setInviteFriendsStatus("");
            return;
        }
    } catch (err) {
        console.warn("Native share failed, using fallback:", err);
    }

    // Direct fallback for Android WebView / Web app share
    const shareText = `${APP_SHARE_TEXT} ${APP_SHARE_URL}`;
    const whatsappUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`;
    
    try {
        const opened = window.open(whatsappUrl, '_blank');
        if (opened) {
            setInviteFriendsStatus("");
            return;
        }
    } catch (e) {
        console.warn("WhatsApp intent failed:", e);
    }

    const copied = await copyToClipboard(shareText);
    if (copied) {
        showAlert("Invite link copied to clipboard! Share it with your friends to get discounts.");
        setInviteFriendsStatus("Link copied!");
        setTimeout(() => setInviteFriendsStatus(""), 3000);
    } else {
        setInviteFriendsStatus("Could not open share option.");
    }
}
window.LiphtUpShareInvite = inviteFriends;

// ==========================================
// PASSENGER SAFETY: SOS + LIVE TRIP SHARING (Feature 3)
// ==========================================
let tripShareEnabled = false;

function setShareTripButtonState(enabled) {
    tripShareEnabled = enabled;
    const btn = document.getElementById('passenger-share-trip-btn');
    if (!btn) return;
    const label = document.getElementById('passenger-share-trip-label');
    if (label) label.innerText = enabled ? "Sharing On · Tap to Stop" : "Share Trip";
    btn.classList.toggle('gy-btn-outline', !enabled);
    btn.classList.toggle('gy-btn-dark', enabled);
}

function getQuickPosition(timeoutMs = 4000) {
    return getCurrentPosition({ enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 15000 })
        .then(position => ({ lat: position.coords.latitude, lng: position.coords.longitude }))
        .catch(() => null);
}

let isPassengerSosInProgress = false;

async function sendPassengerSos() {
    if (isPassengerSosInProgress) return;
    if (!currentPassengerRideId) {
        await showAlert(t('services.sos_only_active_ride', "SOS is available once a driver is on the way."));
        return;
    }
    isPassengerSosInProgress = true;
    try {
        const confirmed = await showConfirm(
            t('services.sos_confirm_message', "This alerts LiphtUp's safety team immediately with your ride details and location. For any life-threatening emergency, call local emergency services first."),
            { okText: t('services.send_sos', "Send SOS"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmed) return;

        const position = await getQuickPosition();
        const response = await authFetch(`/api/rides/${encodeURIComponent(currentPassengerRideId)}/sos`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(position ? { lat: position.lat, lng: position.lng } : {})
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.error || t('services.sos_failed', "Could not send the SOS alert."));
        await showAlert(t('services.sos_sent_alert', "SOS sent. LiphtUp's safety team has been alerted with your trip and location."));
    } catch (error) {
        console.error("SOS failed:", error);
        await showAlert(error.message || t('services.sos_failed', "Could not send the SOS alert."));
    } finally {
        isPassengerSosInProgress = false;
    }
}

async function togglePassengerShareTrip() {
    if (!currentPassengerRideId) {
        await showAlert("Trip sharing is available once your ride is active.");
        return;
    }
    const enable = !tripShareEnabled;
    try {
        const response = await authFetch(`/api/rides/${encodeURIComponent(currentPassengerRideId)}/share`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enable })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not update trip sharing.");
        setShareTripButtonState(enable);

        if (enable) {
            const trackUrl = `https://liphtup.in/track?ride=${encodeURIComponent(currentPassengerRideId)}`;
            const shareData = {
                title: "Track my LiphtUp trip",
                text: "I'm on a LiphtUp trip — follow my live location here:",
                url: trackUrl
            };

            try {
                const result = await share(shareData);
                if (result && result.ok) return;
                if (result && result.reason === 'aborted') return;
            } catch (err) {
                console.warn("Native trip share failed, using fallback:", err);
            }

            // Social share fallback matching home page "Invite Friends" flow
            const shareText = `${shareData.text} ${trackUrl}`;
            const whatsappUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`;
            try {
                const opened = window.open(whatsappUrl, '_blank');
                if (opened) return;
            } catch (e) {
                console.warn("WhatsApp trip share intent failed:", e);
            }

            const copied = await copyToClipboard(shareText);
            if (!copied) {
                await showAlert(trackUrl);
            }
        } else {
            await showAlert("Live trip sharing turned off.");
        }
    } catch (error) {
        console.error("Trip sharing toggle failed:", error);
        await showAlert(error.message || "Could not update trip sharing.");
    }
}

function generateVerificationPin() {
    return String(Math.floor(1000 + Math.random() * 9000));
}

function insertPassengerLifecycleCard(element, preferredAnchor = null) {
    const bottomSheetContainer = document.querySelector('#bottom-sheet .container');
    if (!bottomSheetContainer) return false;

    // Home keeps the request button directly inside the container. Services wraps
    // it inside .services-ride-actions, so only insert before direct children.
    const anchor = preferredAnchor && preferredAnchor.parentElement === bottomSheetContainer
        ? preferredAnchor
        : bottomSheetContainer.querySelector(':scope > .services-ride-actions')
            || bottomSheetContainer.querySelector(':scope > #request-ride-btn');

    if (anchor) {
        bottomSheetContainer.insertBefore(element, anchor);
    } else {
        bottomSheetContainer.appendChild(element);
    }

    return true;
}

function renderPassengerVerificationPin(pin) {
    if (!pin) return;

    const bottomSheetContainer = document.querySelector('#bottom-sheet .container');
    if (!bottomSheetContainer) return;

    let pinBox = document.getElementById('passenger-verification-pin-box');
    if (!pinBox) {
        pinBox = document.createElement('div');
        pinBox.id = 'passenger-verification-pin-box';
        pinBox.className = 'bg-warning-subtle border border-warning rounded p-2 mb-3 text-center';
        insertPassengerLifecycleCard(pinBox, document.getElementById('request-ride-btn'));
    }

    pinBox.innerHTML = `
        <div class="small text-secondary fw-semibold">Passenger Verification PIN</div>
        <div class="fs-3 fw-bold text-dark letter-spacing-2">${pin}</div>
        <div class="small text-muted">Share this PIN only with your assigned driver.</div>
    `;
    pinBox.classList.remove('d-none');
}

function hidePassengerVerificationPin() {
    const pinBox = document.getElementById('passenger-verification-pin-box');
    if (pinBox) pinBox.classList.add('d-none');
}

function renderPassengerDriverCard(ride) {
    if (!ride.driver_name && !ride.driver_phone && !ride.vehicle_model && !ride.vehicle_number) return;

    const bottomSheetContainer = document.querySelector('#bottom-sheet .container');
    if (!bottomSheetContainer) return;

    let driverCard = document.getElementById('passenger-driver-card');
    if (!driverCard) {
        driverCard = document.createElement('div');
        driverCard.id = 'passenger-driver-card';
        driverCard.className = 'bg-white border rounded p-3 mb-3 shadow-sm';
        insertPassengerLifecycleCard(driverCard, document.getElementById('passenger-verification-pin-box') || document.getElementById('request-ride-btn'));
    }

    const driverName = escapeHtml(ride.driver_name || "Assigned Driver");
    const vehicleModel = escapeHtml(ride.vehicle_model || "Vehicle");
    const vehicleNumber = escapeHtml(ride.vehicle_number || "Number pending");
    const driverPhone = String(ride.driver_phone || "").replace(/[^0-9+]/g, "");
    const serviceLabel = escapeHtml(ride.service_name || (ride.vehicle_type === "auto" ? "Auto" : "Bike / Scooty"));

    driverCard.innerHTML = `
        <div class="d-flex justify-content-between align-items-start gap-3">
            <div>
                <div class="fw-bold text-dark">${driverName}</div>
                <div class="small text-muted">${serviceLabel} · ${vehicleModel} · ${vehicleNumber}</div>
                <span class="driver-verified-badge">✓ Verified Driver</span>
            </div>
            ${driverPhone ? `
                <a href="tel:${driverPhone}" class="btn btn-outline-primary btn-sm fw-semibold d-inline-flex align-items-center gap-1">
                    <span class="webicon webicon-call" style="width:14px;height:14px;"></span> Call Driver
                </a>
            ` : ""}
        </div>
    `;
    driverCard.classList.remove('d-none');
}

function hidePassengerDriverCard() {
    const driverCard = document.getElementById('passenger-driver-card');
    if (driverCard) driverCard.classList.add('d-none');
}

// ==========================================
// TRIP-IN-PROGRESS UI (post PIN verification)
// ==========================================
// Once the pickup PIN has been verified (status "started"/"en_route"), the
// normal "choose your ride" booking surface is replaced by a full-height map
// with a collapsible drawer showing the driver, fare, and PIN. See
// css/style.css ".services-page.trip-live" / ".trip-progress-panel".
let tripProgressPanelBound = false;

function bindTripProgressPanel() {
    if (tripProgressPanelBound) return;
    tripProgressPanelBound = true;

    const handle = document.getElementById('trip-progress-handle');
    const panel = document.getElementById('trip-progress-panel');
    if (handle && panel) {
        handle.addEventListener('click', () => {
            panel.dataset.userToggled = 'true';
            const expanded = panel.classList.toggle('is-expanded');
            handle.setAttribute('aria-expanded', String(expanded));
            const subtext = document.getElementById('trip-progress-status-subtext');
            if (subtext) {
                subtext.innerText = expanded ? t('services.hide_details', "Hide details") : t('services.view_details', "View details");
            }
        });
    }

    const moreToggle = document.getElementById('trip-more-options-toggle');
    const moreBody = document.getElementById('trip-more-options-body');
    const moreLabel = document.getElementById('trip-more-options-label');
    if (moreToggle && moreBody) {
        moreToggle.addEventListener('click', () => {
            const isHidden = moreBody.classList.toggle('d-none');
            moreToggle.setAttribute('aria-expanded', String(!isHidden));
            if (moreLabel) {
                moreLabel.innerText = !isHidden ? t('services.hide_options', "Hide options") : t('services.more_options', "More options");
            }
        });
    }

    const walletBox = document.getElementById('trip-progress-wallet-box');
    if (walletBox) {
        walletBox.addEventListener('click', () => {
            openPassengerRideWalletModal();
        });
    }
}

function sanitizeAvatarSrc(photoUrl) {
    if (!photoUrl || typeof photoUrl !== 'string') {
        return "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%239CA3AF'%3E%3Cpath d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/%3E%3C/svg%3E";
    }
    const clean = photoUrl.trim();
    if (clean.startsWith('http://') || clean.startsWith('https://')) return clean;
    if (clean.startsWith('data:image/')) {
        const commaIdx = clean.indexOf(',');
        if (commaIdx > 0 && (clean.length - commaIdx) > 500) {
            return clean;
        }
    }
    return "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%239CA3AF'%3E%3Cpath d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/%3E%3C/svg%3E";
}

function showTripProgressPanel(ride) {
    const isShareRide = ride.rideType === 'share' && Boolean(ride.parentTripId || ride.sharedInfo?.parentTripId);
    const dashboardView = document.getElementById('dashboard-view');
    const panel = document.getElementById('trip-progress-panel');
    const mapCard = document.getElementById('services-map-card');
    const chipsRow = document.getElementById('quick-location-chips-row');
    const savedPlacesBtn = document.getElementById('chip-saved-places-btn');
    if (!dashboardView || !panel) return;

    bindTripProgressPanel();
    dashboardView.classList.add('trip-live');
    if (mapCard) {
        mapCard.classList.add('is-expanded');
        mapCard.classList.add('is-active-trip');
    }
    if (chipsRow) chipsRow.classList.add('d-none');
    if (savedPlacesBtn) savedPlacesBtn.classList.add('d-none');

    panel.classList.remove('d-none');

    window.dispatchEvent(new CustomEvent('driver-assigned', { detail: { ride } }));
    window.dispatchEvent(new CustomEvent('ride-status-updated', { detail: { ride, status: ride.status } }));

    if (!panel.dataset.userToggled) {
        panel.classList.add('is-expanded');
        const handle = document.getElementById('trip-progress-handle');
        if (handle) handle.setAttribute('aria-expanded', 'true');
    }

    const statusText = document.getElementById('trip-progress-status-text');
    const statusSubtext = document.getElementById('trip-progress-status-subtext');

    let mainStatus = "Trip in progress";
    let subStatus = "Tap for ride details";

    if (ride.status === "accepted") {
        mainStatus = "Driver is on the way";
    } else if (ride.status === "arrived") {
        mainStatus = "Driver has arrived";
        subStatus = "Meet driver at pickup";
    } else if (ride.status === "started" || ride.status === "en_route") {
        mainStatus = "Trip in progress";
    }

    if (ride.driverLocation?.lat && ride.driverLocation?.lng) {
        const targetLat = (ride.status === "accepted" || ride.status === "arrived") ? ride.pickup_lat : ride.drop_lat;
        const targetLng = (ride.status === "accepted" || ride.status === "arrived") ? ride.pickup_lng : ride.drop_lng;

        if (targetLat && targetLng) {
            const distKm = calculateDispatchDistanceKm(
                Number(ride.driverLocation.lat),
                Number(ride.driverLocation.lng),
                Number(targetLat),
                Number(targetLng)
            );

            if (ride.status === "accepted") {
                const stopsCount = Number(ride.sharedInfo?.stopsBeforeYou || 0);
                if (isShareRide && stopsCount > 0) {
                    const stopsText = stopsCount === 1 
                        ? t('services.stops_before_you', { count: 1 }, "1 stop before you")
                        : t('services.stops_before_you_plural', { count: stopsCount }, `${stopsCount} stops before you`);
                    subStatus = `${stopsText} • ${distKm.toFixed(1)} km away`;
                } else {
                    subStatus = `${distKm.toFixed(1)} km away`;
                }
            } else if (ride.status === "started" || ride.status === "en_route") {
                subStatus = `${distKm.toFixed(1)} km to destination`;
                if (distKm < 0.5) mainStatus = "Almost there";
            }

        }
    }

    if (statusText) statusText.innerText = mainStatus;
    if (statusSubtext) {
        statusSubtext.innerText = panel.classList.contains('is-expanded') ? "Tap to hide details" : subStatus;
    }

    const driverName = escapeHtml(ride.driver_name || "Assigned Driver");
    const vehicleModel = escapeHtml(ride.vehicle_model || "Vehicle");
    const vehicleNumber = escapeHtml(ride.vehicle_number || "Number pending");
    const driverPhone = String(ride.driver_phone || "").replace(/[^0-9+]/g, "");
    const vehicleType = ride.vehicle_type === "bike" ? "bike" : "auto";
    const serviceLabel = escapeHtml(ride.service_name || (vehicleType === "auto" ? "Auto" : "Bike / Scooty"));
    const driverPhoto = ride.driver_profile_photo || "";

    const driverBox = document.getElementById('trip-progress-driver');
    if (driverBox) {
        const avatarSrc = sanitizeAvatarSrc(driverPhoto);

        driverBox.innerHTML = `
            <div class="trip-driver-left">
                <div class="trip-driver-avatar-wrap">
                    <img src="${avatarSrc}" alt="${driverName}" onerror="this.src='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22%239CA3AF%22%3E%3Cpath d=%22M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z%22/%3E%3C/svg%3E'">
                    <div class="trip-driver-avatar-check">✓</div>
                </div>
                <div class="trip-driver-info">
                    <span class="trip-driver-verified-tag">✓ ${t('services.verified_driver', 'Verified Driver')}</span>
                    <h4 class="trip-driver-name">${driverName}</h4>
                    <div class="trip-driver-vehicle-meta">${serviceLabel} • ${vehicleModel}<br>${vehicleNumber}</div>
                </div>
            </div>
            <div class="trip-driver-right">
                <img src="assets/vehicle-markers/${vehicleType}-marker.png" class="trip-vehicle-graphic" alt="${vehicleType}">
                ${driverPhone ? `
                    <a href="tel:${driverPhone}" class="trip-call-driver-btn" id="trip-driver-call-btn">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                        <span>${t('services.call', 'Call')}</span>
                    </a>
                ` : ""}
            </div>
        `;
    }

    const pinBox = document.getElementById('trip-progress-pin-box');
    const pinEl = document.getElementById('trip-progress-pin');

    // Open in Google Maps button (same logic as driver side active trip console)
    const gmapsWrapper = document.getElementById('passenger-gmaps-nav-wrapper');
    const gmapsBtn = document.getElementById('passenger-open-gmaps-btn');
    const dropLat = Number(ride.drop_lat ?? ride.dropLat ?? ride.destination?.lat);
    const dropLng = Number(ride.drop_lng ?? ride.dropLng ?? ride.destination?.lng);
    const pickupLat = Number(ride.pickup_lat ?? ride.pickupLat ?? ride.pickup?.lat);
    const pickupLng = Number(ride.pickup_lng ?? ride.pickupLng ?? ride.pickup?.lng);
    const hasDrop = Number.isFinite(dropLat) && Number.isFinite(dropLng);
    const hasPickup = Number.isFinite(pickupLat) && Number.isFinite(pickupLng);
    const navLat = hasDrop ? dropLat : (hasPickup ? pickupLat : NaN);
    const navLng = hasDrop ? dropLng : (hasPickup ? pickupLng : NaN);
    const navLabel = hasDrop
        ? (ride.drop_name || ride.drop_display_address || "Destination")
        : (ride.pickup_name || ride.pickup_display_address || "Pickup");
    if (gmapsWrapper && gmapsBtn) {
        if (Number.isFinite(navLat) && Number.isFinite(navLng)) {
            gmapsWrapper.classList.remove('d-none');
            gmapsBtn.onclick = () => openGoogleMapsNavigation(navLat, navLng, navLabel);
        } else {
            gmapsWrapper.classList.add('d-none');
            gmapsBtn.onclick = null;
        }
    }
    if (pinEl && ride.verification_pin && (ride.status === "accepted" || ride.status === "arrived")) {
        pinEl.innerText = ride.verification_pin;
        pinBox?.classList.remove('d-none');
    } else {
        pinBox?.classList.add('d-none');
    }

    const shareBox = document.getElementById('trip-progress-share-box');
    if (shareBox && isShareRide) {
        shareBox.classList.remove('d-none');
        const ridersEl = document.getElementById('trip-share-riders-count');
        const delayBadge = document.getElementById('trip-share-delay-badge');
        const joiningBanner = document.getElementById('trip-share-joining-banner');
        const etaText = document.getElementById('trip-share-eta-text');

        const shared = ride.sharedInfo || {};
        const ridersCount = shared.ridersOnboard !== undefined ? shared.ridersOnboard : (shared.seatsOccupied || 1);
        if (ridersEl) {
            ridersEl.innerText = Number(ridersCount) === 1
                ? t('services.riders_onboard', { count: 1 }, "1 rider on board")
                : t('services.riders_onboard_plural', { count: ridersCount }, `${ridersCount} riders on board`);
        }

        const delayMin = Number(shared.delayMin || 0);
        if (delayBadge) {
            if (delayMin > 0) {
                delayBadge.innerText = t('services.min_detour', { min: delayMin }, `+${delayMin} min detour`);
                delayBadge.classList.remove('d-none');
            } else {
                delayBadge.classList.add('d-none');
            }
        }

        if (joiningBanner) {
            if (shared.newRiderJoining) {
                joiningBanner.classList.remove('d-none');
            } else {
                joiningBanner.classList.add('d-none');
            }
        }

        if (etaText) {
            if (shared.etaIso) {
                const d = new Date(shared.etaIso);
                etaText.innerText = isNaN(d.getTime()) ? shared.etaIso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            } else if (ride.dropEtaIso) {
                const d = new Date(ride.dropEtaIso);
                etaText.innerText = isNaN(d.getTime()) ? ride.dropEtaIso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            } else {
                etaText.innerText = '--';
            }
        }
    } else if (shareBox) {
        shareBox.classList.add('d-none');
    }

    // Populate locations
    const pickupEl = document.getElementById('trip-progress-pickup-name');
    const dropEl = document.getElementById('trip-progress-drop-name');
    if (pickupEl) pickupEl.innerText = ride.pickup_display_address || ride.pickup_name || t('services.pickup_location', "Pickup location");
    if (dropEl) dropEl.innerText = ride.drop_display_address || ride.drop_name || t('services.destination', "Destination");

    const availWrapper = document.getElementById('availability-card-wrapper');
    if (availWrapper) availWrapper.classList.add('d-none');

    const farePaise = Number(ride.farePaise) || Math.round(Number(ride.fare || 0) * 100);
    const walletPaidPaise = Number(ride.walletPaidAmountPaise) || Math.round(Number(ride.wallet_paid_amount || 0) * 100);
    const cashPaidPaise = Number(ride.cashPaidAmountPaise || 0);
    const couponApplied = ride.couponApplied;
    const couponDiscountPaise = couponApplied ? (Number(couponApplied.discountPaise) || Math.round(Number(couponApplied.discountAmount || 0) * 100)) : 0;
    const couponDiscountAmount = couponDiscountPaise / 100.0;

    const remainingPaise = (ride.remainingFarePaise !== undefined) ? Number(ride.remainingFarePaise) : Math.max(0, farePaise - (walletPaidPaise + cashPaidPaise + couponDiscountPaise));
    const remainingFare = remainingPaise / 100.0;
    const walletPaidAmount = walletPaidPaise / 100.0;
    const totalFare = farePaise / 100.0;

    // 4. Fare summary card binding
    const fareOrigEl = document.getElementById('trip-fare-original');
    const fareCurrentEl = document.getElementById('trip-fare-current');
    const fareOrigDelEl = document.getElementById('trip-fare-original-del');
    const fareCouponRow = document.getElementById('trip-fare-coupon-discount-row');
    const fareCouponLabel = document.getElementById('trip-fare-coupon-label');
    const fareCouponDiscount = document.getElementById('trip-fare-coupon-discount');
    const fareWalletRow = document.getElementById('trip-fare-wallet-discount-row');
    const fareWalletDiscount = document.getElementById('trip-fare-wallet-discount');

    if (fareOrigEl) fareOrigEl.innerText = `₹${totalFare.toLocaleString('en-IN')}`;

    if (couponDiscountAmount > 0) {
        if (fareCouponRow) fareCouponRow.classList.remove('d-none');
        if (fareCouponLabel) fareCouponLabel.innerText = `${t('coupons.coupon_discount', 'Coupon discount')} (${couponApplied.code || 'COUPON'})`;
        if (fareCouponDiscount) fareCouponDiscount.innerText = `- ₹${couponDiscountAmount.toLocaleString('en-IN')}`;
        if (fareWalletRow) fareWalletRow.classList.add('d-none');
        if (fareCurrentEl) fareCurrentEl.innerText = `₹${remainingFare.toLocaleString('en-IN')}`;
        if (fareOrigDelEl) {
            fareOrigDelEl.innerText = `₹${totalFare.toLocaleString('en-IN')}`;
            fareOrigDelEl.classList.remove('d-none');
        }
    } else if (walletPaidAmount > 0) {
        if (fareCouponRow) fareCouponRow.classList.add('d-none');
        if (fareWalletRow) fareWalletRow.classList.remove('d-none');
        if (fareWalletDiscount) fareWalletDiscount.innerText = `- ₹${walletPaidAmount.toLocaleString('en-IN')}`;
        if (fareCurrentEl) fareCurrentEl.innerText = `₹${remainingFare.toLocaleString('en-IN')}`;
        if (fareOrigDelEl) {
            fareOrigDelEl.innerText = `₹${totalFare.toLocaleString('en-IN')}`;
            fareOrigDelEl.classList.remove('d-none');
        }
    } else {
        if (fareCouponRow) fareCouponRow.classList.add('d-none');
        if (fareWalletRow) fareWalletRow.classList.add('d-none');
        if (fareCurrentEl) fareCurrentEl.innerText = `₹${totalFare.toLocaleString('en-IN')}`;
        if (fareOrigDelEl) fareOrigDelEl.classList.add('d-none');
    }

    // 5. Active Ride Coupon & Wallet Components (Mutual Exclusivity)
    const isPinVerified = Boolean(ride.pinVerifiedAt) || ride.status === "started" || ride.status === "en_route";
    const rideId = ride.id || ride.rideId || ride.ride_id || currentPassengerRideId;

    const couponBox = document.getElementById('trip-progress-coupon-box');
    const couponInput = document.getElementById('trip-coupon-input');
    const couponApplyBtn = document.getElementById('trip-coupon-apply-btn');
    const couponBtnLabel = document.getElementById('trip-coupon-btn-label');
    const couponBtnSpinner = document.getElementById('trip-coupon-btn-spinner');
    const suggestedBox = document.getElementById('trip-suggested-coupon-box');
    const suggestedBtn = document.getElementById('trip-suggested-coupon-btn');
    const couponMsgBox = document.getElementById('trip-coupon-msg-box');

    const walletBox = document.getElementById('trip-progress-wallet-box');
    const walletAvailText = document.getElementById('trip-wallet-avail-text');
    const walletAppliedBox = document.getElementById('trip-wallet-applied-box');
    const walletBadgeAmount = document.getElementById('trip-wallet-badge-amount');
    const walletStatusNote = document.getElementById('trip-wallet-status-note');
    const walletPayBtn = document.getElementById('trip-progress-wallet-pay-btn');
    const walletActionBtnText = document.getElementById('trip-wallet-action-btn-text');

    if (isPinVerified && !couponApplied && walletPaidAmount <= 0 && rideId) {
        if (lastCouponCheckedRideId !== rideId && !isFetchingEligibleCoupons) {
            fetchEligibleCouponsForRide(rideId, () => {
                if (currentPassengerRideData) {
                    showTripProgressPanel(currentPassengerRideData);
                }
            });
        }
    }

    const hasEligibleCoupons = Boolean(isPinVerified && Array.isArray(cachedEligibleCoupons) && cachedEligibleCoupons.length > 0 && !couponApplied && walletPaidAmount <= 0);

    // CASE A: Eligible for coupon -> Show Coupon Box, Hide Wallet Box
    if (hasEligibleCoupons) {
        if (couponBox) {
            couponBox.classList.remove('d-none');

            // Populate suggested coupon
            if (cachedSuggestedCoupon && suggestedBox && suggestedBtn) {
                suggestedBox.classList.remove('d-none');
                suggestedBtn.innerText = cachedSuggestedCoupon.code;
                suggestedBtn.onclick = () => {
                    if (couponInput) {
                        couponInput.value = cachedSuggestedCoupon.code;
                        couponInput.focus();
                    }
                };
                if (couponInput && !couponInput.value.trim()) {
                    couponInput.value = cachedSuggestedCoupon.code;
                }
            } else if (suggestedBox) {
                suggestedBox.classList.add('d-none');
            }

            if (couponApplyBtn) {
                couponApplyBtn.onclick = async () => {
                    const enteredCode = (couponInput?.value || "").trim().toUpperCase();
                    if (!enteredCode) {
                        if (couponMsgBox) {
                            couponMsgBox.className = "trip-coupon-msg-box alert alert-warning py-2 px-3 mt-2";
                            couponMsgBox.innerText = t('coupons.enter_valid_code', "Please enter a valid coupon code.");
                            couponMsgBox.classList.remove('d-none');
                        }
                        return;
                    }

                    couponApplyBtn.disabled = true;
                    couponBtnLabel?.classList.add('d-none');
                    couponBtnSpinner?.classList.remove('d-none');
                    if (couponMsgBox) couponMsgBox.classList.add('d-none');

                    try {
                        const idempotencyKey = `cr_${rideId}_${enteredCode}_${Date.now()}`;
                        const applyRes = await authFetch('/api/coupons/apply', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ rideId, code: enteredCode, idempotencyKey }),
                        });
                        const applyData = await applyRes.json().catch(() => ({}));
                        if (!applyRes.ok || !applyData.ok) {
                            throw new Error(applyData.error || t('coupons.apply_failed', "We couldn't apply the coupon. Please try again."));
                        }

                        const redemption = applyData.result || {};
                        const discountAmt = redemption.discountAmount || (redemption.discountPaise ? redemption.discountPaise / 100.0 : 0);
                        const newRemaining = redemption.remainingFare !== undefined ? redemption.remainingFare : Math.max(0, totalFare - discountAmt);

                        if (currentPassengerRideData) {
                            currentPassengerRideData.couponApplied = {
                                code: enteredCode,
                                discountAmount: discountAmt,
                                discountPaise: Math.round(discountAmt * 100),
                                remainingFare: newRemaining,
                                remainingFarePaise: Math.round(newRemaining * 100),
                            };
                            currentPassengerRideData.remainingFarePaise = Math.round(newRemaining * 100);
                            cachedEligibleCoupons = [];
                            showTripProgressPanel(currentPassengerRideData);
                        }

                        // Display Celebration Modal
                        openCouponCelebrationModal(enteredCode, discountAmt, newRemaining);
                    } catch (err) {
                        console.error("Coupon apply error:", err);
                        if (couponMsgBox) {
                            couponMsgBox.className = "trip-coupon-msg-box alert alert-danger py-2 px-3 mt-2";
                            couponMsgBox.innerText = err.message || t('common.error_occurred');
                            couponMsgBox.classList.remove('d-none');
                        }
                    } finally {
                        couponApplyBtn.disabled = false;
                        couponBtnLabel?.classList.remove('d-none');
                        couponBtnSpinner?.classList.add('d-none');
                    }
                };
            }
        }
        if (walletBox) walletBox.classList.add('d-none');
    } else {
        // Hide coupon box if not eligible or already applied
        if (couponBox) couponBox.classList.add('d-none');

        // CASE B: Not eligible for coupon -> Show Wallet Box if wallet balance > 0 (and no coupon applied)
        if (walletBox) {
            if (cachedPassengerWalletBalance === null) {
                fetchPassengerWalletBalance(() => {
                    if (currentPassengerRideData) {
                        showTripProgressPanel(currentPassengerRideData);
                    }
                });
            }

            const availBal = cachedPassengerWalletBalance !== null ? cachedPassengerWalletBalance : 0;

            if (!isPinVerified || availBal <= 0 || walletPaidAmount > 0 || couponApplied || remainingFare <= 0) {
                walletBox.classList.add('d-none');
            } else {
                walletBox.classList.remove('d-none');

                if (walletAvailText) {
                    walletAvailText.innerText = `${t('wallet.available_balance', 'Available balance')}: ₹${availBal.toLocaleString('en-IN')}`;
                }

                walletAppliedBox?.classList.remove('d-none');
                const suggestedAmt = Math.min(availBal, remainingFare);
                if (walletBadgeAmount) walletBadgeAmount.innerText = `₹${suggestedAmt.toLocaleString('en-IN')}`;
                if (walletStatusNote) walletStatusNote.innerText = t('wallet.available_to_use', "Available to use");
                walletPayBtn?.classList.remove('d-none');
                if (walletActionBtnText) walletActionBtnText.innerText = t('wallet.use_credits', "Use Credits");

                if (walletPayBtn) {
                    walletPayBtn.onclick = (e) => {
                        e.stopPropagation();
                        openPassengerRideWalletModal(ride);
                    };
                }
            }
        }
    }
}

async function openPassengerRideWalletModal(rideObj) {
    const modal = document.getElementById('trip-wallet-pay-modal');
    if (!modal) return;

    const ride = currentPassengerRideData || rideObj || window.currentActiveRideData;
    if (!ride) {
        await showAlert(t('common.error_occurred', "No active ride found."));
        return;
    }

    const curUser = auth.currentUser;
    if (!curUser) return;

    window.LiphtUpLoading?.showPageLoader?.(t('wallet.opening_wallet', "Opening wallet..."));
    try {
        const walletRes = await authFetch('/api/wallet', { headers: { Accept: 'application/json' } });
        const walletData = await walletRes.json().catch(() => ({}));
        const userBal = Number(walletData?.wallet?.balance || 0);
        cachedPassengerWalletBalance = userBal;

        const farePaise = Number(ride.farePaise) || Math.round(Number(ride.fare || 0) * 100);
        const walletPaidPaise = Number(ride.walletPaidAmountPaise) || Math.round(Number(ride.wallet_paid_amount || 0) * 100);
        const cashPaidPaise = Number(ride.cashPaidAmountPaise || 0);
        const couponApplied = ride.couponApplied;
        const couponDiscountPaise = couponApplied ? (Number(couponApplied.discountPaise) || Math.round(Number(couponApplied.discountAmount || 0) * 100)) : 0;
        const remainingPaise = (ride.remainingFarePaise !== undefined) 
            ? Number(ride.remainingFarePaise) 
            : Math.max(0, farePaise - (walletPaidPaise + cashPaidPaise + couponDiscountPaise));
        const remainingFare = remainingPaise / 100.0;
        const totalFare = farePaise / 100.0;

        const origEl = document.getElementById('trip-modal-original-fare');
        const remEl = document.getElementById('trip-modal-remaining-fare');
        const balEl = document.getElementById('trip-modal-wallet-balance');
        const spendEl = document.getElementById('trip-modal-spend-amount');
        const afterText = document.getElementById('trip-modal-fare-after-text');
        const applyBox = document.getElementById('trip-modal-credit-apply-box');
        const zeroNotice = document.getElementById('trip-modal-zero-balance-notice');
        const confirmBtn = document.getElementById('trip-modal-confirm-pay-btn');

        if (origEl) origEl.innerText = `₹${totalFare.toLocaleString('en-IN')}`;
        if (remEl) remEl.innerText = `₹${remainingFare.toLocaleString('en-IN')}`;
        if (balEl) balEl.innerText = `₹${userBal.toLocaleString('en-IN')}`;

        if (remainingFare <= 0) {
            if (applyBox) applyBox.classList.add('d-none');
            if (zeroNotice) {
                zeroNotice.innerText = t('wallet.paid_via_wallet_no_cash', { amount: totalFare });
                zeroNotice.className = "alert alert-success py-2 px-3 mb-3";
                zeroNotice.classList.remove('d-none');
            }
            if (confirmBtn) confirmBtn.classList.add('d-none');
        } else if (userBal <= 0) {
            if (applyBox) applyBox.classList.add('d-none');
            if (zeroNotice) {
                zeroNotice.innerText = t('wallet.insufficient_balance', "You do not have any wallet credits available.");
                zeroNotice.className = "alert alert-warning py-2 px-3 mb-3";
                zeroNotice.classList.remove('d-none');
            }
            if (confirmBtn) confirmBtn.classList.add('d-none');
        } else {
            const spendAmt = Math.min(remainingFare, userBal);
            const remAfter = Math.max(0, remainingFare - spendAmt);

            if (applyBox) applyBox.classList.remove('d-none');
            if (spendEl) spendEl.innerText = `₹${spendAmt.toLocaleString('en-IN')}`;
            if (afterText) {
                afterText.innerText = remAfter === 0 
                    ? t('wallet.fare_fully_covered', "Fare will be fully covered by wallet credits!")
                    : `${t('wallet.remaining_cash_to_pay', 'Remaining cash to pay driver')}: ₹${remAfter.toLocaleString('en-IN')}`;
            }
            if (zeroNotice) zeroNotice.classList.add('d-none');
            if (confirmBtn) {
                confirmBtn.classList.remove('d-none');
                confirmBtn.innerText = t('wallet.confirm_payment', "Confirm & Apply Credits");
                confirmBtn.onclick = async () => {
                    closeModalById('trip-wallet-pay-modal');
                    window.LiphtUpLoading?.showPageLoader?.(t('wallet.processing_payment', "Processing payment..."));
                    try {
                        const rideId = ride?.id || ride?.rideId || ride?.ride_id || currentPassengerRideId || window._currentActiveRideId;
                        if (!rideId) throw new Error(t('wallet.missing_ride_id', "Unable to identify active ride ID. Please refresh."));

                        const idempotencyKey = `rwp_${rideId}_${Date.now()}`;
                        const res = await authFetch('/api/wallet/pay-current-ride', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ rideId, idempotencyKey })
                        });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || !data.ok) throw new Error(data.error || t('wallet.payment_failed', "Payment failed"));

                        const result = data.result || {};
                        cachedPassengerWalletBalance = Math.max(0, userBal - (result.transferAmount || spendAmt));

                        if (currentPassengerRideData) {
                            currentPassengerRideData.walletPaidAmountPaise = (currentPassengerRideData.walletPaidAmountPaise || 0) + Math.round(Number(result.transferAmount || spendAmt) * 100);
                            currentPassengerRideData.remainingFarePaise = Math.round(Number(result.remainingFare !== undefined ? result.remainingFare : remAfter) * 100);
                            showTripProgressPanel(currentPassengerRideData);
                        }

                        await showAlert(t('wallet.payment_success_desc', {
                            amount: result.transferAmount || spendAmt,
                            remaining: result.remainingFare !== undefined ? result.remainingFare : remAfter
                        }));
                    } catch (err) {
                        console.error("Wallet payment error:", err);
                        await showAlert(err.message || t('common.error_occurred'));
                    } finally {
                        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
                    }
                };
            }
        }

        modal.classList.remove('d-none');
    } catch (err) {
        console.error("Error opening wallet modal:", err);
        await showAlert(err.message || t('common.error_occurred'));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

function openCouponCelebrationModal(code, savedAmount, updatedFare) {
    const modal = document.getElementById('passenger-coupon-celebration-modal');
    if (!modal) return;

    const savedEl = document.getElementById('coupon-celebration-saved-text');
    const fareEl = document.getElementById('coupon-celebration-fare-text');
    const codeEl = document.getElementById('coupon-celebration-code-text');

    if (savedEl) savedEl.innerText = `${t('coupons.you_saved', 'You saved')} ₹${savedAmount.toLocaleString('en-IN')} ${t('coupons.on_this_ride', 'on this ride')}.`;
    if (fareEl) fareEl.innerText = `${t('coupons.updated_fare_is', 'Your updated fare is')} ₹${updatedFare.toLocaleString('en-IN')}.`;
    if (codeEl) codeEl.innerText = code;

    modal.classList.remove('d-none');
}

function hideTripProgressPanel() {
    const dashboardView = document.getElementById('dashboard-view');
    const panel = document.getElementById('trip-progress-panel');
    const mapCard = document.getElementById('services-map-card');
    const chipsRow = document.getElementById('quick-location-chips-row');
    const savedPlacesBtn = document.getElementById('chip-saved-places-btn');

    dashboardView?.classList.remove('trip-live');
    if (mapCard) {
        mapCard.classList.remove('is-expanded');
        mapCard.classList.remove('is-active-trip');
    }
    if (chipsRow) chipsRow.classList.remove('d-none');
    if (savedPlacesBtn) savedPlacesBtn.classList.remove('d-none');

    if (!panel) return;
    delete panel.dataset.userToggled;
    panel.classList.add('d-none');
    panel.classList.remove('is-expanded');
    document.getElementById('trip-progress-handle')?.setAttribute('aria-expanded', 'false');
}

function dispatchPassengerDriverLocation(ride) {
    if (!ride) return;
    const location = ride.driverLocation || (Number.isFinite(Number(ride.driver_lat)) && Number.isFinite(Number(ride.driver_lng)) ? { lat: ride.driver_lat, lng: ride.driver_lng } : null);
    if (!location || !Number.isFinite(Number(location.lat)) || !Number.isFinite(Number(location.lng))) return;

    window.dispatchEvent(new CustomEvent('driver-location-updated', {
        detail: {
            ...location,
            rideId: ride.id || ride.rideId || "",
            driverLocation: location,
            driverLocationUpdatedAt: ride.driverLocationUpdatedAt || ride.lastLocationAt || ride.updatedAt,
            driver_id: ride.driver_id,
            driverId: ride.driver_id,
            driver_name: ride.driver_name,
            vehicle_type: ride.vehicle_type,
            vehicleType: ride.vehicle_type,
            vehicle_model: ride.vehicle_model,
            vehicleModel: ride.vehicle_model,
            driverHeading: ride.driverHeading ?? location.driverHeading,
            driverSpeed: ride.driverSpeed ?? location.driverSpeed,
            driverAccuracy: ride.driverAccuracy ?? location.driverAccuracy,
            lastClientTimestampMs: ride.lastClientTimestampMs || null,
            destinationPassed: Boolean(ride.destinationPassed),
            rideStatus: ride.status,
            status: ride.status,
            pickup_lat: ride.pickup_lat ?? ride.pickup?.lat ?? null,
            pickup_lng: ride.pickup_lng ?? ride.pickup?.lng ?? null,
            drop_lat: ride.drop_lat ?? ride.drop?.lat ?? null,
            drop_lng: ride.drop_lng ?? ride.drop?.lng ?? null,
            routePolyline: ride.routePolyline || null,
            routePolylineLeg: ride.routePolylineLeg || null,
            route_polyline: ride.route_polyline || null,
            sharedInfo: ride.sharedInfo || null
        }
    }));
}

function checkPassengerLocationInconsistencyInBackground(ride) {
    if (!ride) return;
    setTimeout(async () => {
        try {
            const driverLoc = ride.driverLocation || (Number.isFinite(Number(ride.driver_lat)) && Number.isFinite(Number(ride.driver_lng)) ? { lat: ride.driver_lat, lng: ride.driver_lng } : null);
            const pickupLat = Number(ride.pickup_lat);
            const pickupLng = Number(ride.pickup_lng);
            if (!driverLoc || !Number.isFinite(pickupLat) || !Number.isFinite(pickupLng)) return;

            // Recalculate distance between driver and passenger pickup
            const dLat = (Number(driverLoc.lat) - pickupLat) * Math.PI / 180;
            const dLng = (Number(driverLoc.lng) - pickupLng) * Math.PI / 180;
            const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(pickupLat * Math.PI / 180) * Math.cos(Number(driverLoc.lat) * Math.PI / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
            const distMeters = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

            if (distMeters > 350) {
                console.log(`[DIAGNOSTIC] Passenger side: PIN verified with driver distance ~${Math.round(distMeters)}m. Refreshing user position in background.`);
                if (typeof refreshLivePickupAfterMapReady === 'function') {
                    refreshLivePickupAfterMapReady().catch(() => {});
                }
            }
        } catch (err) {
            console.warn("[DIAGNOSTIC] Passenger location check caught error (non-fatal):", err);
        }
    }, 0);
}

function showPassengerCancelButton(rideId) {
    currentPassengerRideId = rideId || currentPassengerRideId;
    const cancelReqBtn = document.getElementById('cancel-ride-request-btn');
    if (cancelReqBtn) cancelReqBtn.classList.remove('d-none');
    const searchCancelBtn = document.getElementById('search-cancel-ride-request-btn');
    if (searchCancelBtn) searchCancelBtn.classList.remove('d-none');
    document.getElementById('passenger-safety-actions')?.classList.remove('d-none');
}

function hidePassengerCancelButton() {
    currentPassengerRideId = null;
    currentPassengerRideData = null;
    window._currentActiveRideId = null;
    const cancelReqBtn = document.getElementById('cancel-ride-request-btn');
    if (cancelReqBtn) cancelReqBtn.classList.add('d-none');
    const searchCancelBtn = document.getElementById('search-cancel-ride-request-btn');
    if (searchCancelBtn) searchCancelBtn.classList.add('d-none');
    document.getElementById('passenger-safety-actions')?.classList.add('d-none');
    setShareTripButtonState(false);
}

function resetPassengerBookingUi(options = {}) {
    if (activePendingRequestId) {
        // While user has an active pending/waiting request, do NOT clear destination or hide pending card
        const pendingCard = document.getElementById('pending-active-card');
        if (pendingCard) pendingCard.classList.remove('d-none');
        return;
    }
    const preserveSelections = Boolean(options.preserveSelections);
    clearDispatchExpansionTimer();
    stopSearchStateUi();
    hideNoDriverOptions();
    currentSearchRadiusMeters = DEFAULT_SEARCH_RADIUS_METERS;
    currentPassengerRideId = null;
    currentPassengerRideData = null;
    window._currentActiveRideId = null;
    hidePassengerVerificationPin();
    hidePassengerDriverCard();
    hidePassengerCancelButton();
    hideTripProgressPanel();
    setPassengerDestinationLocked(false);
    setPassengerServiceLocked(false);

    cachedEligibleCoupons = null;
    cachedSuggestedCoupon = null;
    lastCouponCheckedRideId = null;
    const couponInput = document.getElementById('trip-coupon-input');
    if (couponInput) couponInput.value = '';
    const couponMsgBox = document.getElementById('trip-coupon-msg-box');
    if (couponMsgBox) couponMsgBox.classList.add('d-none');

    const requestBtn = document.getElementById('request-ride-btn');
    const dropInput = document.getElementById('drop-input');
    const pendingCard = document.getElementById('pending-active-card');
    if (pendingCard) pendingCard.classList.add('d-none');

    if (preserveSelections) {
        // Scenario A: Driver had accepted the ride.
        // Preserve passenger's destination, vehicle selection, and fare quote.
        if (requestBtn) {
            delete requestBtn.dataset.state;
            requestBtn.disabled = false;
            requestBtn.classList.remove('d-none');
            if (window.selectedRideService && window.latestFareQuote?.fare_options?.[window.selectedRideService.id]) {
                const serviceName = window.selectedRideService.shortName || window.selectedRideService.name || "Ride";
                const fare = window.latestFareQuote.fare_options[window.selectedRideService.id];
                requestBtn.innerHTML = `Confirm ${serviceName} · ₹${fare}`;
            } else {
                requestBtn.innerHTML = 'Find Ride';
            }
            requestBtn.className = "gy-btn gy-btn-primary w-100";
        }
    } else {
        // Scenario B: Pending ride request cancelled before acceptance.
        // Completely reset destination, vehicle selection, and search state.
        if (dropInput) dropInput.value = "";
        window.latestFareQuote = null;
        window.selectedRideService = null;
        const fareQuoteBox = document.getElementById('fare-quote-box');
        if (fareQuoteBox) {
            fareQuoteBox.classList.add('d-none');
            fareQuoteBox.classList.remove('d-flex');
        }
        const availWrapper = document.getElementById('availability-card-wrapper');
        if (availWrapper) availWrapper.classList.add('d-none');
        window.dispatchEvent(new CustomEvent('fare-quote-reset'));
        window.dispatchEvent(new CustomEvent('ride-completed-clear-map'));

        if (requestBtn) {
            delete requestBtn.dataset.state;
            requestBtn.disabled = true;
            requestBtn.classList.remove('d-none');
            requestBtn.innerHTML = 'Please enter destination';
            requestBtn.className = "gy-btn gy-btn-primary w-100";
        }
    }
}

function updateAvailabilityIndicator(freeDriversCount = 0) {
    const cardWrapper = document.getElementById('availability-card-wrapper');
    const card = document.getElementById('availability-card');
    const statusName = document.getElementById('availability-status-name');
    const subtext = document.getElementById('availability-subtext');
    const scheduleShortcut = document.getElementById('availability-schedule-shortcut');
    if (!card || !statusName || !subtext) return;

    if (cardWrapper) {
        const hasActiveRide = Boolean(window._currentActiveRideId || (currentPassengerRideData && ACTIVE_RIDE_STATUSES.includes(currentPassengerRideData.status)));
        if (hasActiveRide) {
            cardWrapper.classList.add('d-none');
        } else if (window.latestFareQuote) {
            cardWrapper.classList.remove('d-none');
        }
    }

    card.classList.remove('is-high', 'is-moderate', 'is-low');

    const t = (key, fallback) => (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') ? window.LiphtUpI18n.t(key) : fallback;
    const hasPendingQueue = Boolean(activePendingRequestId);

    if (freeDriversCount >= AVAILABILITY_THRESHOLDS.HIGH) {
        card.classList.add('is-high');
        statusName.innerText = t('services.avail_high', "High");
        subtext.innerText = t('services.avail_high_sub', "Plenty of drivers online nearby.");
        if (scheduleShortcut) {
            scheduleShortcut.classList.add('d-none');
            scheduleShortcut.disabled = hasPendingQueue;
        }
    } else if (freeDriversCount >= AVAILABILITY_THRESHOLDS.MODERATE) {
        card.classList.add('is-moderate');
        statusName.innerText = t('services.avail_moderate', "Moderate");
        subtext.innerText = t('services.avail_moderate_sub', "Drivers are available, may take a few mins.");
        if (scheduleShortcut) {
            scheduleShortcut.classList.add('d-none');
            scheduleShortcut.disabled = hasPendingQueue;
        }
    } else {
        card.classList.add('is-low');
        statusName.innerText = t('services.avail_low', "Very Low");
        subtext.innerText = t('services.avail_low_sub', "Fewer drivers online in this area right now.");
        if (scheduleShortcut) {
            // Never allow a second schedule/notify queue while one is already active
            scheduleShortcut.classList.toggle('d-none', hasPendingQueue);
            scheduleShortcut.disabled = hasPendingQueue;
            scheduleShortcut.setAttribute('aria-disabled', String(hasPendingQueue));
        }
    }
}

window.addEventListener('nearby-drivers-updated', (e) => {
    const detail = e.detail || {};
    const totalFree = (detail.drivers || []).filter((d) => d.driverAvailability === "searching" || !d.driverAvailability).length;
    updateAvailabilityIndicator(totalFree);
});

function startSearchStateUi(customDurationSeconds = SEARCH_WINDOW_SECONDS) {
    const requestBtn = document.getElementById('request-ride-btn');
    const searchCard = document.getElementById('engaging-search-card');
    const noDriverShell = document.getElementById('no-driver-options-shell');
    const pendingCard = document.getElementById('pending-active-card');

    if (requestBtn) requestBtn.classList.add('d-none');
    if (noDriverShell) noDriverShell.classList.add('d-none');
    if (pendingCard) pendingCard.classList.add('d-none');
    if (searchCard) searchCard.classList.remove('d-none');

    searchStartedAt = Date.now();
    if (searchStateInterval) clearInterval(searchStateInterval);

    const dots = document.querySelectorAll('.search-dot');
    const headline = document.getElementById('search-headline');
    const subline = document.getElementById('search-subline');

    searchStateInterval = setInterval(() => {
        const elapsedSec = Math.floor((Date.now() - searchStartedAt) / 1000);
        searchDotsCycle = (searchDotsCycle + 1) % (dots.length || 5);

        dots.forEach((dot, idx) => {
            dot.classList.toggle('is-active', idx === searchDotsCycle);
        });

        const searchMessages = getSearchStatusMessages();
        const msgObj = searchMessages.find((m) => elapsedSec <= m.maxSec) || searchMessages[searchMessages.length - 1];
        if (headline && msgObj) headline.innerText = msgObj.headline;
        if (subline && msgObj) subline.innerText = msgObj.subline;

        if (elapsedSec >= customDurationSeconds) {
            stopSearchStateUi();
            showNoDriverOptions();
        }
    }, 1000);
}

function stopSearchStateUi() {
    if (searchStateInterval) {
        clearInterval(searchStateInterval);
        searchStateInterval = null;
    }
    const searchCard = document.getElementById('engaging-search-card');
    if (searchCard) searchCard.classList.add('d-none');
}

function showNoDriverOptions() {
    clearDispatchExpansionTimer();
    stopSearchStateUi();
    const noDriverShell = document.getElementById('no-driver-options-shell');
    const requestBtn = document.getElementById('request-ride-btn');
    const cancelBtn = document.getElementById('cancel-ride-request-btn');

    if (noDriverShell) noDriverShell.classList.remove('d-none');
    if (requestBtn) requestBtn.classList.add('d-none');
    if (cancelBtn) cancelBtn.classList.remove('d-none');

    logClientDemandEvent("search_timeout", {
        searchRadius: currentSearchRadiusMeters,
        rideId: currentPassengerRideId
    });
}

function hideNoDriverOptions() {
    const noDriverShell = document.getElementById('no-driver-options-shell');
    if (noDriverShell) noDriverShell.classList.add('d-none');
}

async function logClientDemandEvent(eventType, metadata = {}) {
    try {
        const fareQuote = window.latestFareQuote || {};
        await authFetch("/api/rides/log-demand-event", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                eventType,
                pickupLat: Number(fareQuote.pickup_lat) || null,
                pickupLng: Number(fareQuote.pickup_lng) || null,
                vehicleType: window.selectedRideService?.id || "auto",
                metadata
            })
        });
    } catch (e) {
        console.warn("Client demand event logging skipped:", e);
    }
}

let isRetryingRide = false;

async function handleTryAgainNow() {
    if (isRetryingRide) return;
    isRetryingRide = true;
    try {
        hideNoDriverOptions();
        const now = Date.now();
        const rideId = currentPassengerRideId;

        if (rideId && currentPassengerRideData?.status === "pending") {
            if (currentPassengerRideData) {
                currentPassengerRideData.search_status = "searching_nearby_drivers";
            }
            sessionStorage.setItem(`liphtup_ride_search_start_${rideId}`, String(now));
            passengerSearchStartTimes[rideId] = now;
            startSearchStateUi(35);
            const reqBtn = document.getElementById('request-ride-btn');
            if (reqBtn) {
                delete reqBtn.dataset.state;
                reqBtn.disabled = true;
                reqBtn.innerHTML = "Searching nearby drivers...";
                reqBtn.className = "btn btn-warning w-100 fw-bold py-2 text-dark";
            }
            showPassengerCancelButton(rideId);
            try {
                await expandRideDispatch(rideId);
                scheduleDispatchExpansion(rideId, currentPassengerRideData || {});
            } catch (e) {
                console.warn("Retry dispatch error:", e);
                handleSearchTimeout(rideId);
            }
        } else {
            const pickupText = document.getElementById('pickup-input')?.value || currentPassengerRideData?.pickup_name || "";
            const dropText = document.getElementById('drop-input')?.value || currentPassengerRideData?.drop_name || "";
            const fareQuote = window.latestFareQuote || {};
            const pickupLat = Number.isFinite(Number(fareQuote.pickup_lat)) ? Number(fareQuote.pickup_lat) : Number(currentPassengerRideData?.pickup_lat);
            const pickupLng = Number.isFinite(Number(fareQuote.pickup_lng)) ? Number(fareQuote.pickup_lng) : Number(currentPassengerRideData?.pickup_lng);
            const dropLat = Number.isFinite(Number(fareQuote.drop_lat)) ? Number(fareQuote.drop_lat) : Number(currentPassengerRideData?.drop_lat);
            const dropLng = Number.isFinite(Number(fareQuote.drop_lng)) ? Number(fareQuote.drop_lng) : Number(currentPassengerRideData?.drop_lng);
            const requestedVehicleType = window.selectedRideService?.id || currentPassengerRideData?.vehicle_type || "";

            if (dropText && Number.isFinite(pickupLat) && Number.isFinite(dropLat) && requestedVehicleType) {
                startSearchStateUi(35);
                const requestPayload = {
                    pickupName: pickupText,
                    dropName: dropText,
                    pickupLat: pickupLat,
                    pickupLng: pickupLng,
                    dropLat: dropLat,
                    dropLng: dropLng,
                    vehicleType: requestedVehicleType,
                    dropFullAddress: fareQuote.drop_full_address || currentPassengerRideData?.drop_full_address || "",
                    dropSource: fareQuote.drop_source || currentPassengerRideData?.drop_source || "",
                    dropProvider: fareQuote.drop_provider || fareQuote.drop_source || currentPassengerRideData?.drop_provider || "",
                    dropPlaceId: fareQuote.drop_place_id || currentPassengerRideData?.drop_place_id || "",
                    dropEloc: fareQuote.drop_eloc || currentPassengerRideData?.drop_eloc || "",
                    dropTypeHint: fareQuote.drop_type_hint || currentPassengerRideData?.drop_type_hint || ""
                };
                const backendRide = await createRideThroughBackend(requestPayload);
                currentPassengerRideId = backendRide.rideId;
                window._currentActiveRideId = backendRide.rideId;
                currentPassengerRideData = backendRide.ride || { id: backendRide.rideId, status: "pending", search_status: "searching_nearby_drivers" };
                sessionStorage.setItem(`liphtup_ride_search_start_${backendRide.rideId}`, String(now));
                passengerSearchStartTimes[backendRide.rideId] = now;
                showPassengerCancelButton(backendRide.rideId);
                listenToRideStatusUpdates(backendRide.rideId);
                scheduleDispatchExpansion(backendRide.rideId, { status: "pending", dispatch_timeout_ms: 12000 });
            } else {
                resetPassengerBookingUi({ preserveSelections: true });
            }
        }
    } catch (err) {
        console.error("handleTryAgainNow failed:", err);
        resetPassengerBookingUi({ preserveSelections: true });
    } finally {
        isRetryingRide = false;
    }
}

function openModalById(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.remove('d-none');
}

function closeModalById(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.add('d-none');
}

function openScheduleModal() {
    const timeInput = document.getElementById('schedule-time-input');
    if (timeInput) {
        const defaultTime = new Date(Date.now() + 20 * 60 * 1000);
        const isoLocal = new Date(defaultTime.getTime() - defaultTime.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        timeInput.value = isoLocal;
        timeInput.min = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    openModalById('schedule-ride-modal');
}

function closeScheduleModal() {
    closeModalById('schedule-ride-modal');
}

async function confirmScheduleRide() {
    const timeInput = document.getElementById('schedule-time-input');
    const confirmBtn = document.getElementById('schedule-modal-confirm-btn');
    if (!timeInput?.value) {
        await showAlert("Please choose a pickup time.");
        return;
    }
    const chosenDate = new Date(timeInput.value);
    if (chosenDate <= new Date()) {
        await showAlert("Please select a time in the future.");
        return;
    }
    const origBtnHtml = confirmBtn ? confirmBtn.innerHTML : "";
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Scheduling...';
    }
    window.LiphtUpLoading?.showPageLoader?.(t('services.scheduling_ride', "Scheduling your ride..."));

    try {
        closeScheduleModal();
        await submitPendingRideRequest("schedule", chosenDate.toISOString());
    } finally {
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = origBtnHtml || "Confirm Schedule";
        }
        window.LiphtUpLoading?.hidePageLoader?.();
    }
}

async function handleNotifyMeWhenAvailable() {
    const confirmBtn = document.getElementById('notify-modal-confirm-btn');
    const origBtnHtml = confirmBtn ? confirmBtn.innerHTML : "";
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Saving...';
    }
    window.LiphtUpLoading?.showPageLoader?.(t('services.saving_waiting_request', "Setting up notifications..."));

    try {
        const pushPromise = (async () => {
            try {
                const { registerForPush, sendTokenToBackend } = await import('../platform/notifications.js');
                const pushResult = await registerForPush();
                if (pushResult?.ok && pushResult.token) {
                    await sendTokenToBackend(pushResult.token);
                }
            } catch (e) {
                console.warn("Push token registration check skipped:", e);
            }
        })();
        await Promise.race([
            pushPromise,
            new Promise(res => setTimeout(res, 1200))
        ]);

        closeModalById('notify-ride-modal');
        await submitPendingRideRequest("notify_only");
    } finally {
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = origBtnHtml || "Notify Me";
        }
        window.LiphtUpLoading?.hidePageLoader?.();
    }
}

async function handleIncreaseSearchRadius() {
    currentSearchRadiusMeters = EXPANDED_SEARCH_RADIUS_METERS;
    logClientDemandEvent("radius_expanded", { newRadiusMeters: currentSearchRadiusMeters });

    const fareAmount = window.selectedRideService?.fare || 0;
    const amountEl = document.getElementById('fare-disclosure-new-amount');
    if (amountEl) amountEl.innerText = `₹${fareAmount}`;

    openModalById('fare-disclosure-modal');
}

function proceedExpandedSearch() {
    closeModalById('fare-disclosure-modal');
    hideNoDriverOptions();
    updateAvailabilityIndicator(2);
    startSearchStateUi(40);
    if (currentPassengerRideId) {
        expandRideDispatch(currentPassengerRideId).catch(() => {});
    }
}

async function submitPendingRideRequest(mode = "notify_only", activatesAt = null) {
    const previousRideData = currentPassengerRideData || {};
    const pickupText = (document.getElementById('pickup-input')?.value || previousRideData.pickup_name || "").trim();
    const dropText = (document.getElementById('drop-input')?.value || previousRideData.drop_name || "").trim();
    const fareQuote = window.latestFareQuote || {};
    const requestedVehicleType = window.selectedRideService?.id || previousRideData.vehicle_type || "auto";

    const pickupLat = Number.isFinite(Number(fareQuote.pickup_lat)) && Number(fareQuote.pickup_lat) !== 0
        ? Number(fareQuote.pickup_lat)
        : (Number(previousRideData.pickup_lat) || 0);
    const pickupLng = Number.isFinite(Number(fareQuote.pickup_lng)) && Number(fareQuote.pickup_lng) !== 0
        ? Number(fareQuote.pickup_lng)
        : (Number(previousRideData.pickup_lng) || 0);
    const dropLat = Number.isFinite(Number(fareQuote.drop_lat)) && Number(fareQuote.drop_lat) !== 0
        ? Number(fareQuote.drop_lat)
        : (Number(previousRideData.drop_lat) || 0);
    const dropLng = Number.isFinite(Number(fareQuote.drop_lng)) && Number(fareQuote.drop_lng) !== 0
        ? Number(fareQuote.drop_lng)
        : (Number(previousRideData.drop_lng) || 0);
    const estFare = Number(window.selectedRideService?.fare || fareQuote.fare_options?.[requestedVehicleType] || previousRideData.fare || 0);
    const estDistanceKm = Number(fareQuote.distance_km || previousRideData.distance_km || 0);
    const dropFullAddress = fareQuote.drop_full_address || previousRideData.drop_full_address || dropText;

    if (!pickupText || !dropText) {
        await showAlert("Please specify pickup and destination.");
        return;
    }

    // Immediately stop any active live ride search timers and listeners BEFORE awaiting the backend
    // so no stale rides snapshot or dispatch expansion can overwrite the pending queue state.
    const oldRideId = currentPassengerRideId || window._currentActiveRideId;
    window._ignoringCancelledRideId = oldRideId || null;
    clearDispatchExpansionTimer();
    if (activeRideListener) {
        activeRideListener();
        activeRideListener = null;
    }
    currentPassengerRideId = null;
    currentPassengerRideData = null;
    window._currentActiveRideId = null;

    window.LiphtUpLoading?.showPageLoader?.(t('services.saving_waiting_request', "Saving waiting request..."));
    try {
        const response = await authFetch("/api/rides/pending-request", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                pickupName: pickupText,
                dropName: dropText,
                pickupLat,
                pickupLng,
                dropLat,
                dropLng,
                vehicleType: requestedVehicleType,
                searchRadius: currentSearchRadiusMeters,
                mode,
                fareEstimate: {
                    fare: estFare,
                    distance_km: estDistanceKm,
                    vehicle_type: requestedVehicleType
                },
                activatesAt,
                dropFullAddress
            })
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
            throw new Error(data.error || "Could not register pending request.");
        }

        activePendingRequestId = data.requestId;
        activePendingRequestData = data.pendingRequest || {
            requestId: data.requestId,
            mode,
            status: "pending",
            activatesAt,
            expiresAt: data.expiresAt,
            vehicleType: requestedVehicleType,
            fare: estFare,
            distanceKm: estDistanceKm,
            pickup: { name: pickupText, lat: pickupLat, lng: pickupLng },
            drop: { name: dropText, address: dropFullAddress, lat: dropLat, lng: dropLng }
        };

        // Clean any rideId query param from URL
        try {
            const url = new URL(window.location.href);
            if (url.searchParams.has('rideId')) {
                url.searchParams.delete('rideId');
                history.replaceState({}, '', url.toString());
            }
        } catch (_) {}

        hideNoDriverOptions();
        stopSearchStateUi();
        setPassengerDestinationLocked(true, dropText, pickupText);
        setPassengerServiceLocked(true, {
            id: requestedVehicleType,
            vehicle_type: requestedVehicleType,
            fare: estFare,
            distance_km: estDistanceKm
        });

        const isImmediateDriver = Boolean(data.driverAvailableImmediately && mode !== "schedule");
        showPendingActiveCard(mode, activatesAt, null, data.expiresAt, {
            driverAvailable: isImmediateDriver
        });
        listenToPendingRequestUpdates(data.requestId);

        const pendingCardEl = document.getElementById('pending-active-card');
        if (pendingCardEl) {
            setTimeout(() => {
                try {
                    pendingCardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                } catch (_) {}
            }, 100);
        }

        // Safely ensure old live ride doc is closed without touching the newly created pending request
        if (oldRideId) {
            cancelActiveRideSilently(oldRideId, { keepPendingRequest: true });
        }

        if (isImmediateDriver) {
            await showAlert(t('services.drivers_available_now', "A driver is available right now! Tap 'Yes, start the search' to find a driver."));
        } else {
            await showAlert(
                mode === "schedule"
                    ? t('services.ride_scheduled_alert', "Ride scheduled! We'll auto-search for nearby drivers when your time arrives.")
                    : t('services.queue_joined_alert', "You're in queue! We'll notify you the moment an approved driver becomes free.")
            );
        }
    } catch (e) {
        console.error("Pending request error:", e);
        await showAlert(e.message || t('services.save_pending_failed', "Could not save pending request."));
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

function showPendingActiveCard(mode = "notify_only", activatesAt = null, createdAt = null, expiresAt = null, options = {}) {
    const pendingCard = document.getElementById('pending-active-card');
    const badgeLabel = document.getElementById('pending-mode-badge-label');
    const expiresEl = document.getElementById('pending-expires-in');
    const titleEl = document.getElementById('pending-mode-title');
    const descEl = document.getElementById('pending-mode-desc');
    const requestBtn = document.getElementById('request-ride-btn');
    const cancelBtn = document.getElementById('cancel-ride-request-btn');
    const searchCard = document.getElementById('engaging-search-card');
    const noDriverShell = document.getElementById('no-driver-options-shell');
    const availablePrompt = document.getElementById('pending-driver-available-prompt');
    const timeoutPrompt = document.getElementById('pending-schedule-timeout-prompt');
    const rebookBtnText = document.getElementById('pending-rebook-btn-text');

    if (!pendingCard) return;

    if (requestBtn) requestBtn.classList.add('d-none');
    if (searchCard) searchCard.classList.add('d-none');
    if (noDriverShell) noDriverShell.classList.add('d-none');
    if (cancelBtn) cancelBtn.classList.remove('d-none');
    if (rebookBtnText) rebookBtnText.innerText = t('services.yes_start_search', "Yes, start the search.");

    const isSchedule = mode === "schedule";
    if (badgeLabel) {
        badgeLabel.innerText = isSchedule
            ? t('services.scheduled_ride_active', "Scheduled Ride Active")
            : t('services.pending_queue_active', "Notify Alert Active");
    }

    const scheduleShortcutBtn = document.getElementById('availability-schedule-shortcut');
    if (scheduleShortcutBtn) {
        scheduleShortcutBtn.classList.add('d-none');
        scheduleShortcutBtn.disabled = true;
        scheduleShortcutBtn.setAttribute('aria-disabled', 'true');
    }

    const formatCountdown = (remainingMs) => {
        if (remainingMs <= 0) return t('services.expired', 'Expired');
        const totalSec = Math.floor(remainingMs / 1000);
        const hours = Math.floor(totalSec / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        const secs = totalSec % 60;
        if (hours > 0) {
            return `${hours}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
        }
        if (mins > 0) {
            return `${mins}m ${String(secs).padStart(2, '0')}s`;
        }
        return `${secs}s`;
    };

    const updateExpiryDisplay = () => {
        if (!expiresEl) return;
        const nowMs = Date.now();
        const activatesMs = isSchedule && activatesAt ? getTimestampMs(activatesAt) : 0;

        // For scheduled rides before their scheduled time, count down directly to the scheduled time
        // (not the backend's +2 hour post-schedule expiry window).
        if (isSchedule && activatesMs > nowMs) {
            const remToStartMs = Math.max(0, activatesMs - nowMs);
            expiresEl.innerHTML = `${t('services.starts_in_prefix', 'Starts in')} <strong class="pending-min-highlight">${formatCountdown(remToStartMs)}</strong>`;
            return;
        }

        let expireMs = 0;
        if (expiresAt) {
            expireMs = getTimestampMs(expiresAt);
        } else if (createdAt) {
            const createdMs = getTimestampMs(createdAt);
            expireMs = createdMs + (30 * 60 * 1000);
        } else if (activatesMs) {
            expireMs = activatesMs + (120 * 60 * 1000);
        } else {
            expireMs = nowMs + (25 * 60 * 1000);
        }
        const remainingMs = Math.max(0, expireMs - nowMs);
        if (remainingMs <= 0) {
            expiresEl.innerHTML = `<strong class="pending-min-highlight">${t('services.expired', 'Expired')}</strong>`;
            return;
        }
        expiresEl.innerHTML = `${t('services.expires_in_prefix', 'Expires in')} <strong class="pending-min-highlight">${formatCountdown(remainingMs)}</strong>`;
    };
    updateExpiryDisplay();

    if (window._pendingExpiryCountdownInterval) {
        clearInterval(window._pendingExpiryCountdownInterval);
    }
    window._pendingExpiryCountdownInterval = setInterval(() => {
        if (!activePendingRequestId || pendingCard.classList.contains('d-none')) {
            clearInterval(window._pendingExpiryCountdownInterval);
            window._pendingExpiryCountdownInterval = null;
            return;
        }
        updateExpiryDisplay();
    }, 1000);

    if (options.scheduleTimeout) {
        if (titleEl) titleEl.innerText = "No Driver Found Near Scheduled Time";
        if (descEl) descEl.innerText = "No driver was found within 10 minutes of your scheduled time. Would you like to update the time by 15 minutes or cancel?";
        if (timeoutPrompt) timeoutPrompt.classList.remove('d-none');
        if (availablePrompt) availablePrompt.classList.add('d-none');
    } else if (options.driverAvailable) {
        if (titleEl) titleEl.innerText = t('services.drivers_available_title', "Drivers are available!");
        if (descEl) descEl.innerText = t('services.drivers_available_sub', "Some drivers are now available for your ride. Would you like to start the searching again?");
        if (availablePrompt) availablePrompt.classList.remove('d-none');
        if (timeoutPrompt) timeoutPrompt.classList.add('d-none');
    } else {
        if (isSchedule && activatesAt) {
            const parsedDt = parseDateValue(activatesAt);
            const timeStr = parsedDt ? parsedDt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }) : "";
            if (titleEl) titleEl.innerText = timeStr ? `${t('services.scheduled_for', 'Scheduled for')} ${timeStr}` : t('services.scheduled_ride', "Scheduled Ride");
            if (descEl) descEl.innerText = t('services.scheduled_ride_search_desc', "We'll check for available drivers starting at your scheduled time.");
        } else {
            if (titleEl) titleEl.innerText = t('services.looking_for_drivers', "Looking for available drivers...");
            if (descEl) descEl.innerText = t('services.monitoring_drivers_desc', "We are actively monitoring for newly available drivers in your pickup area.");
        }
        if (availablePrompt) availablePrompt.classList.add('d-none');
        if (timeoutPrompt) timeoutPrompt.classList.add('d-none');
    }

    pendingCard.classList.remove('d-none');
}

async function cancelPendingRideRequest() {
    if (!activePendingRequestId) {
        resetPassengerBookingUi({ preserveSelections: false });
        return;
    }
    const confirmed = await showConfirm(
        t('services.cancel_waiting_confirm', "Cancel your waiting ride request?"),
        {
            okText: t('services.yes_cancel', "Yes, cancel"),
            cancelText: t('services.keep_waiting', "Keep waiting")
        }
    );
    if (!confirmed) return;

    window.LiphtUpLoading?.showPageLoader?.(t('common.cancelling', "Cancelling..."));

    const reqId = activePendingRequestId;
    activePendingRequestId = null;
    activePendingRequestData = null;
    if (activePendingRequestListener) {
        activePendingRequestListener();
        activePendingRequestListener = null;
    }
    if (window.pendingActivationPollTimer) {
        clearInterval(window.pendingActivationPollTimer);
        window.pendingActivationPollTimer = null;
    }
    if (window._pendingExpiryCountdownInterval) {
        clearInterval(window._pendingExpiryCountdownInterval);
        window._pendingExpiryCountdownInterval = null;
    }

    const oldRideId = currentPassengerRideId || window._currentActiveRideId;
    if (oldRideId) {
        currentPassengerRideId = null;
        currentPassengerRideData = null;
        window._currentActiveRideId = null;
        cancelActiveRideSilently(oldRideId, { keepPendingRequest: false });
    }

    const pendingCard = document.getElementById('pending-active-card');
    if (pendingCard) pendingCard.classList.add('d-none');

    try {
        await authFetch(`/api/rides/pending-request/${encodeURIComponent(reqId)}/cancel`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ reason: "cancelled_by_passenger" })
        }).catch((err) => console.warn("Background pending cancel fetch exception:", err));
    } catch (e) {
        console.warn("Cancel pending request warning:", e);
    } finally {
        await showAlert(t('services.waiting_request_cancelled', "Waiting request cancelled."));
        window.location.reload();
    }
}

function parseDateValue(val) {
    if (!val) return null;
    if (typeof val.toDate === 'function') return val.toDate();
    if (typeof val.seconds === 'number') return new Date(val.seconds * 1000);
    if (typeof val._seconds === 'number') return new Date(val._seconds * 1000);
    if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
    const parsed = new Date(val);
    return isNaN(parsed.getTime()) ? null : parsed;
}

async function cancelActiveRideSilently(rideId, options = {}) {
    if (!rideId) return;
    if (activeRideListener) {
        activeRideListener();
        activeRideListener = null;
    }
    const keepPendingRequest = Boolean(options.keepPendingRequest);
    const reason = options.reason || (keepPendingRequest ? "switched_to_pending_request" : "cancelled_by_passenger");
    try {
        await authFetch(`/api/rides/${encodeURIComponent(rideId)}/cancel`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                reason,
                keepPendingRequest
            })
        });
    } catch (e) {
        console.warn("Silent ride cancellation failed:", e);
    }
}


function applyServiceBookingDraft() {
    if (!currentUser || currentUser.role !== "passenger") return false;

    const rawDraft = sessionStorage.getItem("liphtup_service_booking_draft");
    if (!rawDraft) return false;

    try {
        const draft = JSON.parse(rawDraft);
        if (!draft?.drop || Date.now() - Number(draft.createdAt || 0) > 10 * 60 * 1000) {
            sessionStorage.removeItem("liphtup_service_booking_draft");
            return false;
        }

        const pickupInput = document.getElementById('pickup-input');
        const dropInput = document.getElementById('drop-input');

        if (pickupInput && draft.pickup && !pickupInput.value) {
            pickupInput.value = draft.pickup;
        }

        if (dropInput) {
            dropInput.value = draft.drop;
            dropInput.dispatchEvent(new Event('input', { bubbles: true }));
            sessionStorage.removeItem("liphtup_service_booking_draft");
            return true;
        }
    } catch (error) {
        console.warn("Could not apply Services booking draft:", error);
        sessionStorage.removeItem("liphtup_service_booking_draft");
    }

    return false;
}

function calculateDispatchDistanceKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function isDriverRecentlyConnected(driver) {
    if (driver.desiredAvailability === "offline" || driver.driverAvailability === "offline" || driver.isConnected === false) return false;
    const lastLocationAt = getTimestampMs(driver.lastLocationAt || driver.lastSeenAt || driver.updatedAt);
    if (!lastLocationAt) return false;
    return Date.now() - lastLocationAt <= DRIVER_LOCATION_VISIBLE_MS;
}

function getTimestampMs(value) {
    if (!value) return 0;
    if (typeof value.toMillis === "function") return value.toMillis();
    if (typeof value.seconds === "number") return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1000000);
    if (typeof value._seconds === "number") return value._seconds * 1000 + Math.floor((value._nanoseconds || 0) / 1000000);
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value > 1e11 ? value : value * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function inferVehicleTypeFromProfile(driver) {
    const vType = String(driver.vehicle_type || driver.vehicleType || "").trim().toLowerCase();
    if (vType === "auto" || vType === "bike") return vType;

    const text = [
        driver.vehicle_type,
        driver.vehicleType,
        driver.vehicle_model,
        driver.vehicleModel,
        driver.vehicleName
    ].filter(Boolean).join(" ").toLowerCase();

    if (text.includes("auto") || text.includes("rickshaw") || text.includes("tuk") || text.includes("3w")) return "auto";
    return "bike";
}

function driverMatchesRequestedVehicle(driver, requestedVehicleType) {
    if (!requestedVehicleType || requestedVehicleType === "any") return true;
    const driverVehicleType = inferVehicleTypeFromProfile(driver);
    return driverVehicleType === requestedVehicleType;
}

function getVehicleMatchRank(driver, requestedVehicleType) {
    if (!requestedVehicleType) return 0;
    const driverVehicleType = inferVehicleTypeFromProfile(driver);
    if (driverVehicleType === requestedVehicleType) return 0;
    return driverVehicleType ? 2 : 1;
}

async function fetchNearestAvailableDrivers(pickupLat, pickupLng, excludedDriverIds = [], requestedVehicleType = "") {
    if (!Number.isFinite(Number(pickupLat)) || !Number.isFinite(Number(pickupLng))) {
        return [];
    }

    const excludedSet = new Set(excludedDriverIds.filter(Boolean));
    const driversQuery = query(collection(db, "driverMapPresence"), where("driverAvailability", "==", "searching"));
    const driversSnap = await getDocs(driversQuery);

    return driversSnap.docs
        .map((driverDoc) => ({ id: driverDoc.id, ...driverDoc.data() }))
        .filter((driver) => {
            const location = driver.driverLocation || {};
            const isApproved = driver.verificationStatus === "approved" || driver.verification_status === "approved" || driver.status === "approved" || !driver.verificationStatus;
            return isApproved
                && isDriverRecentlyConnected(driver)
                && driverMatchesRequestedVehicle(driver, requestedVehicleType)
                && !excludedSet.has(driver.uid || driver.id)
                && Number.isFinite(Number(location.lat))
                && Number.isFinite(Number(location.lng));
        })
        .map((driver) => ({
            ...driver,
            vehicleMatchRank: getVehicleMatchRank(driver, requestedVehicleType),
            dispatchDistanceKm: calculateDispatchDistanceKm(
                Number(pickupLat),
                Number(pickupLng),
                Number(driver.driverLocation.lat),
                Number(driver.driverLocation.lng)
            )
        }))
        .sort((a, b) => a.vehicleMatchRank - b.vehicleMatchRank || a.dispatchDistanceKm - b.dispatchDistanceKm);
}

async function buildInitialDispatchState(pickupLat, pickupLng, requestedVehicleType = "") {
    const nearestDrivers = await fetchNearestAvailableDrivers(pickupLat, pickupLng, [], requestedVehicleType);
    const firstBatch = nearestDrivers.slice(0, DISPATCH_BATCH_SIZE);
    const firstBatchIds = firstBatch.map((driver) => driver.uid || driver.id);

    return {
        eligible_driver_ids: firstBatchIds,
        notified_driver_ids: firstBatchIds,
        rejected_driver_ids: [],
        dispatch_batch_size: DISPATCH_BATCH_SIZE,
        dispatch_timeout_ms: DISPATCH_TIMEOUT_MS,
        dispatch_total_candidates: nearestDrivers.length,
        dispatch_round: firstBatchIds.length ? 1 : 0,
        search_status: firstBatchIds.length ? "searching_nearby_drivers" : "no_available_drivers",
        last_dispatch_at: serverTimestamp()
    };
}

async function notifyRideDrivers(rideId, driverIds = []) {
    const uniqueDriverIds = [...new Set(driverIds.filter(Boolean))];
    if (!rideId || !uniqueDriverIds.length) return;
    if (currentPassengerRideId && currentPassengerRideId !== rideId) return;
    if (currentPassengerRideData?.status && currentPassengerRideData.status !== "pending") return;

    try {
        const response = await authFetch("/api/notify-ride-request", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ rideId, driverIds: uniqueDriverIds })
        });

        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            console.warn("Ride push notification request failed:", data.error || response.status);
        }
    } catch (error) {
        console.warn("Ride push notification request failed:", error);
    }
}

function clearDispatchExpansionTimer() {
    if (activeDispatchExpansionTimer) {
        clearTimeout(activeDispatchExpansionTimer);
        activeDispatchExpansionTimer = null;
    }
    if (activeSearchTimeoutTimer) {
        clearTimeout(activeSearchTimeoutTimer);
        activeSearchTimeoutTimer = null;
    }
}

function getRideSearchStartTime(rideId, ride = {}) {
    const key = `liphtup_ride_search_start_${rideId}`;
    const stored = sessionStorage.getItem(key);
    if (stored) return Number(stored);

    const createdTime = Date.parse(ride.created_at || "") || Date.now();
    sessionStorage.setItem(key, String(createdTime));
    return createdTime;
}

function handleSearchTimeout(rideId) {
    clearDispatchExpansionTimer();
    stopSearchStateUi();
    showNoDriverOptions();
}

function scheduleDispatchExpansion(rideId, ride = {}) {
    if (!currentUser || currentUser.role !== "passenger" || ride.status !== "pending") return;
    if (currentPassengerRideId && currentPassengerRideId !== rideId) return;

    clearDispatchExpansionTimer();

    const startTime = getRideSearchStartTime(rideId, ride);
    const elapsed = Date.now() - startTime;
    const remainingMs = MAX_SEARCH_DURATION_MS - elapsed;

    if (remainingMs <= 0 || elapsed >= MAX_SEARCH_DURATION_MS || ((ride.search_status === "no_more_available_drivers" || ride.search_status === "no_available_drivers") && elapsed >= 45000)) {
        handleSearchTimeout(rideId);
        return;
    }

    // Schedule overall timeout stop
    activeSearchTimeoutTimer = setTimeout(() => {
        handleSearchTimeout(rideId);
    }, remainingMs);

    // Schedule periodic dispatch expansion (every 10-12s)
    const nextExpansionInterval = Math.max(8000, Math.min(ride.dispatch_timeout_ms || 12000, 12000, remainingMs));
    activeDispatchExpansionTimer = setTimeout(() => {
        expandRideDispatch(rideId);
    }, nextExpansionInterval);
}

async function expandRideDispatch(rideId) {
    if (!currentUser || currentUser.role !== "passenger") return;
    if (!rideId || (currentPassengerRideId && currentPassengerRideId !== rideId)) {
        clearDispatchExpansionTimer();
        return;
    }
    if (currentPassengerRideData?.status && currentPassengerRideData.status !== "pending") {
        clearDispatchExpansionTimer();
        return;
    }

    try {
        const response = await authFetch(`/api/rides/${encodeURIComponent(rideId)}/dispatch`, {
            method: "POST"
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.error || "Could not expand the driver search.");

        if (currentPassengerRideId !== rideId || currentPassengerRideData?.status !== "pending") {
            clearDispatchExpansionTimer();
            return;
        }

        const reqBtn = document.getElementById('request-ride-btn');
        if (reqBtn && currentPassengerRideId === rideId && currentPassengerRideData?.status === "pending") {
            const startTime = getRideSearchStartTime(rideId, currentPassengerRideData || {});
            const elapsed = Date.now() - startTime;
            if (elapsed >= MAX_SEARCH_DURATION_MS || ((data.searchStatus === "no_more_available_drivers" || data.searchStatus === "no_available_drivers") && elapsed >= 45000)) {
                handleSearchTimeout(rideId);
            } else {
                delete reqBtn.dataset.state;
                reqBtn.disabled = true;
                reqBtn.innerHTML = "Searching nearby drivers...";
                reqBtn.className = "btn btn-warning w-100 fw-bold py-2 text-dark";
                scheduleDispatchExpansion(rideId, currentPassengerRideData || { dispatch_timeout_ms: 12000 });
            }
        }
        return data;
    } catch (error) {
        console.warn("Ride dispatch expansion skipped or ended:", error.message || error);
    }
}

function resetPassengerRequestButtonForActiveRide(status) {
    const requestBtn = document.getElementById('request-ride-btn');

    const buttonState = {
        pending: {
            text: "Waiting for a driver to accept...",
            className: "btn btn-warning w-100 fw-bold py-2 text-dark"
        },
        accepted: {
            text: "Driver accepted. On the way to pickup.",
            className: "btn btn-success w-100 fw-bold py-2"
        },
        arrived: {
            text: "Driver arrived at pickup.",
            className: "btn btn-info w-100 fw-bold py-2 text-dark"
        },
        started: {
            text: "Trip started. Enjoy your ride.",
            className: "btn btn-primary w-100 fw-bold py-2"
        },
        en_route: {
            text: "🚗 Trip in Progress! Enjoy your ride.",
            className: "btn btn-primary w-100 fw-bold py-2"
        }
    }[status] || {
        text: "Ride in progress...",
        className: "btn btn-secondary w-100 fw-bold py-2"
    };

    requestBtn.innerHTML = buttonState.text;
    requestBtn.className = buttonState.className;
    requestBtn.disabled = true;
}

function getRideHistoryAddress(ride = {}, kind = "pickup") {
    const fallback = kind === "pickup" ? "Pickup not recorded" : "Drop not recorded";
    const candidates = kind === "pickup"
        ? [ride.pickup_display_address, ride.pickup_formatted_address, ride.pickup_landmark, ride.pickup_name]
        : [ride.drop_display_address, ride.drop_formatted_address, ride.drop_full_address, ride.drop_landmark, ride.drop_name];
    return candidates.map(cleanAddressPart).find(Boolean) || fallback;
}

// ==========================================
// 1. ROLE-BASED APPLICATION ROUTER
// ==========================================
window.addEventListener('user-session-ready', (e) => {
    currentUser = e.detail;
    console.log(`Session validated. Routing profile role: ${currentUser.role}`);

    if (window.LiphtUpNative && typeof window.LiphtUpNative.setUserRole === 'function') {
        window.LiphtUpNative.setUserRole(currentUser.role || "");
    }

    const isCurrent = window.isCurrentPage || ((p) => window.location.pathname.includes(p));
    const isDriverPage = isCurrent('driver.html') || isCurrent('driver-service.html');
    const isHistoryPage = isCurrent('history.html');
    const isProfilePage = isCurrent('profile.html');
    const isLoginPage = isCurrent('login.html');

    if (currentUser.role === "driver") {
        if (!isDriverPage && !isHistoryPage && !isProfilePage && !isLoginPage) {
            window.location.replace("/driver.html");
        }
        return;
    }

    if (isDriverPage) {
        window.location.replace("/index.html");
        return;
    }

    // User is a passenger; map initializations happen through map.js automatically
    console.log("Passenger architecture mapped via map.js pipeline context.");

    // Register push notifications for passenger wallet credits & ride updates
    registerForPush().then(result => {
        if (result.ok && result.token) {
            sendTokenToBackend(result.token).catch(() => {});
        }
    }).catch(() => {});

    if (!hasPassengerLifecycleSurface()) {
        return;
    }

    restorePassengerActiveRide().then((restoredActiveRide) => {
        if (restoredActiveRide) return;
        window.addEventListener('map-engine-ready', applyServiceBookingDraft, { once: true });
        setTimeout(applyServiceBookingDraft, 1200);
    });
});

async function restorePassengerActiveRide() {
    if (!currentUser || currentUser.role !== "passenger") return false;
    if (activePendingRequestId) return true;

    try {
        const urlParams = new URLSearchParams(window.location.search);
        let requestedRideId = (urlParams.get("rideId") || "").trim();
        let activeRideDoc = null;

        if (requestedRideId) {
            try {
                const directDoc = await getDoc(doc(db, "rides", requestedRideId));
                if (directDoc.exists()) {
                    const dData = directDoc.data();
                    if (dData.passenger_id === currentUser.uid) {
                        if (ACTIVE_RIDE_STATUSES.includes(dData.status)) {
                            activeRideDoc = directDoc;
                        } else if (["cancelled", "cancelled_by_passenger", "cancelled_by_driver"].includes(dData.status)) {
                            handlePassengerRideCancelled({ ...dData, id: directDoc.id, rideId: directDoc.id });
                            return true;
                        }
                    }
                }
            } catch (err) {
                console.warn("Direct fetch of requested passenger ride failed:", err);
            }
        }

        if (!activeRideDoc) {
            const activeRideQuery = query(
                collection(db, "rides"),
                where("passenger_id", "==", currentUser.uid),
                where("status", "in", ACTIVE_RIDE_STATUSES)
            );

            const activeRideSnap = await getDocs(activeRideQuery);
            if (!activeRideSnap.empty) {
                // Prefer an accepted/ongoing ride over an unaccepted pending ride
                const ongoingDoc = activeRideSnap.docs.find((d) =>
                    ["accepted", "arrived", "started", "en_route"].includes(d.data()?.status)
                );
                activeRideDoc = ongoingDoc || activeRideSnap.docs[0];
            }
        }

        const candidateRide = activeRideDoc ? { ...activeRideDoc.data(), id: activeRideDoc.id, rideId: activeRideDoc.id } : null;
        const isAcceptedOrOngoing = Boolean(
            candidateRide && ["accepted", "arrived", "started", "en_route"].includes(candidateRide.status)
        );

        // If there is no accepted/ongoing ride yet, check if the passenger has an active pending/scheduled/notify request
        if (!isAcceptedOrOngoing) {
            const restoredPending = await checkActivePendingRequestOnLoad();
            if (restoredPending) {
                return true;
            }
        }

        if (!activeRideDoc || !candidateRide) {
            return false;
        }

        const activeRide = candidateRide;
        currentPassengerRideId = activeRideDoc.id;
        window._currentActiveRideId = activeRideDoc.id;
        currentPassengerRideData = activeRide;

        console.log(`Restoring passenger active ride: ${activeRideDoc.id}`);
        showPassengerCancelButton(activeRideDoc.id);
        setPassengerDestinationLocked(true, activeRide.drop_name || "", activeRide.pickup_name || "");
        setPassengerServiceLocked(true, activeRide);

        if (isAcceptedOrOngoing) {
            showTripProgressPanel(activeRide);
        }

        if (activeRide.fare) {
            const fareAmountEl = document.getElementById('fare-amount');
            if (fareAmountEl) fareAmountEl.innerText = `₹${activeRide.fare}`;
            const availPriceEl = document.getElementById('availability-price-amount');
            if (availPriceEl) availPriceEl.innerText = `₹${activeRide.fare}`;
            const availWrapper = document.getElementById('availability-card-wrapper');
            if (availWrapper && !isAcceptedOrOngoing) availWrapper.classList.remove('d-none');
        }

        resetPassengerRequestButtonForActiveRide(activeRide.status);
        listenToRideStatusUpdates(activeRideDoc.id);

        dispatchPassengerDriverLocation(activeRide);

        return true;
    } catch (error) {
        console.error("Passenger active ride restore failed:", error);
        return false;
    }
}

// ==========================================
// 2. PASSENGER ENGINE: SUBMIT REQUESTS
// ==========================================
async function createRideThroughBackend(payload) {
    const response = await authFetch("/api/rides", {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
        const error = new Error(data.error || "Could not create this ride request.");
        error.backendUnavailable = [404, 405, 502, 503].includes(response.status);
        throw error;
    }
    return data;
}

const requestRideButton = document.getElementById('request-ride-btn');
if (requestRideButton) {
requestRideButton.addEventListener('click', async () => {
    if (!currentUser) return;

    const requestBtn = document.getElementById('request-ride-btn');
    if (requestBtn && (requestBtn.dataset.state === "no_drivers" || requestBtn.dataset.state === "retry_search")) {
        const rideId = currentPassengerRideId;
        if (!rideId) {
            resetPassengerBookingUi();
            return;
        }
        passengerSearchStartTimes[rideId] = Date.now();
        delete requestBtn.dataset.state;
        requestBtn.disabled = true;
        requestBtn.innerHTML = "Searching nearby drivers...";
        requestBtn.className = "btn btn-warning w-100 fw-bold py-2 text-dark";
        showPassengerCancelButton(rideId);

        try {
            await expandRideDispatch(rideId);
            scheduleDispatchExpansion(rideId, currentPassengerRideData || {});
        } catch (e) {
            console.error("Retry dispatch error:", e);
            handleSearchTimeout(rideId);
        }
        return;
    }

    const pickupText = document.getElementById('pickup-input').value;
    const dropText = document.getElementById('drop-input').value;
    const fareQuote = window.latestFareQuote || {};
    const requestedVehicleType = window.selectedRideService?.id || "";
    const rideRequestedAt = new Date();
    const service = getServiceFarePolicy(requestedVehicleType, rideRequestedAt);
    const fareAmount = calculateServiceFare(requestedVehicleType, fareQuote.distance_km, rideRequestedAt);

    const hasValidRoute = Number.isFinite(Number(fareQuote.pickup_lat))
        && Number.isFinite(Number(fareQuote.pickup_lng))
        && Number.isFinite(Number(fareQuote.drop_lat))
        && Number.isFinite(Number(fareQuote.drop_lng));

    if (!dropText || !service || !hasValidRoute || !Number.isFinite(fareAmount) || fareAmount <= 0) {
        await showAlert("Please select a destination and choose Bike or Auto before confirming your ride.");
        return;
    }

    // Double-Booking Protection Check
    try {
        const activeRideQuery = query(
            collection(db, "rides"),
            where("passenger_id", "==", currentUser.uid),
            where("status", "in", ACTIVE_RIDE_STATUSES)
        );

        const activeRideSnap = await getDocs(activeRideQuery); 
        if (!activeRideSnap.empty) {
            await showAlert("You already have an active ride request or an ongoing trip!");
            return; 
        }
    } catch (queryError) {
        console.error("Active ride validation failed:", queryError);
        await showAlert("Network synchronization error. Please try again.");
        return;
    }

    const isShareRide = requestedVehicleType === "share";
    if (isShareRide) {
        const confirmed = await showConfirm(
            t('services.share_passenger_modal_notice', "Shared Ride: The driver may pick up other passengers along the way or from nearby areas. This may add a little extra time to your journey."),
            { okText: t('common.confirm', "Confirm"), cancelText: t('common.cancel', "Cancel") }
        );
        if (!confirmed) {
            return;
        }
    }

    // UI updates only happen if the user has no active bookings
    setPassengerDestinationLocked(true, dropText, pickupText);
    setPassengerServiceLocked(true, {
        ...service,
        vehicle_type: requestedVehicleType,
        fare: fareAmount,
        distance_km: fareQuote.distance_km
    });
    startSearchStateUi(35);

    try {
        const requestPayload = {
            pickupName: pickupText,
            dropName: dropText,
            pickupLat: Number(fareQuote.pickup_lat),
            pickupLng: Number(fareQuote.pickup_lng),
            dropLat: Number(fareQuote.drop_lat),
            dropLng: Number(fareQuote.drop_lng),
            vehicleType: requestedVehicleType,
            dropFullAddress: fareQuote.drop_full_address || "",
            dropSource: fareQuote.drop_source || "",
            dropProvider: fareQuote.drop_provider || fareQuote.drop_source || "",
            dropPlaceId: fareQuote.drop_place_id || "",
            dropEloc: fareQuote.drop_eloc || "",
            dropTypeHint: fareQuote.drop_type_hint || ""
        };
        const backendRide = await createRideThroughBackend(requestPayload);
        currentPassengerRideId = backendRide.rideId;
        showPassengerCancelButton(backendRide.rideId);
        listenToRideStatusUpdates(backendRide.rideId);
        scheduleDispatchExpansion(backendRide.rideId, backendRide.ride || { dispatch_timeout_ms: 12000 });

    } catch (error) {
        console.error("Database Write Failure:", error);
        stopSearchStateUi();
        setPassengerDestinationLocked(false);
        setPassengerServiceLocked(false);
        requestBtn.innerHTML = 'Find Ride';
        requestBtn.className = "gy-btn gy-btn-primary w-100";
        requestBtn.disabled = false;
        requestBtn.classList.remove('d-none');
        await showAlert(error.message || "Could not create this ride request. Please try again.");
    }
});
}

function handlePassengerRideCancelled(ride) {
    const cancelledRideId = ride?.id || ride?.rideId || currentPassengerRideId || window._currentActiveRideId;
    if (activePendingRequestId || (cancelledRideId && cancelledRideId === window._ignoringCancelledRideId)) {
        return;
    }
    clearDispatchExpansionTimer();
    stopSearchStateUi();
    hideNoDriverOptions();
    hideTripProgressPanel();
    const driverHadAccepted = Boolean(ride?.driver_id) || ["accepted", "arrived", "started", "en_route", "cancelled_by_driver"].includes(ride?.status);
    resetPassengerBookingUi({ preserveSelections: driverHadAccepted });
    window.dispatchEvent(new CustomEvent('ride-completed-clear-map', {
        detail: { rideId: ride?.id || ride?.rideId || "" }
    }));
    if (typeof window.clearRouteAndDestination === 'function') {
        window.clearRouteAndDestination();
    }
    if (activeRideListener) {
        activeRideListener();
        activeRideListener = null;
    }
    if (ride?.status === "cancelled_by_driver") {
        if (cancelledRideId && cancelledRideId !== window._lastAlertedCancelledRideId) {
            window._lastAlertedCancelledRideId = cancelledRideId;
            const message = fareAdjustmentMessage(ride, t('services.driver_cancelled_modal', "Your driver has cancelled this ride. Please request a new ride."));
            showAlert(message);
        }
    }
    if (currentPassengerRideId === cancelledRideId || !cancelledRideId) {
        currentPassengerRideId = null;
    }
    if (window._currentActiveRideId === cancelledRideId || !cancelledRideId) {
        window._currentActiveRideId = null;
    }
}

function listenToRideStatusUpdates(rideId) {
    if (!rideId || typeof rideId !== 'string') return;
    if (activeRideListener) {
        activeRideListener();
        activeRideListener = null;
    }
    currentPassengerRideId = rideId;
    window._currentActiveRideId = rideId;
    const requestBtn = document.getElementById('request-ride-btn');
    showPassengerCancelButton(rideId);

    activeRideListener = onSnapshot(doc(db, "rides", rideId), (docSnap) => {
        if (!docSnap.exists()) return;
        const ride = { ...docSnap.data(), id: docSnap.id, rideId: docSnap.id };

        // If user has switched to an active pending request (Notify Me / Schedule),
        // ignore unaccepted/cancelled ride snapshots so they never wipe out #pending-active-card.
        const isAcceptedOrOngoing = ["accepted", "arrived", "started", "en_route"].includes(ride.status);
        if (activePendingRequestId && !isAcceptedOrOngoing && ride.status !== "completed") {
            return;
        }

        currentPassengerRideId = docSnap.id;
        window._currentActiveRideId = docSnap.id;
        currentPassengerRideData = ride;

        if (ACTIVE_RIDE_STATUSES.includes(ride.status)) {
            setPassengerDestinationLocked(true, ride.drop_name || "", ride.pickup_name || "");
            setPassengerServiceLocked(true, ride);
            
            if (isAcceptedOrOngoing || !activePendingRequestId) {
                const pendingCard = document.getElementById('pending-active-card');
                if (pendingCard) pendingCard.classList.add('d-none');
                activePendingRequestId = null;
                activePendingRequestData = null;
                if (activePendingRequestListener) {
                    activePendingRequestListener();
                    activePendingRequestListener = null;
                }
            }
        }

        if (["cancelled", "cancelled_by_passenger", "cancelled_by_driver"].includes(ride.status)) {
            handlePassengerRideCancelled(ride);
            return;
        }

        if (ride.status === "pending") {
            if (ride.redispatched) {
                hideTripProgressPanel();
                const searchCard = document.getElementById('engaging-search-card');
                if (searchCard && searchCard.classList.contains('d-none')) {
                    startSearchStateUi();
                }
                const searchSubline = document.getElementById('search-subline');
                if (searchSubline) {
                    searchSubline.innerText = t('services.driver_cancelled_retrying', "Previous driver cancelled. Finding another nearby driver…");
                }
            }
            showPassengerCancelButton(rideId);
            const startTime = getRideSearchStartTime(rideId, ride);
            const elapsed = Date.now() - startTime;

            if (elapsed >= MAX_SEARCH_DURATION_MS || ((ride.search_status === "no_available_drivers" || ride.search_status === "no_more_available_drivers") && elapsed >= 45000) || ride.search_status === "timeout") {
                handleSearchTimeout(rideId);
            } else {
                scheduleDispatchExpansion(rideId, ride);
            }
        } else if (ride.status === "timeout" || ride.status === "declined" || ride.status === "cancelled_no_driver") {
            handleSearchTimeout(rideId);
        } else if (ride.status === "accepted") {
            clearDispatchExpansionTimer();
            stopSearchStateUi();
            hideNoDriverOptions();
            showTripProgressPanel(ride);
            requestBtn.innerHTML = `Driver accepted. On the way to pickup.`;
            requestBtn.className = "btn btn-success w-100 fw-bold py-2";
            
            if (typeof window.clearRouteAndDestination === 'function') {
                window.clearRouteAndDestination();
            }
            dispatchPassengerDriverLocation(ride);
        } else if (ride.status === "arrived") {
            stopSearchStateUi();
            hideNoDriverOptions();
            showTripProgressPanel(ride);
            requestBtn.innerHTML = 'Driver arrived at pickup.';
            requestBtn.className = "btn btn-info w-100 fw-bold py-2 text-dark";

            if (typeof window.clearRouteAndDestination === 'function') {
                window.clearRouteAndDestination();
            }
            dispatchPassengerDriverLocation(ride);
        } else if (ride.status === "started") {
            showTripProgressPanel(ride);
            requestBtn.innerHTML = 'Trip started. Enjoy your ride.';
            requestBtn.className = "btn btn-primary w-100 fw-bold py-2";

            dispatchPassengerDriverLocation(ride);
            checkPassengerLocationInconsistencyInBackground(ride);
        } else if (ride.status === "en_route") {
            showTripProgressPanel(ride);
            requestBtn.innerHTML = '🚗 Trip in Progress! Enjoy your ride.';
            requestBtn.className = "btn btn-primary w-100 fw-bold py-2";

            dispatchPassengerDriverLocation(ride);
            checkPassengerLocationInconsistencyInBackground(ride);
        } else if (ride.status === "completed") {
            clearDispatchExpansionTimer();
            setPassengerDestinationLocked(false);
            setPassengerServiceLocked(false);
            requestBtn.innerHTML = '🎉 Trip Completed! Safe travels.';
            requestBtn.className = "btn btn-dark w-100 fw-bold py-2";
            hidePassengerVerificationPin();
            hidePassengerDriverCard();
            hidePassengerCancelButton();
            hideTripProgressPanel();
            
            window.dispatchEvent(new CustomEvent('ride-completed-clear-map'));
            
            // Present authoritative Fare Summary Modal first; when passenger closes it, smoothly open Feedback Modal
            showFareSummaryModal(rideId, ride, () => {
                try {
                    if (typeof triggerRideFeedback === 'function') {
                        triggerRideFeedback(rideId, ride);
                    } else if (window.LiphtUpFeedback?.schedulePrompt) {
                        window.LiphtUpFeedback.schedulePrompt(rideId, ride);
                    }
                } catch (fbErr) {
                    console.error('[feedback] Failed to schedule feedback prompt:', fbErr);
                }
            });
            
            if (activeRideListener) activeRideListener(); // Unsubscribe stream
        }

    }, (error) => {
        console.warn("Active ride listener error caught:", error);
    });
}

async function cancelRideByPassenger(rideId) {
    if (activePendingRequestId && (!currentPassengerRideId || rideId === activePendingRequestId)) {
        await cancelPendingRideRequest();
        return;
    }

    rideId = rideId || currentPassengerRideId || activePendingRequestId;
    if (!rideId) {
        resetPassengerBookingUi({ preserveSelections: false });
        await showAlert("Ride request cancelled.");
        return;
    }

    const status = currentPassengerRideData?.status || "";
    if (["started", "en_route"].includes(status) || currentPassengerRideData?.pinVerifiedAt) {
        await showAlert(
            t('services.cancel_after_pin_msg', "Please talk with your driver to cancel this ride. Please be aware that you may be charged the full fare."),
            { okText: t('services.okay_got_it', "Okay, got it!") }
        );
        return;
    }

    const cancelMessage = ["accepted", "arrived"].includes(status)
        ? t('services.cancel_driver_assigned_confirm', "Cancel this ride? Your driver will be notified immediately.")
        : t('services.cancel_searching_confirm', "Cancel searching for nearby drivers?");

    if (!(await showConfirm(cancelMessage, {
        okText: t('services.cancel_ride_btn', "Cancel ride"),
        cancelText: t('services.keep_ride_btn', "Keep ride")
    }))) return;

    window.LiphtUpLoading?.showPageLoader?.(t('services.cancelling_ride_request', "Cancelling ride request..."));

    const targetRideId = rideId;
    const pendingIdToCancel = activePendingRequestId;
    currentPassengerRideId = null;
    currentPassengerRideData = null;
    window._currentActiveRideId = null;
    activePendingRequestId = null;
    activePendingRequestData = null;
    clearDispatchExpansionTimer();
    if (activeRideListener) {
        activeRideListener();
        activeRideListener = null;
    }
    if (activePendingRequestListener) {
        activePendingRequestListener();
        activePendingRequestListener = null;
    }

    try {
        await authFetch(`/api/rides/${encodeURIComponent(targetRideId)}/cancel`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                reason: "cancelled_by_passenger",
                keepPendingRequest: false
            })
        }).catch((err) => console.warn("Background ride cancel fetch exception:", err));
        if (pendingIdToCancel && pendingIdToCancel !== targetRideId) {
            await authFetch(`/api/rides/pending-request/${encodeURIComponent(pendingIdToCancel)}/cancel`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ reason: "cancelled_by_passenger" })
            }).catch(() => {});
        }
    } catch (error) {
        console.warn("Failed to cancel ride silently:", error);
    } finally {
        await showAlert(t('services.ride_request_cancelled', "Ride request has been cancelled."));
        window.location.reload();
    }
}

async function reschedulePendingRequest15min() {
    if (!activePendingRequestId) return;
    window.LiphtUpLoading?.showPageLoader?.(t('services.updating_scheduled_time', "Updating scheduled time..."));
    try {
        const res = await authFetch(`/api/rides/pending-request/${encodeURIComponent(activePendingRequestId)}/reschedule-15min`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
            throw new Error(data.error || "Could not update scheduled time.");
        }

        const timeoutPrompt = document.getElementById('pending-schedule-timeout-prompt');
        if (timeoutPrompt) timeoutPrompt.classList.add('d-none');

        await showAlert("Scheduled time updated by +15 minutes!");
    } catch (e) {
        console.error("Reschedule 15min failed:", e);
        await showAlert(e.message || "Could not update scheduled time.");
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}


// ==========================================
// 4. GLOBAL UI EVENT LISTENERS
// ==========================================

addOptionalClickListener('pending-extend-15min-btn', () => reschedulePendingRequest15min());
addOptionalClickListener('pending-timeout-cancel-btn', () => cancelPendingRideRequest());

addOptionalClickListener('passenger-payment-close-btn', () => {
    document.getElementById('passenger-payment-view').classList.add('d-none');
});

addOptionalClickListener('close-passenger-payment-btn', () => {
    document.getElementById('passenger-payment-view').classList.add('d-none');
    window.location.reload(); 
});

addOptionalClickListener('passenger-history-btn', () => {
    window.location.href = '/history.html';
});

function bindShareListeners() {
    addOptionalClickListener('invite-friends-card', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        setInviteFriendsStatus("");
        inviteFriends();
    });

    addOptionalClickListener('invite-friends-btn', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        setInviteFriendsStatus("");
        inviteFriends();
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindShareListeners);
} else {
    bindShareListeners();
}

addOptionalClickListener('passenger-sos-btn', () => sendPassengerSos());
addOptionalClickListener('passenger-share-trip-btn', () => togglePassengerShareTrip());

const handleCancelRideAction = async () => {
    if (activePendingRequestId) {
        await cancelPendingRideRequest();
    } else if (currentPassengerRideId) {
        await cancelRideByPassenger(currentPassengerRideId);
    } else {
        resetPassengerBookingUi();
        await showAlert(t('services.ride_request_cancelled', "Ride request has been cancelled."));
    }
};
addOptionalClickListener('cancel-ride-request-btn', handleCancelRideAction);
addOptionalClickListener('search-cancel-ride-request-btn', handleCancelRideAction);

addOptionalClickListener('trip-wallet-modal-close-btn', () => closeModalById('trip-wallet-pay-modal'));
addOptionalClickListener('trip-modal-cancel-btn', () => closeModalById('trip-wallet-pay-modal'));
addOptionalClickListener('trip-wallet-modal-backdrop', () => closeModalById('trip-wallet-pay-modal'));

addOptionalClickListener('coupon-celebration-close-btn', () => closeModalById('passenger-coupon-celebration-modal'));
addOptionalClickListener('coupon-celebration-backdrop', () => closeModalById('passenger-coupon-celebration-modal'));
addOptionalClickListener('coupon-celebration-done-btn', () => closeModalById('passenger-coupon-celebration-modal'));

// Availability Card Info & Popover
addOptionalClickListener('availability-info-btn', () => {
    const popover = document.getElementById('estimated-price-popover');
    if (popover) popover.classList.toggle('d-none');
});
addOptionalClickListener('estimated-price-popover-close', () => {
    closeModalById('estimated-price-popover');
});
addOptionalClickListener('estimated-price-popover-backdrop', () => {
    closeModalById('estimated-price-popover');
});

addOptionalClickListener('availability-schedule-shortcut', () => {
    if (activePendingRequestId) return;
    openScheduleModal();
});

// Engaging Search State Early Tap-Out
addOptionalClickListener('search-tapout-btn', () => {
    showNoDriverOptions();
});

// Option 1: Try Again Modal
addOptionalClickListener('opt-try-again-btn', () => {
    openModalById('try-again-modal');
});
addOptionalClickListener('try-again-close-btn', () => closeModalById('try-again-modal'));
addOptionalClickListener('try-again-cancel-btn', () => closeModalById('try-again-modal'));
addOptionalClickListener('try-again-backdrop', () => closeModalById('try-again-modal'));
addOptionalClickListener('try-again-confirm-btn', () => {
    closeModalById('try-again-modal');
    handleTryAgainNow();
});

// Option 2: Schedule Ride Modal
addOptionalClickListener('opt-schedule-btn', () => openScheduleModal());
addOptionalClickListener('schedule-modal-close-btn', () => closeScheduleModal());
addOptionalClickListener('schedule-modal-cancel-btn', () => closeScheduleModal());
addOptionalClickListener('schedule-modal-backdrop', () => closeScheduleModal());
addOptionalClickListener('schedule-modal-confirm-btn', () => confirmScheduleRide());

// Option 3: Notify Me Modal
addOptionalClickListener('opt-notify-btn', () => {
    openModalById('notify-ride-modal');
});
addOptionalClickListener('notify-modal-close-btn', () => closeModalById('notify-ride-modal'));
addOptionalClickListener('notify-modal-cancel-btn', () => closeModalById('notify-ride-modal'));
addOptionalClickListener('notify-modal-backdrop', () => closeModalById('notify-ride-modal'));
addOptionalClickListener('notify-modal-confirm-btn', () => handleNotifyMeWhenAvailable());

// Option 4: Increase Search Radius Modal
addOptionalClickListener('opt-widen-radius-btn', () => handleIncreaseSearchRadius());
addOptionalClickListener('fare-disclosure-close-btn', () => closeModalById('fare-disclosure-modal'));
addOptionalClickListener('fare-disclosure-cancel-btn', () => closeModalById('fare-disclosure-modal'));
addOptionalClickListener('fare-disclosure-backdrop', () => closeModalById('fare-disclosure-modal'));
addOptionalClickListener('fare-disclosure-confirm-btn', () => proceedExpandedSearch());

// Escape key to dismiss any open modal
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Esc') {
        closeModalById('estimated-price-popover');
        closeModalById('try-again-modal');
        closeModalById('schedule-ride-modal');
        closeModalById('notify-ride-modal');
        closeModalById('fare-disclosure-modal');
    }
});

// Pending Request Cancel Button
addOptionalClickListener('pending-cancel-btn', () => {
    cancelPendingRideRequest();
});

// Pending Request Rebook Button when driver becomes available
addOptionalClickListener('pending-rebook-btn', () => {
    rebookPendingRequestToLiveRide();
});


// ==========================================
// Scroll to Proceed Guidance Controller
// ==========================================
let scrollHintTimer = null;

function hasUserScrolledToVehicleOptions() {
    const vehicleSection = document.getElementById('ride-service-options');
    if (!vehicleSection || vehicleSection.classList.contains('d-none')) return true;

    const rect = vehicleSection.getBoundingClientRect();
    const windowHeight = window.innerHeight || document.documentElement.clientHeight;
    return rect.top < (windowHeight * 0.7);
}

function startScrollHintTimer() {
    if (scrollHintTimer) clearTimeout(scrollHintTimer);

    scrollHintTimer = setTimeout(() => {
        const vehicleSection = document.getElementById('ride-service-options');
        if (vehicleSection && !vehicleSection.classList.contains('d-none') && !hasUserScrolledToVehicleOptions() && !currentPassengerRideId) {
            const btn = document.getElementById('scroll-to-proceed-btn');
            if (btn) btn.classList.remove('d-none');
        }
    }, 1000);
}

function hideScrollHintButton() {
    if (scrollHintTimer) {
        clearTimeout(scrollHintTimer);
        scrollHintTimer = null;
    }
    const btn = document.getElementById('scroll-to-proceed-btn');
    if (btn) btn.classList.add('d-none');
}

function handleUserScroll() {
    const vehicleSection = document.getElementById('ride-service-options');
    if (!vehicleSection || vehicleSection.classList.contains('d-none')) return;

    if (hasUserScrolledToVehicleOptions()) {
        hideScrollHintButton();
    } else if (scrollHintTimer) {
        clearTimeout(scrollHintTimer);
        scrollHintTimer = setTimeout(() => {
            if (vehicleSection && !vehicleSection.classList.contains('d-none') && !hasUserScrolledToVehicleOptions() && !currentPassengerRideId) {
                const btn = document.getElementById('scroll-to-proceed-btn');
                if (btn) btn.classList.remove('d-none');
            }
        }, 1500);
    }
}

function scrollToVehicleSection() {
    hideScrollHintButton();
    const vehicleSection = document.getElementById('ride-service-options');
    if (vehicleSection) {
        vehicleSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

addOptionalClickListener('scroll-to-proceed-btn', () => scrollToVehicleSection());
window.addEventListener('scroll', handleUserScroll, { passive: true });
window.addEventListener('fare-quote-updated', () => {
    startScrollHintTimer();
});
window.addEventListener('fare-quote-reset', () => {
    hideScrollHintButton();
});

// Check and restore active pending requests on session load
async function checkActivePendingRequestOnLoad() {
    try {
        const response = await authFetch("/api/rides/pending-request/active");
        const data = await response.json().catch(() => ({}));
        if (data.ok && data.hasActivePending && data.pendingRequest) {
            const pr = data.pendingRequest;
            activePendingRequestId = pr.requestId;
            activePendingRequestData = pr;

            const pickupName = pr.pickup?.name || "";
            const dropName = pr.drop?.name || "";
            const vehType = pr.vehicleType || "auto";
            const fareVal = Number(pr.fare || pr.fareEstimate?.fare || 0);
            const distKm = Number(pr.distanceKm || pr.fareEstimate?.distance_km || 0);

            setPassengerDestinationLocked(true, dropName, pickupName);
            setPassengerServiceLocked(true, {
                id: vehType,
                vehicle_type: vehType,
                fare: fareVal,
                distance_km: distKm
            });

            const isScheduledMode = pr.mode === "schedule";
            const actTimeMs = getTimestampMs(pr.activatesAt);
            const is10MinPast = isScheduledMode && actTimeMs > 0 && (Date.now() - actTimeMs >= 10 * 60 * 1000);
            const isTimeout = isScheduledMode && (pr.scheduleTimedOut === true || is10MinPast);
            const hasDriverAvailable = Boolean(pr.lastNotifiedAt && (!isScheduledMode || !actTimeMs || Date.now() >= actTimeMs));

            showPendingActiveCard(pr.mode, pr.activatesAt, pr.createdAt, pr.expiresAt, {
                driverAvailable: hasDriverAvailable,
                scheduleTimeout: Boolean(isTimeout && !hasDriverAvailable)
            });
            listenToPendingRequestUpdates(pr.requestId);
            return true;
        }
    } catch (e) {
        console.warn("Active pending check skipped:", e);
    }
    return false;
}

function listenToPendingRequestUpdates(requestId) {
    if (activePendingRequestListener) {
        activePendingRequestListener();
        activePendingRequestListener = null;
    }
    if (window.pendingActivationPollTimer) {
        clearInterval(window.pendingActivationPollTimer);
        window.pendingActivationPollTimer = null;
    }

    let lastKnownNotifiedAt = undefined;

    // Periodically trigger backend activation sweep every 10 seconds while active request is pending
    window.pendingActivationPollTimer = setInterval(async () => {
        if (!activePendingRequestId) {
            if (window.pendingActivationPollTimer) {
                clearInterval(window.pendingActivationPollTimer);
                window.pendingActivationPollTimer = null;
            }
            return;
        }
        try {
            await authFetch("/api/rides/scheduled/activate-due", {
                method: "POST"
            });
        } catch (e) {}
    }, 10000);

    activePendingRequestListener = onSnapshot(doc(db, "pendingRideRequests", requestId), (docSnap) => {
        if (!docSnap.exists()) return;
        const data = docSnap.data();
        activePendingRequestData = { ...data, requestId: docSnap.id };

        if (data.status === "matched_auto" || data.status === "matched") {
            const rideId = data.rideId;
            if (rideId) {
                const pendingCard = document.getElementById('pending-active-card');
                if (pendingCard) pendingCard.classList.add('d-none');
                
                if (window.pendingActivationPollTimer) {
                    clearInterval(window.pendingActivationPollTimer);
                    window.pendingActivationPollTimer = null;
                }
                if (window._pendingExpiryCountdownInterval) {
                    clearInterval(window._pendingExpiryCountdownInterval);
                    window._pendingExpiryCountdownInterval = null;
                }
                activePendingRequestId = null;
                activePendingRequestData = null;
                if (activePendingRequestListener) {
                    activePendingRequestListener();
                    activePendingRequestListener = null;
                }

                currentPassengerRideId = rideId;
                listenToRideStatusUpdates(rideId);
            }
        } else if (data.status === "dispatching") {
            // Keep #pending-active-card visible while offer is being dispatched to driver;
            // listenToRideStatusUpdates will only transition the UI once the driver accepts.
            const rideId = data.rideId;
            if (rideId && currentPassengerRideId !== rideId) {
                listenToRideStatusUpdates(rideId);
            }
        } else if (data.status === "cancelled" || data.status === "expired") {
            const pendingCard = document.getElementById('pending-active-card');
            if (pendingCard) pendingCard.classList.add('d-none');
            
            if (window.pendingActivationPollTimer) {
                clearInterval(window.pendingActivationPollTimer);
                window.pendingActivationPollTimer = null;
            }
            if (window._pendingExpiryCountdownInterval) {
                clearInterval(window._pendingExpiryCountdownInterval);
                window._pendingExpiryCountdownInterval = null;
            }
            activePendingRequestId = null;
            activePendingRequestData = null;
            if (activePendingRequestListener) {
                activePendingRequestListener();
                activePendingRequestListener = null;
            }
            
            if (data.status === "expired") {
                resetPassengerBookingUi({ preserveSelections: true });
                showAlert("Your waiting request has expired. No drivers became available in time.");
            }
        } else {
            const isScheduledMode = data.mode === "schedule";
            const actTimeMs = getTimestampMs(data.activatesAt);
            const is10MinPast = isScheduledMode && actTimeMs > 0 && (Date.now() - actTimeMs >= 10 * 60 * 1000);
            const isTimeout = isScheduledMode && (data.scheduleTimedOut === true || is10MinPast);
            const hasDriverAvailable = Boolean(
                data.lastNotifiedAt && (!isScheduledMode || !actTimeMs || Date.now() >= actTimeMs)
            );

            showPendingActiveCard(data.mode, data.activatesAt, data.createdAt, data.expiresAt, {
                driverAvailable: hasDriverAvailable,
                scheduleTimeout: Boolean(isTimeout && !hasDriverAvailable)
            });

            if (hasDriverAvailable) {
                const notifiedSec = data.lastNotifiedAt.seconds || data.lastNotifiedAt._seconds || data.lastNotifiedAt;
                const alertKey = `${requestId}_${notifiedSec}`;
                
                if (!window._shownPendingAlertKeys) {
                    window._shownPendingAlertKeys = new Set();
                }

                if (!window._shownPendingAlertKeys.has(alertKey)) {
                    window._shownPendingAlertKeys.add(alertKey);

                    if (navigator.vibrate) {
                        try { navigator.vibrate([200, 100, 200]); } catch (e) {}
                    }
                    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
                        try {
                            new Notification(isScheduledMode ? "Driver Available for Scheduled Ride" : "Driver Available Nearby", {
                                body: "A driver is available for your pickup. Tap to search now!",
                                icon: "/assets/icons/liphtup-icon-192.png"
                            });
                        } catch (e) {
                            navigator.serviceWorker?.ready?.then(reg => {
                                reg.showNotification(isScheduledMode ? "Driver Available for Scheduled Ride" : "Driver Available Nearby", {
                                    body: "A driver is available for your pickup. Tap to search now!",
                                    icon: "/assets/icons/liphtup-icon-192.png"
                                });
                            }).catch(() => {});
                        }
                    }
                    showAlert(isScheduledMode
                        ? t('services.drivers_available_scheduled', "Drivers are now available for your scheduled ride! Tap 'Yes, start the search' to confirm.")
                        : t('services.drivers_available_now', "Drivers are now available! Tap 'Yes, start the search' to find a driver."));
                }
                
                lastKnownNotifiedAt = notifiedSec;
            } else {
                lastKnownNotifiedAt = null;
            }
        }
    }, (error) => {
        console.warn("Active pending request listener error caught:", error);
    });
}

async function rebookPendingRequestToLiveRide() {
    if (!activePendingRequestId || !activePendingRequestData) return;

    window.LiphtUpLoading?.showPageLoader?.(t('services.starting_search', "Starting search..."));
    try {
        const reqId = activePendingRequestId;
        const data = activePendingRequestData;

        // 1. Unsubscribe listener to avoid snapshot updates during cancellation
        if (activePendingRequestListener) {
            activePendingRequestListener();
            activePendingRequestListener = null;
        }
        if (window.pendingActivationPollTimer) {
            clearInterval(window.pendingActivationPollTimer);
            window.pendingActivationPollTimer = null;
        }
        if (window._pendingExpiryCountdownInterval) {
            clearInterval(window._pendingExpiryCountdownInterval);
            window._pendingExpiryCountdownInterval = null;
        }

        // 2. Cancel the pending request on the backend silently
        await authFetch(`/api/rides/pending-request/${encodeURIComponent(reqId)}/cancel`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ reason: "rebooked_to_live" })
        }).catch((err) => console.warn("Failed to cancel pending request before rebooking:", err));

        // 3. Clear pending states
        activePendingRequestId = null;
        activePendingRequestData = null;

        const pendingCard = document.getElementById('pending-active-card');
        if (pendingCard) pendingCard.classList.add('d-none');

        const promptEl = document.getElementById('pending-driver-available-prompt');
        if (promptEl) promptEl.classList.add('d-none');

        // 4. Lock UI and configure searching state
        const requestBtn = document.getElementById('request-ride-btn');
        if (requestBtn) {
            requestBtn.disabled = true;
            requestBtn.innerHTML = "Searching nearby drivers...";
            requestBtn.className = "btn btn-warning w-100 fw-bold py-2 text-dark";
        }

        setPassengerDestinationLocked(true, data.drop?.name || "", data.pickup?.name || "");

        const fakeService = {
            id: data.vehicleType || "auto",
            name: (data.vehicleType || "auto").toUpperCase(),
            vehicle_type: data.vehicleType || "auto",
            fare: data.fare || 0,
            distance_km: data.distanceKm || 0
        };
        if (!window.latestFareQuote) {
            window.latestFareQuote = {
                pickup_lat: Number(data.pickup?.lat || 0),
                pickup_lng: Number(data.pickup?.lng || 0),
                drop_lat: Number(data.drop?.lat || 0),
                drop_lng: Number(data.drop?.lng || 0),
                distance_km: Number(data.distanceKm || 0),
                drop_full_address: data.drop?.address || data.drop?.name || "",
                fare_options: {
                    [data.vehicleType || "auto"]: Number(data.fare || 0)
                }
            };
        }
        setPassengerServiceLocked(true, fakeService);
        startSearchStateUi(35);

        // 5. Submit new live ride request
        const backendRide = await createRideThroughBackend({
            pickupName: data.pickup?.name || "",
            dropName: data.drop?.name || "",
            pickupLat: Number(data.pickup?.lat || 0),
            pickupLng: Number(data.pickup?.lng || 0),
            dropLat: Number(data.drop?.lat || 0),
            dropLng: Number(data.drop?.lng || 0),
            vehicleType: data.vehicleType || "auto",
            dropFullAddress: data.drop?.address || data.drop?.name || "",
            dropSource: "google",
            dropProvider: "google",
            dropPlaceId: "",
            dropEloc: "",
            dropTypeHint: ""
        });

        currentPassengerRideId = backendRide.rideId;
        window._currentActiveRideId = backendRide.rideId;
        currentPassengerRideData = backendRide.ride || {
            id: backendRide.rideId,
            rideId: backendRide.rideId,
            status: "pending",
            pickup_name: data.pickup?.name || "",
            drop_name: data.drop?.name || "",
            pickup_lat: Number(data.pickup?.lat || 0),
            pickup_lng: Number(data.pickup?.lng || 0),
            drop_lat: Number(data.drop?.lat || 0),
            drop_lng: Number(data.drop?.lng || 0),
            vehicle_type: data.vehicleType || "auto",
            fare: Number(data.fare || 0),
            distance_km: Number(data.distanceKm || 0)
        };
        showPassengerCancelButton(backendRide.rideId);
        listenToRideStatusUpdates(backendRide.rideId);
        scheduleDispatchExpansion(backendRide.rideId, backendRide.ride || { dispatch_timeout_ms: 12000 });

    } catch (e) {
        console.error("Rebook pending request failed:", e);
        stopSearchStateUi();
        setPassengerDestinationLocked(false);
        setPassengerServiceLocked(false);
        
        const requestBtn = document.getElementById('request-ride-btn');
        if (requestBtn) {
            requestBtn.innerHTML = 'Find Ride';
            requestBtn.className = "gy-btn gy-btn-primary w-100";
            requestBtn.disabled = false;
            requestBtn.classList.remove('d-none');
        }
        await showAlert(e.message || "Could not start searching. Please try again.");
    } finally {
        window.LiphtUpLoading?.hidePageLoader?.({ force: true });
    }
}

window.addEventListener('languageChanged', () => {
    if (activePendingRequestData) {
        const isScheduledMode = activePendingRequestData.mode === "schedule";
        const actTimeMs = getTimestampMs(activePendingRequestData.activatesAt);
        const is10MinPast = isScheduledMode && actTimeMs > 0 && (Date.now() - actTimeMs >= 10 * 60 * 1000);
        const isTimeout = isScheduledMode && (activePendingRequestData.scheduleTimedOut === true || is10MinPast);
        const hasDriverAvailable = Boolean(
            activePendingRequestData.lastNotifiedAt && (!isScheduledMode || !actTimeMs || Date.now() >= actTimeMs)
        );
        showPendingActiveCard(
            activePendingRequestData.mode,
            activePendingRequestData.activatesAt,
            activePendingRequestData.createdAt,
            activePendingRequestData.expiresAt,
            {
                driverAvailable: hasDriverAvailable,
                scheduleTimeout: Boolean(isTimeout && !hasDriverAvailable)
            }
        );
    }
    if (currentPassengerRideData && ["accepted", "arrived", "started", "en_route"].includes(currentPassengerRideData.status)) {
        showTripProgressPanel(currentPassengerRideData);
    }
});

async function refreshPassengerActiveRideStatus() {
    if (activePendingRequestId) {
        listenToPendingRequestUpdates(activePendingRequestId);
        return;
    }
    const rideId = currentPassengerRideId || window._currentActiveRideId;
    if (rideId) {
        try {
            const snap = await getDoc(doc(db, "rides", rideId));
            if (snap.exists()) {
                const data = { ...snap.data(), id: snap.id, rideId: snap.id };
                currentPassengerRideData = data;
                if (["cancelled", "cancelled_by_passenger", "cancelled_by_driver"].includes(data.status)) {
                    handlePassengerRideCancelled(data);
                    return;
                }
            }
        } catch (e) {
            console.warn("Active ride status refresh failed:", e);
        }
        listenToRideStatusUpdates(rideId);
    } else {
        restorePassengerActiveRide();
    }
}

window.addEventListener('online', () => {
    refreshPassengerActiveRideStatus();
    if (activePendingRequestId) {
        listenToPendingRequestUpdates(activePendingRequestId);
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        refreshPassengerActiveRideStatus();
    }
});

window.addEventListener('focus', () => {
    refreshPassengerActiveRideStatus();
});

if (window.Capacitor?.Plugins?.App) {
    window.Capacitor.Plugins.App.addListener('appStateChange', (state) => {
        if (state.isActive) {
            refreshPassengerActiveRideStatus();
        }
    });
}

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data || {};
        if (data.type === 'driver_cancelled' || data.type === 'RIDE_CANCELLED') {
            refreshPassengerActiveRideStatus();
        }
    });
}

window.addEventListener('ride-cancelled', () => {
    refreshPassengerActiveRideStatus();
});



