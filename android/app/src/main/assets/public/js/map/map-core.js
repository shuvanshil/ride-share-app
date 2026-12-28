import { db } from '../platform/firebase-init.js';
import { calculateFareOptions, isDistanceServiceable, isNightFareTime, MAX_SERVICEABLE_DISTANCE_KM } from '../shared/fare-policy.js';
import { showAlert } from '../shared/dialog.js';
import { getCurrentPosition, watchPosition, clearWatch } from '../platform/geolocation.js';
import {
    collection,
    onSnapshot,
    query,
    where
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

const DEFAULT_PICKUP = { lat: 23.8315, lng: 91.2868 };
const TRIPURA_CENTER = { lat: 23.8315, lng: 91.2868 };
const PICKUP_CACHE_KEY = "liphtup_last_passenger_pickup";
const DESTINATION_SEARCH_DEBOUNCE_MS = 75;
const AUTOCOMPLETE_CACHE_TTL_MS = 2 * 60 * 1000;
const AUTOCOMPLETE_CACHE_MAX_ENTRIES = 40;
const MAX_VISIBLE_SUGGESTIONS = 5;
const GOOGLE_MAP_SCRIPT_ID = "google-maps-js-sdk";
const GOOGLE_MAP_SCRIPT_VERSION = "weekly";
const DRIVER_MARKER_ANIMATION_MS = 600;
const DRIVER_MARKER_ANIMATION_MIN_MS = 300;
const DRIVER_MARKER_ANIMATION_MAX_MS = 5000;
const DRIVER_MARKER_COAST_MAX_MS = 1000;
const DRIVER_MARKER_COAST_DAMPING = 0.4;
const DRIVER_HEADING_MIN_DISTANCE_METERS = 5;
const DRIVER_MARKER_NOISE_FLOOR_METERS = 8;
const DRIVER_MARKER_COAST_MIN_DISTANCE_METERS = 10;
const ACTIVE_DRIVER_ROUTE_RECALC_DISTANCE_METERS = 25;
const ACTIVE_DRIVER_ROUTE_RECALC_MIN_INTERVAL_MS = 7000;
// Passenger-side heading-up navigation camera (mirrors the driver console's
// applyNavigationCamera in driver-service.js) - rotates + tilts the map so
// the assigned driver's direction of travel always points "up" on screen.
const PASSENGER_NAV_MODE_CACHE_KEY = "liphtup_passenger_nav_mode";
const PASSENGER_NAV_CAMERA_TILT = 0;
const PASSENGER_NAV_CAMERA_ZOOM = 16.0;
const PASSENGER_CAMERA_ROTATE_ANIM_MS = 220;
let isPassengerTripPickedUp = false;
// GPS on a phone is commonly 5-20m off (worse in "urban canyons"/dense
// cover), which is why a raw GPS ping can render the vehicle icon off the
// road entirely (on a building, footpath, etc). Whenever we already have the
// actual road route (a Google-Routes polyline), we "snap" the rendered
// marker onto the nearest point of that polyline instead of the raw ping -
// but only within this radius, so a driver who has genuinely left the route
// (wrong turn, reroute in progress) isn't incorrectly glued to the old path.
const ROUTE_SNAP_MAX_METERS = 120;
const ROUTE_SNAP_HYSTERESIS_METERS = 160;
// Once we've matched the vehicle to a point on the route, only search a
// small window forward/backward of that point next time, and never accept
// a match that regresses more than this many points. Without this, GPS
// jitter can transiently match a point on an earlier part of a winding/
// looping road, which (a) can make the marker briefly jump backward and
// (b) flips the derived heading to face the wrong way - the "vehicle
// pointing backward" glitch. A monotonic match keeps both position and
// heading moving forward in step with real travel.
const ROUTE_MATCH_BACKWARD_TOLERANCE = 2;
const ROUTE_MATCH_SEARCH_WINDOW = 60;
const VEHICLE_MARKER_ASSETS = Object.freeze({
    bike: new URL("../../assets/vehicle-markers/bike-marker.png", import.meta.url).href,
    auto: new URL("../../assets/vehicle-markers/auto-marker.png", import.meta.url).href
});

let userLatitude = DEFAULT_PICKUP.lat;
let userLongitude = DEFAULT_PICKUP.lng;
let mainMapShell = null;
let userMarker = null;
let destinationMarker = null;
let routePolyline = null;
let routeMetricElement = null;
let destinationSearchTimer = null;
let destinationSearchAbortController = null;
let pickupSearchTimer = null;
let pickupSearchAbortController = null;
let destinationSearchRequestId = 0;
let pickupSearchRequestId = 0;
const autocompleteCache = new Map();
let googleAutocompleteService = null;
let googleBrowserKey = "";
let autocompleteSessionToken = "";
let destinationMapPickMode = null;
let pickupMapPickMode = null;
let centerMapPickerElement = null;
let fareEngineListenersBound = false;
let pickupSearchListenersBound = false;
let passengerDestinationLocked = false;
let globalDriversUnsubscribe = null;
let vehicleLegendElement = null;
let googleMapsLoadPromise = null;
let activeDriverMarker = null;
let pendingAssignedDriverDetail = null;
let assignedDriverTrackingDriverId = "";
let assignedDriverTrackingRideId = "";
let lastCompletedRideId = "";
const completedRideIds = new Set();
let assignedDriverRoutePolyline = null;
let assignedDriverTrackingElement = null;
let assignedDriverLastDistanceKm = null;
let activeDriverRouteState = {
    driverId: "",
    targetKey: "",
    routePath: [],
    lastRoutePosition: null,
    lastRouteAt: 0,
    routeRequestInFlight: false,
    queuedDetail: null
};
const globalDriverMarkers = new Map();
let passengerNavToggleButton = null;
let passengerNavigationModeEnabled = readCachedPassengerNavPreference();
let passengerCameraAnimationFrame = null;
let lastPassengerCameraHeading = 0;
let passengerFirstRouteFitComplete = false;

function readCachedPassengerNavPreference() {
    try {
        const cached = localStorage.getItem(PASSENGER_NAV_MODE_CACHE_KEY);
        return cached === null ? true : cached === "1";
    } catch {
        return true;
    }
}

function rememberPassengerNavPreference(enabled) {
    try {
        localStorage.setItem(PASSENGER_NAV_MODE_CACHE_KEY, enabled ? "1" : "0");
    } catch {
        // Private browsing may block storage; navigation mode still works this session.
    }
}

function normalizeCoordinate(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function isLikelyTripuraCoordinate(lat, lng) {
    return Number.isFinite(lat)
        && Number.isFinite(lng)
        && lat >= 22
        && lat <= 25.5
        && lng >= 90.5
        && lng <= 93.5;
}

function normalizeCoordinatePair(latValue, lngValue) {
    const lat = normalizeCoordinate(latValue);
    const lng = normalizeCoordinate(lngValue);

    if (lat == null || lng == null) {
        return { lat: null, lng: null };
    }

    if (isLikelyTripuraCoordinate(lat, lng)) {
        return { lat, lng };
    }

    if (isLikelyTripuraCoordinate(lng, lat)) {
        return { lat: lng, lng: lat };
    }

    return { lat: null, lng: null };
}

function getGoogleMaps() {
    return window.google?.maps || null;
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

function calculateDistanceMeters(pointA, pointB) {
    if (!pointA || !pointB) return Infinity;

    if (window.google?.maps?.geometry?.spherical?.computeDistanceBetween) {
        try {
            const p1 = new window.google.maps.LatLng(Number(pointA.lat), Number(pointA.lng));
            const p2 = new window.google.maps.LatLng(Number(pointB.lat), Number(pointB.lng));
            return window.google.maps.geometry.spherical.computeDistanceBetween(p1, p2);
        } catch (_) {}
    }

    const earthRadius = 6371000;
    const lat1 = Number(pointA.lat) * Math.PI / 180;
    const lat2 = Number(pointB.lat) * Math.PI / 180;
    const deltaLat = (Number(pointB.lat) - Number(pointA.lat)) * Math.PI / 180;
    const deltaLng = (Number(pointB.lng) - Number(pointA.lng)) * Math.PI / 180;
    const value = Math.sin(deltaLat / 2) ** 2
        + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
    return earthRadius * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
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
    // Only follow intermediate polyline vertices when progressing forward along the route within sensible window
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
            if (calculateDistanceMeters(prev, pt) >= 1.0) {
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
    if (calculateDistanceMeters(prev, targetPosition) >= 0.5) {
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
        const segDist = calculateDistanceMeters(waypoints[i], waypoints[i + 1]);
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

function matchPositionToRoute(position, routePath, lastIndex = -1, vehicleHeading = null, lastFraction = 0) {
    if (!position || !Array.isArray(routePath) || routePath.length < 2) return null;

    let searchFullRange = lastIndex < 0 || lastIndex >= routePath.length - 1;
    let windowStart = searchFullRange
        ? 0
        : Math.max(0, lastIndex - ROUTE_MATCH_BACKWARD_TOLERANCE);
    let windowEnd = searchFullRange
        ? routePath.length - 2
        : Math.min(routePath.length - 2, lastIndex + ROUTE_MATCH_SEARCH_WINDOW);

    if (windowStart > windowEnd) {
        searchFullRange = true;
        windowStart = 0;
        windowEnd = routePath.length - 2;
    }

    const maxSnapMeters = searchFullRange ? ROUTE_SNAP_MAX_METERS : ROUTE_SNAP_HYSTERESIS_METERS;
    const normalizedVehicleHeading = normalizeHeading(vehicleHeading);

    const evaluateCandidate = (currentBest, segIndex, segStart, segEnd, isWindowSearch, snapLimit = maxSnapMeters) => {
        if (!segStart || !segEnd) return currentBest;
        const rawFraction = projectRawFractionOntoSegment(position, segStart, segEnd);
        let fraction = Math.max(0, Math.min(1, rawFraction));

        // Detect destination overshoot past the last route segment:
        // Do NOT clamp the vehicle to the destination point!
        const nearEndZone = routePath.length <= 4 || lastIndex >= routePath.length - 4;
        if (segIndex === routePath.length - 2 && rawFraction > 1.0 && nearEndZone) {
            const distPastDest = calculateDistanceMeters(position, segEnd);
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
        if (isWindowSearch && segIndex === lastIndex && Number.isFinite(lastFraction) && fraction < lastFraction) {
            const segLen = calculateDistanceMeters(segStart, segEnd);
            const backwardMeters = (lastFraction - fraction) * segLen;
            if (backwardMeters <= 15) {
                fraction = lastFraction;
            }
        }

        const projected = {
            lat: segStart.lat + ((segEnd.lat - segStart.lat) * fraction),
            lng: segStart.lng + ((segEnd.lng - segStart.lng) * fraction)
        };
        const distanceMeters = calculateDistanceMeters(position, projected);
        if (distanceMeters > snapLimit) return currentBest;

        let segHeading = calculateBearing(segStart, segEnd);
        if (segHeading == null && segIndex + 2 < routePath.length) {
            segHeading = calculateBearing(segStart, routePath[segIndex + 2]);
        }
        const isHeadingAligned = (normalizedVehicleHeading != null && segHeading != null)
            ? Math.abs(shortestHeadingDelta(normalizedVehicleHeading, segHeading)) <= 100
            : true;

        let score = distanceMeters;
        if (isWindowSearch && segIndex < lastIndex) {
            score += (lastIndex - segIndex) * 12;
        }
        if (!isHeadingAligned) {
            score += 24;
        }

        if (!currentBest || score < currentBest.score) {
            return {
                index: segIndex,
                fraction,
                point: projected,
                distanceMeters,
                heading: segHeading,
                aligned: isHeadingAligned,
                score
            };
        }
        return currentBest;
    };

    let best = null;
    for (let i = windowStart; i <= windowEnd; i += 1) {
        best = evaluateCandidate(best, i, routePath[i], routePath[i + 1], !searchFullRange, maxSnapMeters);
    }

    // If windowed search did not find a match within tolerance (e.g. detour or rejoin far ahead), search the entire route
    if (!best && !searchFullRange) {
        for (let i = 0; i <= routePath.length - 2; i += 1) {
            best = evaluateCandidate(best, i, routePath[i], routePath[i + 1], false, ROUTE_SNAP_MAX_METERS);
        }
    }

    if (!best) {
        return null;
    }

    return best;
}

function getFallbackPickupLocation() {
    return {
        lat: DEFAULT_PICKUP.lat,
        lng: DEFAULT_PICKUP.lng,
        label: "Agartala Center"
    };
}

function readCachedPickupLocation() {
    try {
        const cached = JSON.parse(localStorage.getItem(PICKUP_CACHE_KEY) || "null");
        const coords = normalizeCoordinatePair(cached?.lat, cached?.lng);
        if (!Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) return null;

        return {
            lat: coords.lat,
            lng: coords.lng,
            label: cached.label || cached.name || "Previous pickup location"
        };
    } catch {
        return null;
    }
}

function rememberPickupLocation(coords, label = "Previous pickup location") {
    const normalized = normalizeCoordinatePair(coords?.lat, coords?.lng);
    if (!Number.isFinite(normalized.lat) || !Number.isFinite(normalized.lng)) return;

    try {
        localStorage.setItem(PICKUP_CACHE_KEY, JSON.stringify({
            lat: normalized.lat,
            lng: normalized.lng,
            label,
            savedAt: Date.now()
        }));
    } catch {
        // Storage may be unavailable in private browsing; map behavior still works.
    }
}

function getInitialPickupLocation() {
    const pickup = readCachedPickupLocation() || getFallbackPickupLocation();
    userLatitude = pickup.lat;
    userLongitude = pickup.lng;

    const pickupInput = document.getElementById("pickup-input");
    if (pickupInput && !pickupInput.value) {
        pickupInput.value = pickup.label;
    }

    return pickup;
}

async function getGoogleBrowserKey() {
    if (googleBrowserKey) return googleBrowserKey;

    // Capacitor Native: Fetch key from Native Bridge
    if (window.LiphtUpNativeStatus?.getGoogleMapsKey) {
        googleBrowserKey = window.LiphtUpNativeStatus.getGoogleMapsKey();
        if (googleBrowserKey) return googleBrowserKey;
    }

    try {
        console.log('[map] Fetching Google Maps config from production...');
        const response = await fetch("/api/google-config", {
            headers: { Accept: "application/json" }
        });

        if (response.ok) {
            const data = await response.json();
            if (data.browserKey) {
                googleBrowserKey = data.browserKey;
            }
        }

        const suspicious = !googleBrowserKey ||
                           googleBrowserKey.length < 20;

        if (suspicious) {
            console.warn('[map] Backend key invalid or restricted.');
        }

        return googleBrowserKey;
    } catch (error) {
        console.error('[map] Config fetch failed:', error);
        return googleBrowserKey;
    }
}

async function loadGoogleMaps(retryAttempt = 0) {
    if (getGoogleMaps()?.Map && getGoogleMaps()?.places) {
        return getGoogleMaps();
    }

    if (googleMapsLoadPromise) return googleMapsLoadPromise;

    googleMapsLoadPromise = (async () => {
        if (getGoogleMaps()?.Map && getGoogleMaps()?.places) {
            return getGoogleMaps();
        }

        const existingScript = document.getElementById(GOOGLE_MAP_SCRIPT_ID);
        if (existingScript) {
            const loaded = await new Promise((resolve) => {
                if (getGoogleMaps()?.Map && getGoogleMaps()?.places) {
                    resolve(true);
                    return;
                }
                let attempts = 0;
                const checkTimer = setInterval(() => {
                    attempts++;
                    if (getGoogleMaps()?.Map && getGoogleMaps()?.places) {
                        clearInterval(checkTimer);
                        resolve(true);
                    } else if (attempts > 50) { // 2.5s quick timeout for stale/dead script tags
                        clearInterval(checkTimer);
                        resolve(Boolean(getGoogleMaps()?.Map));
                    }
                }, 50);
            });

            if (loaded && getGoogleMaps()?.Map) {
                return getGoogleMaps();
            }

            // Stale or dead script tag from previous failed load — remove it cleanly
            console.warn('[map] Removing stale Google Maps script tag to re-initialize...');
            try { existingScript.remove(); } catch {}
        }

        const browserKey = await getGoogleBrowserKey();
        await new Promise((resolve, reject) => {
            const callbackName = `__googleMapsInit_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
            let finished = false;

            const cleanup = () => {
                finished = true;
                clearTimeout(timeoutId);
                if (typeof window[callbackName] === "function") {
                    window[callbackName] = () => {};
                }
            };

            const timeoutId = setTimeout(() => {
                if (finished) return;
                cleanup();
                const scriptEl = document.getElementById(GOOGLE_MAP_SCRIPT_ID);
                if (scriptEl) {
                    try { scriptEl.remove(); } catch {}
                }
                if (getGoogleMaps()?.Map) {
                    resolve();
                } else {
                    reject(new Error("Google Maps SDK did not load in time."));
                }
            }, 12000);

            window[callbackName] = () => {
                if (finished) return;
                cleanup();
                resolve();
            };

            const script = document.createElement("script");
            script.id = GOOGLE_MAP_SCRIPT_ID;
            script.async = true;
            script.defer = true;
            script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(browserKey)}&libraries=places,geometry,marker&v=${GOOGLE_MAP_SCRIPT_VERSION}&callback=${callbackName}&loading=async`;
            
            script.onerror = (err) => {
                if (finished) return;
                cleanup();
                try { script.remove(); } catch {}
                reject(err || new Error("Failed to load Google Maps script."));
            };

            document.head.appendChild(script);
        });

        if (!getGoogleMaps()?.Map) {
            throw new Error("Google Maps SDK did not load.");
        }

        return getGoogleMaps();
    })().catch(async (error) => {
        googleMapsLoadPromise = null;
        const scriptEl = document.getElementById(GOOGLE_MAP_SCRIPT_ID);
        if (scriptEl) {
            try { scriptEl.remove(); } catch {}
        }
        if (retryAttempt < 1) {
            console.warn(`[map] Google Maps load failed (${error.message}). Retrying once...`);
            await new Promise((r) => setTimeout(r, 1200));
            return loadGoogleMaps(retryAttempt + 1);
        }
        throw error;
    });

    return googleMapsLoadPromise;
}

export function warmGoogleMaps() {
    loadGoogleMaps().catch((error) => {
        console.warn("Google Maps warmup failed:", error);
    });
}

function addGoogleMapStyles() {
    if (document.getElementById("google-map-engine-styles")) return;

    const style = document.createElement("style");
    style.id = "google-map-engine-styles";
    style.textContent = `
        .google-map-host {
            width: 100%;
            height: 100%;
            min-height: 180px;
        }

        gmp-internal-camera-control,
        .gmp-internal-camera-control {
            display: none !important;
            visibility: hidden !important;
            opacity: 0 !important;
            pointer-events: none !important;
        }

        .location-suggestions,
        .destination-suggestions {
            margin-top: 12px;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            background: #fff;
            overflow: hidden;
            box-shadow: 0 14px 34px rgba(15, 23, 42, 0.08);
            display: none;
        }

        .location-suggestions.is-visible,
        .destination-suggestions.is-visible {
            display: block;
        }

        .destination-suggestions-title {
            padding: 14px 14px 8px;
            font-weight: 800;
            font-size: 0.9rem;
            color: #111827;
        }

        .destination-suggestion-item {
            width: 100%;
            display: grid;
            grid-template-columns: 40px 1fr;
            gap: 12px;
            align-items: center;
            padding: 14px;
            border: 0;
            border-top: 1px solid #eef2f1;
            background: #fff;
            text-align: left;
        }

        .destination-suggestion-item:hover,
        .destination-suggestion-item:active {
            background: #f3faf4;
        }

        .destination-suggestion-pin {
            width: 38px;
            height: 38px;
            border-radius: 8px;
            display: grid;
            place-items: center;
            background: #f3f4f6;
            color: #14532d;
            font-weight: 800;
        }

        .destination-suggestion-pin .webicon {
            width: 18px;
            height: 18px;
        }

        .destination-suggestion-main {
            display: block;
            font-size: 0.94rem;
            color: #111827;
            line-height: 1.25;
        }

        .destination-suggestion-sub {
            display: block;
            margin-top: 3px;
            color: #6b7280;
            font-size: 0.8rem;
            line-height: 1.3;
        }

        .destination-suggestion-meta {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            margin-top: 8px;
        }

        .destination-suggestion-meta span {
            display: inline-flex;
            align-items: center;
            min-height: 22px;
            padding: 3px 8px;
            border-radius: 999px;
            background: #dcfce7;
            color: #14532d;
            font-size: 0.74rem;
            font-weight: 800;
        }

        .destination-suggestion-empty {
            padding: 16px 14px;
            color: #6b7280;
            font-size: 0.86rem;
            font-weight: 700;
            line-height: 1.45;
        }

        /* .destination-map-pick-btn replaced by mockup design */

        .is-location-pick-mode,
        .is-location-pick-mode * {
            cursor: crosshair !important;
        }

        .map-center-location-picker {
            position: absolute;
            inset: 0;
            z-index: 750;
            pointer-events: none;
        }

        .map-center-pin-wrap {
            --pin-color: #0b5d2a;
            position: absolute;
            top: 50%;
            left: 50%;
            width: 42px;
            height: 58px;
            transform: translate(-50%, -50px);
            transition: transform 160ms ease;
            filter: drop-shadow(0 5px 5px rgba(0, 0, 0, 0.28));
        }

        .map-center-location-picker.is-drop .map-center-pin-wrap {
            --pin-color: #d32f2f;
        }

        .map-center-location-picker.is-moving .map-center-pin-wrap {
            transform: translate(-50%, -58px);
        }

        .map-center-pin-head {
            position: absolute;
            top: 0;
            left: 5px;
            width: 32px;
            height: 32px;
            border: 7px solid var(--pin-color);
            border-radius: 50%;
            background: #fff;
        }

        .map-center-pin-stick {
            position: absolute;
            top: 29px;
            left: 19px;
            width: 4px;
            height: 20px;
            border-radius: 0 0 4px 4px;
            background: var(--pin-color);
        }

        .map-center-pin-shadow {
            position: absolute;
            top: calc(50% + 3px);
            left: 50%;
            width: 22px;
            height: 7px;
            border-radius: 50%;
            background: rgba(0, 0, 0, 0.2);
            transform: translate(-50%, -50%);
            transition: transform 160ms ease, opacity 160ms ease;
        }

        .map-center-location-picker.is-moving .map-center-pin-shadow {
            opacity: 0.12;
            transform: translate(-50%, -50%) scale(0.7);
        }

        .map-center-picker-actions {
            position: absolute;
            right: 14px;
            bottom: 14px;
            left: 14px;
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            gap: 10px;
            align-items: center;
            padding: 10px;
            border: 1px solid rgba(0, 0, 0, 0.08);
            border-radius: 12px;
            background: rgba(255, 255, 255, 0.96);
            box-shadow: 0 8px 22px rgba(0, 0, 0, 0.16);
            pointer-events: auto;
        }

        .map-center-picker-actions span {
            color: #374151;
            font-size: 11px;
            font-weight: 700;
            line-height: 1.3;
        }

        .map-center-picker-confirm {
            min-height: 38px;
            padding: 0 14px;
            border: 0;
            border-radius: 9px;
            color: #fff;
            background: #0b5d2a;
            font-size: 12px;
            font-weight: 800;
            cursor: pointer !important;
        }

        .map-center-location-picker.is-drop .map-center-picker-confirm {
            background: #d32f2f;
        }

        .map-center-picker-confirm:disabled {
            opacity: 0.65;
        }

        .vehicle-marker-legend {
            position: absolute;
            top: 58px;
            left: 12px;
            z-index: 700;
            display: flex;
            gap: 6px;
            padding: 5px 7px;
            border: 1px solid rgba(0, 0, 0, 0.08);
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.94);
            box-shadow: 0 5px 14px rgba(0, 0, 0, 0.12);
            pointer-events: none;
        }

        .vehicle-marker-legend span {
            display: inline-flex;
            align-items: center;
            gap: 3px;
            color: #374151;
            font-size: 10px;
            font-weight: 800;
        }

        .vehicle-marker-legend img {
            width: 23px;
            height: 23px;
            object-fit: contain;
        }

        .assigned-driver-tracking {
            display: none !important;
            position: absolute;
            right: 12px;
            bottom: 12px;
            left: 12px;
            z-index: 710;
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 8px;
            padding: 9px;
            border: 1px solid rgba(0, 0, 0, 0.08);
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.96);
            box-shadow: 0 8px 22px rgba(0, 0, 0, 0.16);
            pointer-events: none;
        }

        .assigned-driver-tracking span {
            display: block;
            color: #6b7280;
            font-size: 10px;
            font-weight: 800;
            line-height: 1.2;
            text-transform: uppercase;
        }

        .assigned-driver-tracking strong {
            display: block;
            margin-top: 2px;
            color: #111827;
            font-size: 13px;
            font-weight: 900;
            line-height: 1.2;
            overflow-wrap: anywhere;
        }

        .rotating-vehicle-marker {
            position: absolute;
            width: 48px;
            height: 48px;
            pointer-events: auto;
            will-change: transform;
        }

        .rotating-vehicle-marker::before {
            content: "";
            position: absolute;
            inset: -8px;
            border-radius: 50%;
            background: radial-gradient(circle, rgba(26, 115, 232, 0.32) 0%, rgba(26, 115, 232, 0) 72%);
            opacity: 0;
            pointer-events: none;
        }

        .rotating-vehicle-marker.is-live-tracked::before {
            opacity: 1;
            animation: vehicle-marker-pulse 1.8s ease-out infinite;
        }

        .rotating-vehicle-marker img {
            width: 48px;
            height: 48px;
            object-fit: contain;
            transform-origin: 50% 50%;
            filter: drop-shadow(0 3px 6px rgba(15, 23, 42, 0.35));
            user-select: none;
        }

        @keyframes vehicle-marker-pulse {
            0% { transform: scale(0.6); opacity: 0.55; }
            70% { transform: scale(1.6); opacity: 0; }
            100% { transform: scale(1.6); opacity: 0; }
        }

        .passenger-recenter-btn {
            position: absolute;
            bottom: 74px;
            right: 14px;
            z-index: 720;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 8px 14px;
            border: 1px solid rgba(22, 101, 52, 0.2);
            border-radius: 999px;
            background: rgba(255, 255, 255, 0.96);
            color: #166534;
            font-size: 12px;
            font-weight: 800;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
            cursor: pointer;
            transition: transform 140ms ease, background 140ms ease;
        }

        .passenger-recenter-btn:active {
            transform: scale(0.95);
        }

        .vehicle-cluster-marker {
            display: inline-flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            width: 44px;
            height: 44px;
            border-radius: 50%;
            background: linear-gradient(135deg, #10b981 0%, #059669 100%);
            color: #ffffff;
            border: 2px solid #ffffff;
            box-shadow: 0 4px 12px rgba(5, 150, 105, 0.45);
            cursor: pointer;
            transition: transform 160ms ease, box-shadow 160ms ease;
            user-select: none;
            padding: 0;
            line-height: 1;
        }

        .vehicle-cluster-marker:hover,
        .vehicle-cluster-marker:focus {
            transform: scale(1.1);
            box-shadow: 0 6px 18px rgba(5, 150, 105, 0.6);
            outline: none;
        }

        .vehicle-cluster-count {
            font-size: 14px;
            font-weight: 800;
            line-height: 1.1;
        }

        .vehicle-cluster-label {
            font-size: 9px;
            font-weight: 700;
            text-transform: uppercase;
            opacity: 0.9;
            letter-spacing: 0.3px;
        }
    `;
    document.head.appendChild(style);
}

function googleLatLngLiteral(coords) {
    return { lat: Number(coords.lat), lng: Number(coords.lng) };
}

class RotatingVehicleMarker {
    constructor({ map, position, title = "", vehicleType = "bike", heading = null, zIndex = 500, live = false }) {
        const maps = getGoogleMaps();
        this.position = googleLatLngLiteral(position);
        this.title = title;
        this.vehicleType = vehicleType;
        this.heading = normalizeHeading(heading);
        this.overlay = new maps.OverlayView();
        this.element = document.createElement("div");
        this.element.className = "rotating-vehicle-marker";
        this.element.classList.toggle("is-live-tracked", Boolean(live));
        this.element.style.zIndex = String(zIndex);
        this.element.style.pointerEvents = "none";
        this.element.style.willChange = "transform";
        this.element.style.visibility = "hidden";
        this.element.title = title;
        this.image = document.createElement("img");
        this.image.alt = "";
        this.image.draggable = false;
        this.element.appendChild(this.image);
        this.setVehicleType(vehicleType);

        this.currentMap = map;
        if (map && typeof map.addListener === "function") {
            this._headingListener = map.addListener("heading_changed", () => {
                this.updateDisplayedRotation();
            });
        }

        this.setHeading(this.heading);

        this.overlay.onAdd = () => {
            this.overlay.getPanes()?.overlayMouseTarget.appendChild(this.element);
        };
        this.overlay.draw = () => this.draw();
        this.overlay.onRemove = () => {
            if (this._headingListener && typeof window.google?.maps?.event?.removeListener === "function") {
                window.google.maps.event.removeListener(this._headingListener);
                this._headingListener = null;
            }
            this.element.style.visibility = "hidden";
            this.element.remove();
        };
        this.overlay.setMap(map);
    }

    updateDisplayedRotation() {
        if (this.heading == null || isNaN(this.heading)) return;
        const mapObj = this.currentMap || window.mapInstance;
        const cameraHeading = (mapObj && typeof mapObj.getHeading === "function") ? (mapObj.getHeading() || 0) : 0;
        const displayedAngle = normalizeDegrees(this.heading - cameraHeading);
        if (this.image) {
            this.image.style.transform = `rotate(${displayedAngle}deg)`;
        }
    }

    draw() {
        const projection = this.overlay.getProjection();
        if (!projection || !this.position) return;

        const maps = getGoogleMaps();
        const point = projection.fromLatLngToDivPixel(new maps.LatLng(this.position.lat, this.position.lng));
        if (!point) return;

        this.element.style.transform = `translate(${point.x - 24}px, ${point.y - 24}px)`;
        this.element.style.visibility = "visible";
        this.updateDisplayedRotation();
    }

    getPosition() {
        const maps = getGoogleMaps();
        return new maps.LatLng(this.position.lat, this.position.lng);
    }

    setPosition(position) {
        this.position = googleLatLngLiteral(position);
        this.draw();
    }

    setMap(map) {
        if (this.currentMap !== map) {
            if (this._headingListener && typeof window.google?.maps?.event?.removeListener === "function") {
                window.google.maps.event.removeListener(this._headingListener);
                this._headingListener = null;
            }
            this.currentMap = map;
            if (map && typeof map.addListener === "function") {
                this._headingListener = map.addListener("heading_changed", () => {
                    this.updateDisplayedRotation();
                });
            }
        }
        if (!map) {
            this.element.style.visibility = "hidden";
        }
        this.overlay.setMap(map);
    }

    setTitle(title = "") {
        this.title = title;
        this.element.title = title;
    }

    setIcon(icon) {
        if (icon?.url) this.image.src = icon.url;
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
}

class VehicleClusterMarkerOverlay {
    constructor({ map, position, count = 1, onClusterClick = null }) {
        const maps = getGoogleMaps();
        this.position = googleLatLngLiteral(position);
        this.count = count;
        this.onClusterClick = onClusterClick;
        this.currentMap = map;
        this.overlay = maps?.OverlayView ? new maps.OverlayView() : null;
        this.element = document.createElement("button");
        this.element.type = "button";
        this.element.className = "vehicle-cluster-marker";
        this.element.setAttribute("aria-label", `${count} available rides in this area`);
        this.element.innerHTML = `
            <span class="vehicle-cluster-count">${count}</span>
            <span class="vehicle-cluster-label">rides</span>
        `;
        this.element.style.position = "absolute";
        this.element.style.pointerEvents = "auto";
        this.element.style.willChange = "transform";
        this.element.style.visibility = "hidden";
        this.element.style.zIndex = "800";
        this.element.addEventListener("click", (e) => {
            e.stopPropagation();
            if (typeof this.onClusterClick === "function") {
                this.onClusterClick(this.position);
            }
        });

        if (this.overlay) {
            this.overlay.onAdd = () => {
                this.overlay.getPanes()?.overlayMouseTarget.appendChild(this.element);
            };
            this.overlay.draw = () => this.draw();
            this.overlay.onRemove = () => {
                this.element.style.visibility = "hidden";
                this.element.remove();
            };
            this.overlay.setMap(map);
        }
    }

    draw() {
        if (!this.overlay) return;
        const projection = this.overlay.getProjection();
        if (!projection || !this.position) return;
        const maps = getGoogleMaps();
        const point = projection.fromLatLngToDivPixel(new maps.LatLng(this.position.lat, this.position.lng));
        if (!point) return;
        this.element.style.transform = `translate(${point.x - 22}px, ${point.y - 22}px)`;
        this.element.style.visibility = "visible";
    }

    setMap(map) {
        if (this.currentMap === map) return;
        this.currentMap = map;
        if (!map) {
            this.element.style.visibility = "hidden";
        }
        if (this.overlay) {
            this.overlay.setMap(map);
        }
    }
}

let activeClusterMarkers = [];

function clearClusterMarkers() {
    activeClusterMarkers.forEach((cluster) => {
        cluster.setMap(null);
    });
    activeClusterMarkers = [];
}

function makeMarker(options) {
    const maps = getGoogleMaps();
    return new maps.Marker(options);
}

function removeMarker(marker) {
    if (marker?.setMap) {
        marker.setMap(null);
    }
}

function clearRouteAndDestination() {
    removeMarker(destinationMarker);
    destinationMarker = null;

    if (routePolyline?.setMap) {
        routePolyline.setMap(null);
    }
    routePolyline = null;

    if (routeMetricElement) {
        routeMetricElement.remove();
        routeMetricElement = null;
    }
}
window.clearRouteAndDestination = clearRouteAndDestination;

function getRideDropLocation(detail = {}) {
    const drop = normalizeCoordinatePair(detail.drop_lat, detail.drop_lng);
    if (!Number.isFinite(drop.lat) || !Number.isFinite(drop.lng)) return null;

    return {
        position: drop,
        title: detail.drop_name || detail.drop_full_address || "Destination"
    };
}

function upsertRideDestinationMarker(detail = {}) {
    if (!window.mapInstance) return null;

    const destination = getRideDropLocation(detail);
    if (!destination) return null;

    const maps = getGoogleMaps();
    const destIcon = {
        url: "/assets/icons/webicons/destination-flag-marker.png",
        scaledSize: new maps.Size(42, 54),
        anchor: new maps.Point(21, 52)
    };

    if (!destinationMarker) {
        destinationMarker = makeMarker({
            map: window.mapInstance,
            position: googleLatLngLiteral(destination.position),
            title: destination.title,
            icon: destIcon,
            zIndex: 920
        });
        return destination.position;
    }

    destinationMarker.setMap(window.mapInstance);
    destinationMarker.setPosition(googleLatLngLiteral(destination.position));
    destinationMarker.setTitle(destination.title);
    destinationMarker.setIcon(destIcon);
    return destination.position;
}

function renderRouteMetric(distanceKm, durationMinutes) {
    if (!window.mapInstance || !Number.isFinite(distanceKm) || !Number.isFinite(durationMinutes)) return;

    const mapContainer = document.getElementById("map-container");
    if (!mapContainer) return;

    if (routeMetricElement) {
        routeMetricElement.remove();
        routeMetricElement = null;
    }

    routeMetricElement = document.createElement("div");
    routeMetricElement.className = "map-metric";
    routeMetricElement.setAttribute("role", "status");
    routeMetricElement.setAttribute("aria-live", "polite");
    routeMetricElement.textContent = `${distanceKm.toFixed(1)} km \u2022 ${Math.round(durationMinutes)} mins`;
    mapContainer.appendChild(routeMetricElement);
}

function formatTrackingDistance(distanceKm) {
    const distance = Number(distanceKm);
    if (!Number.isFinite(distance) || distance < 0) return "--";
    if (distance < 1) return `${Math.round(distance * 1000)} m`;
    return `${distance.toFixed(1)} km`;
}

function formatTrackingDuration(durationMinutes) {
    const duration = Number(durationMinutes);
    if (!Number.isFinite(duration) || duration < 0) return "--";
    return `${Math.max(1, Math.round(duration))} min`;
}

function getAssignedDriverTrend(distanceKm) {
    if (!Number.isFinite(distanceKm)) return "Tracking";
    if (!Number.isFinite(assignedDriverLastDistanceKm)) return "Tracking";

    const deltaKm = assignedDriverLastDistanceKm - distanceKm;
    if (deltaKm > 0.03) return "Getting closer";
    if (deltaKm < -0.03) return "Moving away";
    return "Holding";
}

function renderAssignedDriverTracking(routeDetails, straightLineDistanceKm = null) {
    // Info bar removed from map per user request
    if (assignedDriverTrackingElement) {
        assignedDriverTrackingElement.remove();
        assignedDriverTrackingElement = null;
    }
    const distanceKm = Number.isFinite(Number(routeDetails?.distanceKm))
        ? Number(routeDetails.distanceKm)
        : Number(straightLineDistanceKm);
    if (Number.isFinite(distanceKm)) {
        assignedDriverLastDistanceKm = distanceKm;
    }
}

let passengerNextPickupMarker = null;
let passengerNextPickupKey = "";
let passengerReturnToFollowTimer = null;

function clearPassengerNextPickup() {
    if (passengerNextPickupMarker?.setMap) {
        passengerNextPickupMarker.setMap(null);
    }
    passengerNextPickupMarker = null;
    passengerNextPickupKey = "";
    if (passengerReturnToFollowTimer) {
        clearTimeout(passengerReturnToFollowTimer);
        passengerReturnToFollowTimer = null;
    }
}

function clearAssignedDriverRoute() {
    if (assignedDriverRoutePolyline?.setMap) {
        assignedDriverRoutePolyline.setMap(null);
    }
    assignedDriverRoutePolyline = null;
    clearPassengerNextPickup();
    if (assignedDriverTrackingElement) {
        assignedDriverTrackingElement.remove();
        assignedDriverTrackingElement = null;
    }
    assignedDriverLastDistanceKm = null;
}

function getNextPickupMarkerIcon() {
    const maps = getGoogleMaps();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">`
        + `<path d="M18 0C8.06 0 0 8.06 0 18c0 13.5 18 26 18 26s18-12.5 18-26C36 8.06 27.94 0 18 0z" fill="#0284c7" stroke="#ffffff" stroke-width="2"/>`
        + `<circle cx="18" cy="18" r="12" fill="#ffffff"/>`
        + `<path d="M18 10l-6 7h4v7h4v-7h4z" fill="#0284c7"/>`
        + `</svg>`;
    return {
        url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
        scaledSize: new maps.Size(36, 44),
        anchor: new maps.Point(18, 44)
    };
}

function renderPassengerNextPickup(nextPickup, driverPosition) {
    if (!window.mapInstance || !window.google?.maps) return;

    if (!nextPickup || !Number.isFinite(Number(nextPickup.lat)) || !Number.isFinite(Number(nextPickup.lng))) {
        clearPassengerNextPickup();
        return;
    }

    const pos = { lat: Number(nextPickup.lat), lng: Number(nextPickup.lng) };
    const nextKey = `${pos.lat.toFixed(5)}:${pos.lng.toFixed(5)}`;

    if (passengerNextPickupKey === nextKey && passengerNextPickupMarker) {
        passengerNextPickupMarker.setPosition(pos);
        return;
    }

    if (passengerNextPickupMarker?.setMap) {
        passengerNextPickupMarker.setMap(null);
    }

    const maps = getGoogleMaps();
    passengerNextPickupMarker = new maps.Marker({
        map: window.mapInstance,
        position: pos,
        title: "Next pickup",
        icon: getNextPickupMarkerIcon(),
        zIndex: 910
    });
    passengerNextPickupKey = nextKey;

    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!prefersReducedMotion) {
        const pulseCircle = new maps.Circle({
            map: window.mapInstance,
            center: pos,
            radius: 30,
            strokeColor: "#0284c7",
            strokeOpacity: 0.8,
            strokeWeight: 2,
            fillColor: "#38bdf8",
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

        if (driverPosition) {
            const bounds = new maps.LatLngBounds();
            bounds.extend(driverPosition);
            bounds.extend(pos);
            window.mapInstance.fitBounds(bounds, { top: 70, right: 50, bottom: 90, left: 50 });
            if (passengerReturnToFollowTimer) clearTimeout(passengerReturnToFollowTimer);
            passengerReturnToFollowTimer = setTimeout(() => {
                passengerReturnToFollowTimer = null;
                if (passengerNavigationModeEnabled && activeDriverMarker) {
                    applyPassengerNavigationCamera(activeDriverMarker.marker?.position || activeDriverMarker, lastPassengerCameraHeading, true);
                }
            }, 4000);
        }
    }
}

function splitAssignedDriverRouteAtMatch(path, matchIndex, matchPoint) {
    if (!Array.isArray(path) || path.length < 2) {
        return path || [];
    }
    if (!Number.isInteger(matchIndex) || matchIndex < 0) {
        return path;
    }
    const index = Math.max(0, Math.min(path.length - 2, matchIndex));
    const anchor = matchPoint || path[index];
    const remaining = [anchor].concat(path.slice(index + 1));
    return remaining.length >= 2 ? remaining : path;
}

function updateAssignedDriverRouteProgress(routePath, matchIndex, matchPoint) {
    if (!assignedDriverRoutePolyline || !Array.isArray(routePath) || routePath.length < 2) return;
    if (activeDriverRouteState.hasPassedDestination || activeDriverMarker?.isPastDestination) {
        assignedDriverRoutePolyline.setPath([]);
        return;
    }
    if (matchIndex < 0) return;
    if (matchIndex >= routePath.length - 1) {
        assignedDriverRoutePolyline.setPath([]);
        return;
    }
    const remaining = splitAssignedDriverRouteAtMatch(routePath, matchIndex, matchPoint);
    if (remaining.length >= 2) {
        assignedDriverRoutePolyline.setPath(remaining);
    } else {
        assignedDriverRoutePolyline.setPath([]);
    }
}

function drawAssignedDriverRoute(path, driverPosition, targetPosition, destinationPosition = null) {
    if (!window.mapInstance || !window.google?.maps) return;

    const fullRoutePath = Array.isArray(path) && path.length >= 2
        ? path
        : [driverPosition, targetPosition].filter(Boolean);
    if (fullRoutePath.length < 2) return;

    let displayPath = fullRoutePath;
    if (Array.isArray(path) && path.length >= 2 && driverPosition) {
        const match = matchPositionToRoute(
            driverPosition,
            path,
            activeDriverMarker?.routeMatchIndex ?? -1,
            activeDriverMarker?.heading ?? null,
            activeDriverMarker?.routeMatchFraction ?? 0
        );
        if (match) {
            displayPath = splitAssignedDriverRouteAtMatch(path, match.index, match.point);
        }
    }

    if (assignedDriverRoutePolyline) {
        assignedDriverRoutePolyline.setPath(displayPath);
        if (assignedDriverRoutePolyline.getMap?.() !== window.mapInstance) {
            assignedDriverRoutePolyline.setMap(window.mapInstance);
        }
    } else {
        assignedDriverRoutePolyline = new window.google.maps.Polyline({
            map: window.mapInstance,
            path: displayPath,
            strokeColor: "#16723a",
            strokeOpacity: 0.96,
            strokeWeight: 6,
            zIndex: 640
        });
    }

    const isDestinationLeg = Boolean(
        destinationPosition &&
        targetPosition &&
        Math.abs(targetPosition.lat - destinationPosition.lat) < 0.0001 &&
        Math.abs(targetPosition.lng - destinationPosition.lng) < 0.0001
    );

    const bounds = new window.google.maps.LatLngBounds();
    displayPath.forEach((point) => bounds.extend(point));
    bounds.extend(driverPosition);
    bounds.extend(targetPosition);
    if (isDestinationLeg && destinationPosition) {
        bounds.extend(destinationPosition);
    }

    if (!passengerFirstRouteFitComplete) {
        window.mapInstance.fitBounds(bounds, { top: 68, right: 45, bottom: 105, left: 45 });
        passengerFirstRouteFitComplete = true;

        if (!isDestinationLeg && driverPosition && targetPosition) {
            const distMeters = calculateDistanceMeters(driverPosition, targetPosition);
            if (distMeters <= 1500) {
                window.google.maps.event.addListenerOnce(window.mapInstance, "idle", () => {
                    const currentZoom = window.mapInstance.getZoom();
                    if (currentZoom < 15) {
                        window.mapInstance.setZoom(15.5);
                    }
                });
            }
        }
    }
}


function stopPassengerCameraAnimation() {
    if (passengerCameraAnimationFrame) {
        cancelAnimationFrame(passengerCameraAnimationFrame);
        passengerCameraAnimationFrame = null;
    }
}

let lastPassengerCameraPanAt = 0;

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

function updatePassengerNavigationCameraTracking(markerPosition, vehicleHeading, speedMps = 0) {
    if (!window.mapInstance || passengerUserInteracted || !passengerNavigationModeEnabled) return;

    const speedKmh = (speedMps || 0) * 3.6;
    const aheadMeters = Math.min(85, Math.max(45, speedKmh * 1.4));
    const forwardCenter = calculateForwardLookingCenter(markerPosition, vehicleHeading, aheadMeters);

    const now = performance.now();
    const bounds = window.mapInstance.getBounds?.();
    if (!bounds) {
        if (now - lastPassengerCameraPanAt > 1500) {
            window.mapInstance.panTo(forwardCenter);
            lastPassengerCameraPanAt = now;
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

    const elapsedSincePan = now - lastPassengerCameraPanAt;

    if (isOutsideSafeZone || (speedKmh > 5 && elapsedSincePan > 2400)) {
        const targetZoom = calculateOptimalNavZoom(speedKmh);
        const currentZoom = window.mapInstance.getZoom() || PASSENGER_NAV_CAMERA_ZOOM;
        if (Math.abs(currentZoom - targetZoom) >= 0.5) {
            window.mapInstance.setZoom(targetZoom);
        }
        window.mapInstance.panTo(forwardCenter);
        lastPassengerCameraPanAt = now;
    }
}

function updateAssignedDriverRouteProgressAtPosition(point) {
    if (!assignedDriverRoutePolyline || !Array.isArray(activeDriverRouteState.routePath) || activeDriverRouteState.routePath.length < 2 || !point) return;

    if (activeDriverRouteState.hasPassedDestination || activeDriverMarker?.isPastDestination) {
        assignedDriverRoutePolyline.setPath([]);
        return;
    }

    const routePath = activeDriverRouteState.routePath;
    const dest = routePath[routePath.length - 1];
    const prev = routePath[routePath.length - 2];
    const lastIdx = activeDriverMarker?.routeMatchIndex ?? -1;
    const nearEndZone = routePath.length <= 4 || lastIdx >= routePath.length - 4;
    const rawFrac = projectRawFractionOntoSegment(point, prev, dest);
    const distFromDest = calculateDistanceMeters(point, dest);
    if (nearEndZone && rawFrac > 1.02 && distFromDest > 6 && distFromDest <= 350) {
        // Vehicle has passed destination: latch state, hide green line, continue tracking vehicle
        activeDriverRouteState.hasPassedDestination = true;
        if (activeDriverMarker) activeDriverMarker.isPastDestination = true;
        assignedDriverRoutePolyline.setPath([]);
        return;
    }

    const match = matchPositionToRoute(
        point,
        routePath,
        lastIdx,
        activeDriverMarker?.heading ?? null,
        activeDriverMarker?.routeMatchFraction ?? 0
    );
    if (match && match.isPastDestination) {
        activeDriverRouteState.hasPassedDestination = true;
        if (activeDriverMarker) activeDriverMarker.isPastDestination = true;
        assignedDriverRoutePolyline.setPath([]);
        return;
    }

    // Check if vehicle is moving backward / reversing
    const markerHeading = activeDriverMarker?.heading;
    if (markerHeading != null && match && match.heading != null) {
        const headingDiff = Math.abs(shortestHeadingDelta(match.heading, markerHeading));
        if (headingDiff > 120) {
            // Reversing or moving backward: no green train
            assignedDriverRoutePolyline.setPath([]);
            return;
        }
    }

    const index = match && match.index >= 0 ? match.index : (activeDriverMarker?.routeMatchIndex ?? -1);
    if (index >= 0) {
        if (activeDriverMarker) {
            activeDriverMarker.routeMatchIndex = index;
            activeDriverMarker.routeMatchPoint = match?.point || point;
        }
        if (index >= routePath.length - 1) {
            assignedDriverRoutePolyline.setPath([]);
            return;
        }
        const remaining = [point].concat(routePath.slice(index + 1));
        if (remaining.length >= 2) {
            assignedDriverRoutePolyline.setPath(remaining);
        } else {
            assignedDriverRoutePolyline.setPath([]);
        }
    }
}

function applyPassengerNavigationCamera(position, heading, instant = false) {
    if (!window.mapInstance || !passengerNavigationModeEnabled || !position) return;
    if (!assignedDriverTrackingDriverId || !passengerFirstRouteFitComplete) return;

    stopPassengerCameraAnimation();
    const forwardCenter = calculateForwardLookingCenter(position, heading, 65);
    const targetZoom = calculateOptimalNavZoom(0);

    window.mapInstance.panTo(forwardCenter);
    if (Math.abs((window.mapInstance.getZoom() || PASSENGER_NAV_CAMERA_ZOOM) - targetZoom) >= 0.5) {
        window.mapInstance.setZoom(targetZoom);
    }
}

function resetPassengerCameraToOverview() {
    stopPassengerCameraAnimation();
    if (!window.mapInstance || !window.mapInstance.moveCamera) return;
    window.mapInstance.moveCamera({
        center: window.mapInstance.getCenter?.(),
        heading: 0,
        tilt: 0,
        zoom: window.mapInstance.getZoom() || 15
    });
    lastPassengerCameraHeading = 0;
}

function setPassengerNavigationMode(enabled) {
    passengerNavigationModeEnabled = enabled;
    rememberPassengerNavPreference(enabled);
    passengerNavToggleButton?.classList.toggle("is-active", enabled);
    passengerNavToggleButton?.setAttribute("aria-pressed", String(enabled));
    if (passengerNavToggleButton) {
        passengerNavToggleButton.title = enabled ? "Navigation mode: on (tap for map view)" : "Map view (tap for navigation mode)";
    }

    if (!window.mapInstance) return;
    if (enabled && assignedDriverTrackingDriverId && activeDriverMarker) {
        applyPassengerNavigationCamera(activeDriverMarker.marker?.position || activeDriverMarker, lastPassengerCameraHeading, true);
    } else {
        resetPassengerCameraToOverview();
    }
}

function ensurePassengerNavToggleButton(hostElement) {
    if (passengerNavToggleButton || !hostElement) return;

    passengerNavToggleButton = document.createElement("button");
    passengerNavToggleButton.type = "button";
    passengerNavToggleButton.className = "passenger-nav-toggle-btn";
    passengerNavToggleButton.setAttribute("aria-label", "Toggle navigation camera");
    passengerNavToggleButton.innerHTML = '<span class="passenger-nav-toggle-icon" aria-hidden="true"></span>';
    passengerNavToggleButton.addEventListener("click", () => setPassengerNavigationMode(!passengerNavigationModeEnabled));
    hostElement.appendChild(passengerNavToggleButton);
    setPassengerNavigationMode(passengerNavigationModeEnabled);
}

let passengerUserInteracted = false;
let passengerUserInteractionTimer = null;
let passengerRecenterButton = null;

function setPassengerMapInteracted(interacted) {
    passengerUserInteracted = Boolean(interacted);
    if (passengerRecenterButton) {
        passengerRecenterButton.classList.toggle("d-none", !passengerUserInteracted || !assignedDriverTrackingDriverId);
    }
    if (passengerUserInteracted) {
        if (passengerUserInteractionTimer) clearTimeout(passengerUserInteractionTimer);
        passengerUserInteractionTimer = setTimeout(() => {
            passengerUserInteracted = false;
            if (passengerRecenterButton) passengerRecenterButton.classList.add("d-none");
        }, 15000);
    }
}

function ensurePassengerRecenterButton(hostElement) {
    if (passengerRecenterButton || !hostElement) return;

    passengerRecenterButton = document.createElement("button");
    passengerRecenterButton.type = "button";
    passengerRecenterButton.className = "passenger-recenter-btn d-none";
    passengerRecenterButton.setAttribute("aria-label", "Recenter on driver");
    passengerRecenterButton.innerHTML = `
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
    passengerRecenterButton.addEventListener("click", () => {
        setPassengerMapInteracted(false);
        if (activeDriverMarker?.marker && window.mapInstance) {
            const pos = activeDriverMarker.marker.getPosition();
            if (pos) {
                applyPassengerNavigationCamera({ lat: pos.lat(), lng: pos.lng() }, activeDriverMarker.heading, true);
            }
        }
    });
    hostElement.appendChild(passengerRecenterButton);
}


let passengerInitialDiscoveryFitComplete = false;

function maybeFitDiscoveryViewport(eligibleMarkerList) {
    if (passengerInitialDiscoveryFitComplete || !window.mapInstance || !window.google?.maps) return;
    if (assignedDriverTrackingDriverId) return;
    if (!eligibleMarkerList || eligibleMarkerList.length === 0) return;

    const center = { lat: Number(userLatitude || 23.8315), lng: Number(userLongitude || 91.2868) };
    const bounds = new window.google.maps.LatLngBounds();
    bounds.extend(center);

    const closestDrivers = eligibleMarkerList.slice(0, 8);
    closestDrivers.forEach((driver) => {
        if (driver.raw) bounds.extend(driver.raw);
    });

    passengerInitialDiscoveryFitComplete = true;

    window.mapInstance.fitBounds(bounds, { top: 60, right: 40, bottom: 90, left: 40 });

    window.google.maps.event.addListenerOnce(window.mapInstance, "idle", () => {
        const zoom = window.mapInstance?.getZoom?.();
        if (zoom != null) {
            if (zoom < 12.5) {
                window.mapInstance.setZoom(12.5);
            } else if (zoom > 16) {
                window.mapInstance.setZoom(16);
            }
        }
    });
}

function syncGlobalDriverMarkerVisibility() {
    if (!window.mapInstance) return;

    if (assignedDriverTrackingDriverId) {
        // When a specific driver has been assigned, hide all other global vehicle icons and clusters
        clearClusterMarkers();
        globalDriverMarkers.forEach((existing) => {
            existing.marker?.setMap?.(null);
        });
        if (vehicleLegendElement) {
            vehicleLegendElement.classList.add("d-none");
        }
        return;
    }

    const center = { lat: Number(userLatitude || 23.8315), lng: Number(userLongitude || 91.2868) };
    const markerList = [];
    const activeServiceId = (window.selectedRideService?.id || "").toLowerCase();

    globalDriverMarkers.forEach((existing, driverId) => {
        const raw = existing.rawPosition || (existing.marker?.getPosition ? { lat: existing.marker.getPosition().lat(), lng: existing.marker.getPosition().lng() } : null);
        if (!raw || !Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) return;
        const dist = calculateDistanceMeters(center, raw);

        // Discovery radius limit (12km)
        if (dist > 12000) return;

        const vehicleType = (existing.vehicleType || "auto").toLowerCase();

        // Apply service filter if selected:
        if (activeServiceId === "bike") {
            if (vehicleType.includes("auto") || vehicleType.includes("rickshaw") || vehicleType.includes("tuk")) {
                return;
            }
        } else if (activeServiceId === "auto" || activeServiceId === "share") {
            if (!vehicleType.includes("auto") && !vehicleType.includes("rickshaw") && !vehicleType.includes("tuk")) {
                return;
            }
        }

        markerList.push({
            driverId,
            existing,
            dist,
            vehicleType,
            raw
        });
    });

    // Sort available drivers by proximity to user location
    markerList.sort((a, b) => a.dist - b.dist);

    const currentZoom = window.mapInstance.getZoom?.() ?? 15;

    // At low zoom (<= 13): render clusters
    // At street zoom (>= 14): render individual markers with spiderfying
    if (currentZoom <= 13) {
        clearClusterMarkers();

        const CLUSTER_DISTANCE_METERS = 1500;
        const clusters = [];

        markerList.forEach((item) => {
            let placed = false;
            for (const cluster of clusters) {
                if (calculateDistanceMeters(cluster.center, item.raw) <= CLUSTER_DISTANCE_METERS) {
                    cluster.items.push(item);
                    const total = cluster.items.length;
                    cluster.center = {
                        lat: (cluster.center.lat * (total - 1) + item.raw.lat) / total,
                        lng: (cluster.center.lng * (total - 1) + item.raw.lng) / total
                    };
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                clusters.push({
                    center: { lat: item.raw.lat, lng: item.raw.lng },
                    items: [item]
                });
            }
        });

        const clusteredDriverIds = new Set();
        clusters.forEach((cluster) => {
            if (cluster.items.length > 1) {
                cluster.items.forEach((item) => clusteredDriverIds.add(item.driverId));
                const clusterOverlay = new VehicleClusterMarkerOverlay({
                    map: window.mapInstance,
                    position: cluster.center,
                    count: cluster.items.length,
                    onClusterClick: (pos) => {
                        if (window.mapInstance) {
                            const targetZoom = Math.min((window.mapInstance.getZoom() || 13) + 2, 16);
                            window.mapInstance.setZoom(targetZoom);
                            window.mapInstance.panTo(pos);
                        }
                    }
                });
                activeClusterMarkers.push(clusterOverlay);
            }
        });

        markerList.forEach(({ driverId, existing, raw }) => {
            if (clusteredDriverIds.has(driverId)) {
                if (existing.currentMap !== null) {
                    existing.currentMap = null;
                    existing.marker?.setMap?.(null);
                }
            } else {
                existing.marker?.setPosition?.(raw);
                if (existing.currentMap !== window.mapInstance) {
                    existing.currentMap = window.mapInstance;
                    existing.marker?.setMap?.(window.mapInstance);
                }
            }
        });

        const visibleMarkerIds = new Set(markerList.map((m) => m.driverId));
        globalDriverMarkers.forEach((existing, driverId) => {
            if (!visibleMarkerIds.has(driverId)) {
                if (existing.currentMap !== null) {
                    existing.currentMap = null;
                    existing.marker?.setMap?.(null);
                }
            }
        });
    } else {
        clearClusterMarkers();

        const visibleDriverIds = new Set(markerList.map((m) => m.driverId));

        markerList.forEach(({ driverId, existing, raw }) => {
            const adjustedPos = adjustForMarkerOverlap(raw, existing.heading, driverId, visibleDriverIds);
            existing.marker?.setPosition?.(adjustedPos);

            const targetMap = window.mapInstance;
            if (existing.currentMap !== targetMap) {
                existing.currentMap = targetMap;
                existing.marker?.setMap?.(targetMap);
            }
        });

        globalDriverMarkers.forEach((existing, driverId) => {
            if (!visibleDriverIds.has(driverId)) {
                if (existing.currentMap !== null) {
                    existing.currentMap = null;
                    existing.marker?.setMap?.(null);
                }
            }
        });
    }

    maybeFitDiscoveryViewport(markerList);

    if (vehicleLegendElement) {
        vehicleLegendElement.classList.remove("d-none");
    }
}

function setGlobalDriverMarkerVisibility(driverId, existing) {
    syncGlobalDriverMarkerVisibility();
}
window.syncGlobalDriverMarkerVisibility = syncGlobalDriverMarkerVisibility;

const PASSENGER_MAX_PLAUSIBLE_SPEED_MPS = 45; // ~162 km/h
const PASSENGER_OUTLIER_CONFIRM_RADIUS_METERS = 60;
let passengerDriverPendingOutlier = null;
// performance.now() based - tracks time between accepted fixes for speed calculation
let passengerDriverLastAcceptedFixAt = null;
// epoch ms based - for ordering Firestore timestamps
let passengerDriverLastAcceptedEpochMs = 0;
let passengerDriverLastAcceptedRaw = null;

function filterAssignedDriverPositionOutlier(rawPosition, nowMs, sourceTimestampEpochMs = 0) {
    // Reject stale out-of-order Firestore packets using wall-clock epoch ms
    if (sourceTimestampEpochMs > 0) {
        if (sourceTimestampEpochMs < passengerDriverLastAcceptedEpochMs) {
            // Reject stale out-of-order packet
            return null;
        }
    }

    if (!passengerDriverLastAcceptedRaw) {
        if (sourceTimestampEpochMs > 0) passengerDriverLastAcceptedEpochMs = sourceTimestampEpochMs;
        passengerDriverLastAcceptedFixAt = nowMs;
        passengerDriverLastAcceptedRaw = rawPosition;
        return rawPosition;
    }

    const lastKnown = passengerDriverLastAcceptedRaw;
    let elapsedSeconds;
    if (sourceTimestampEpochMs > 0 && passengerDriverLastAcceptedEpochMs > 0) {
        const deltaSource = (sourceTimestampEpochMs - passengerDriverLastAcceptedEpochMs) / 1000;
        elapsedSeconds = deltaSource >= 0.2 ? deltaSource : Math.max(0.5, (nowMs - (passengerDriverLastAcceptedFixAt || nowMs)) / 1000);
    } else {
        elapsedSeconds = passengerDriverLastAcceptedFixAt
            ? Math.max(0.5, (nowMs - passengerDriverLastAcceptedFixAt) / 1000)
            : 3;
    }

    const jumpDistanceMeters = calculateDistanceMeters(lastKnown, rawPosition);
    const impliedSpeedMps = jumpDistanceMeters / elapsedSeconds;

    if (impliedSpeedMps <= PASSENGER_MAX_PLAUSIBLE_SPEED_MPS) {
        passengerDriverPendingOutlier = null;
        if (sourceTimestampEpochMs > 0) passengerDriverLastAcceptedEpochMs = sourceTimestampEpochMs;
        passengerDriverLastAcceptedFixAt = nowMs;
        passengerDriverLastAcceptedRaw = rawPosition;
        return rawPosition;
    }

    if (passengerDriverPendingOutlier
        && calculateDistanceMeters(passengerDriverPendingOutlier, rawPosition) <= PASSENGER_OUTLIER_CONFIRM_RADIUS_METERS) {
        passengerDriverPendingOutlier = null;
        if (sourceTimestampEpochMs > 0) passengerDriverLastAcceptedEpochMs = sourceTimestampEpochMs;
        passengerDriverLastAcceptedFixAt = nowMs;
        passengerDriverLastAcceptedRaw = rawPosition;
        return rawPosition;
    }

    passengerDriverPendingOutlier = rawPosition;
    // Return last known raw position to hold the marker in place
    return lastKnown;
}

function adjustForMarkerOverlap(position, heading, driverId = "", visibleDriverIds = null) {
    if (!position || !Number.isFinite(position.lat) || !Number.isFinite(position.lng)) return position;

    // Never displace the assigned driver's vehicle marker during live tracking
    if (assignedDriverTrackingDriverId) {
        return position;
    }

    let adjustedLat = position.lat;
    let adjustedLng = position.lng;

    // Dispersion / De-conflict against other co-located idle vehicle markers on the map
    if (driverId && globalDriverMarkers.size > 1) {
        const CO_LOCATED_RADIUS_METERS = 35;
        const nearbyIds = [];

        globalDriverMarkers.forEach((otherData, otherId) => {
            if (otherId === driverId) return;
            if (visibleDriverIds && !visibleDriverIds.has(otherId)) return;
            const raw = otherData.rawPosition;
            if (!raw || !Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) return;
            if (calculateDistanceMeters(position, raw) <= CO_LOCATED_RADIUS_METERS) {
                nearbyIds.push(otherId);
            }
        });

        if (!nearbyIds.includes(driverId)) nearbyIds.push(driverId);

        const n = nearbyIds.length;
        if (n > 1) {
            nearbyIds.sort(); // Stable deterministic ordering to eliminate jitter
            const index = nearbyIds.indexOf(driverId);
            if (index >= 0) {
                let dispersionRadiusMeters;
                let angle;

                if (n <= 8) {
                    // Single ring for up to 8 co-located drivers
                    dispersionRadiusMeters = 24 + n * 2;
                    angle = (index / n) * 2 * Math.PI;
                } else {
                    // Multi-ring concentric spiderfying for >8 co-located drivers
                    if (index < 6) {
                        dispersionRadiusMeters = 28;
                        angle = (index / 6) * 2 * Math.PI;
                    } else {
                        const outerTotal = n - 6;
                        const outerIndex = index - 6;
                        dispersionRadiusMeters = 54;
                        angle = (outerIndex / outerTotal) * 2 * Math.PI + (Math.PI / outerTotal);
                    }
                }

                const earthRadius = 6371000;
                const deltaLat = (dispersionRadiusMeters * Math.cos(angle) / earthRadius) * (180 / Math.PI);
                const deltaLng = (dispersionRadiusMeters * Math.sin(angle) / (earthRadius * Math.cos(position.lat * Math.PI / 180))) * (180 / Math.PI);
                adjustedLat += deltaLat;
                adjustedLng += deltaLng;
            }
        }
    }

    return { lat: adjustedLat, lng: adjustedLng };
}

function resolveDriverRenderState(existing, rawPosition, driver, routePath = [], driverId = "") {
    let position = rawPosition;
    let docHeading = getDriverDocumentHeading(driver);
    let heading = docHeading;
    let matchedRouteHeading = null;
    let routeMatchIndex = existing?.routeMatchIndex ?? -1;
    let routeMatchFraction = existing?.routeMatchFraction ?? 0;
    let routeMatchPoint = null;

    const previousPosition = existing?.marker?.getPosition?.();
    const prevPosObj = previousPosition ? { lat: previousPosition.lat(), lng: previousPosition.lng() } : null;
    // Compare raw-to-raw for movement detection and motion bearing so road-snap offsets
    // never produce false perpendicular 90-degree headings!
    const prevRawObj = existing?.lastRawPosition || existing?.rawPosition || prevPosObj;
    const rawMoveDist = prevRawObj ? calculateDistanceMeters(prevRawObj, rawPosition) : 0;
    const rawSpeed = driver?.driverSpeed != null && driver?.driverSpeed !== "" ? Number(driver.driverSpeed) : null;
    const hasValidSpeed = rawSpeed !== null && Number.isFinite(rawSpeed) && rawSpeed >= 0;
    const isMoving = hasValidSpeed
        ? (rawSpeed >= 0.8 && (prevRawObj == null || rawMoveDist >= 1.5))
        : (rawMoveDist >= DRIVER_HEADING_MIN_DISTANCE_METERS);

    if (existing) {
        existing.lastRawPosition = rawPosition;
    }

    // 1. Monotonic Road-Snapping: If routePath exists, snap vehicle onto the road polyline
    if (Array.isArray(routePath) && routePath.length >= 2) {
        const lastIdx = existing?.routeMatchIndex ?? -1;
        const lastFrac = existing?.routeMatchFraction ?? 0;
        const candidateHeading = (isMoving ? docHeading : null) ?? existing?.heading ?? docHeading ?? null;
        const alreadyPastDest = Boolean(
            activeDriverRouteState.hasPassedDestination
            || existing?.isPastDestination
            || driver?.destinationPassed
        );
        const destPt = routePath[routePath.length - 1];
        const distFromDest = destPt ? calculateDistanceMeters(rawPosition, destPt) : 0;

        if (alreadyPastDest && distFromDest > 6) {
            activeDriverRouteState.hasPassedDestination = true;
            position = rawPosition;
            routeMatchIndex = routePath.length - 1;
            routeMatchFraction = 1.0;
            routeMatchPoint = rawPosition;
            matchedRouteHeading = null;
            if (existing) {
                existing.routeMatchIndex = routeMatchIndex;
                existing.routeMatchFraction = 1.0;
                existing.routeMatchPoint = rawPosition;
                existing.offRouteCount = 0;
                existing.isPastDestination = true;
            }
        } else {
            const match = matchPositionToRoute(rawPosition, routePath, lastIdx, candidateHeading, lastFrac);
            if (match) {
                position = match.isPastDestination ? rawPosition : match.point;
                routeMatchIndex = match.index;
                routeMatchFraction = match.fraction ?? 0;
                routeMatchPoint = match.point;
                if (match.isPastDestination) {
                    activeDriverRouteState.hasPassedDestination = true;
                }
                if (existing) {
                    existing.routeMatchIndex = match.index;
                    existing.routeMatchFraction = routeMatchFraction;
                    existing.routeMatchPoint = match.point;
                    existing.offRouteCount = 0;
                    existing.isPastDestination = Boolean(match.isPastDestination);
                }
                if (match.heading != null && !match.isPastDestination) {
                    matchedRouteHeading = match.heading;
                }
            } else if (existing && existing.routeMatchIndex >= 0 && (existing.offRouteCount || 0) < 3) {
                // Sticky Route Hold: transient GPS spike outside snap corridor.
                // Hold vehicle on the route at its last valid segment rather than instantly jumping into fields/buildings!
                existing.offRouteCount = (existing.offRouteCount || 0) + 1;
                routeMatchIndex = existing.routeMatchIndex;
                routeMatchFraction = existing.routeMatchFraction ?? 0;
                routeMatchPoint = existing.routeMatchPoint || routePath[routeMatchIndex] || rawPosition;
                position = routeMatchPoint;
                matchedRouteHeading = existing.heading ?? null;
            } else {
                routeMatchIndex = -1;
                routeMatchFraction = 0;
                if (existing) {
                    existing.routeMatchIndex = -1;
                    existing.routeMatchFraction = 0;
                    existing.routeMatchPoint = null;
                    existing.offRouteCount = 0;
                }
            }
        }
    } else {
        routeMatchIndex = -1;
        routeMatchFraction = 0;
        if (existing) {
            existing.routeMatchIndex = -1;
            existing.routeMatchFraction = 0;
            existing.routeMatchPoint = null;
            existing.offRouteCount = 0;
        }
    }

    // 2. Authoritative Heading Determination & Stationary Noise Suppression
    if (!isMoving && prevPosObj && calculateDistanceMeters(prevPosObj, position) < DRIVER_MARKER_NOISE_FLOOR_METERS) {
        position = prevPosObj;
    }

    if (isMoving) {
        const motionBearing = (prevRawObj && rawMoveDist >= 2.5)
            ? calculateBearing(prevRawObj, rawPosition)
            : null;
        const reliableDocHeading = (docHeading != null && docHeading !== 0 && hasValidSpeed && rawSpeed >= 1.0) ? docHeading : null;
        heading = reliableDocHeading ?? motionBearing ?? matchedRouteHeading ?? existing?.heading ?? docHeading;
    } else if (existing?.heading != null) {
        // Stationary / low-speed: LOCK PREVIOUS HEADING! Never turn or spin in place from compass noise!
        heading = existing.heading;
    } else if (matchedRouteHeading != null) {
        heading = matchedRouteHeading;
    }

    // If starting from rest or heading is still uninitialized, point towards next route waypoint or target
    if (heading == null) {
        if (Array.isArray(routePath) && routePath.length >= 2) {
            const nextIdx = Math.min(routePath.length - 1, Math.max(1, (routeMatchIndex >= 0 ? routeMatchIndex + 1 : 1)));
            const routeBearing = calculateBearing(position, routePath[nextIdx]);
            if (routeBearing != null) heading = routeBearing;
        }
        if (heading == null && existing?.heading != null) {
            heading = existing.heading;
        }
    }

    const resolvedDriverId = driverId || driver?.driverId || driver?.id || "";
    // Do not pre-damp matchedRouteHeading by 0.45 because animateGlobalDriverMarker already
    // interpolates smoothly across frames and pre-damping causes a backward snap at progress=1.
    const finalHeading = matchedRouteHeading != null
        ? normalizeHeading(matchedRouteHeading)
        : (existing?.heading != null ? smoothHeading(existing.heading, heading, 0.55) : normalizeHeading(heading));
    const finalPosition = adjustForMarkerOverlap(position, finalHeading, resolvedDriverId);

    return { position: finalPosition, heading: finalHeading, routeMatchIndex, routeMatchFraction, routeMatchPoint };
}

function updateVehicleMarkerLegend() {
    const counts = { bike: 0, auto: 0, total: 0 };
    const activeDrivers = [];
    globalDriverMarkers.forEach((markerData) => {
        const vehicleType = markerData.vehicleType || "auto";
        counts[vehicleType] = (counts[vehicleType] || 0) + 1;
        counts.total += 1;
        activeDrivers.push(markerData);
    });

    if (vehicleLegendElement && vehicleLegendElement.parentElement) {
        vehicleLegendElement.remove();
        vehicleLegendElement = null;
    }

    window.dispatchEvent(new CustomEvent("nearby-drivers-updated", {
        detail: {
            bikeCount: counts.bike,
            autoCount: counts.auto,
            totalCount: counts.total,
            drivers: activeDrivers
        }
    }));
}

function clearPickupMarker() {
    if (passengerLocationAnimFrame) {
        cancelAnimationFrame(passengerLocationAnimFrame);
        passengerLocationAnimFrame = null;
    }
    if (userMarker) {
        if (typeof userMarker.setMap === "function") {
            userMarker.setMap(null);
        } else {
            removeMarker(userMarker);
        }
        userMarker = null;
    }
}

const CLEAN_MAP_POI_STYLES = [
    {
        featureType: "poi",
        elementType: "labels",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.business",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.attraction",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.medical",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.place_of_worship",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.school",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "poi.sports_complex",
        stylers: [{ visibility: "off" }]
    },
    {
        featureType: "transit",
        elementType: "labels.icon",
        stylers: [{ visibility: "off" }]
    }
];

export async function createRideMapSurface(hostElementOrId, options = {}) {
    const maps = await loadGoogleMaps();
    addGoogleMapStyles();

    const hostElement = typeof hostElementOrId === "string"
        ? document.getElementById(hostElementOrId)
        : hostElementOrId;

    if (!hostElement) {
        throw new Error("Map host element not found.");
    }

    const center = options.center || { lat: userLatitude, lng: userLongitude };
    hostElement.innerHTML = "";
    hostElement.classList.add("google-map-host");

    const wantsRotatableCamera = Boolean(options.enableCameraRotation);

    const map = new maps.Map(hostElement, {
        center: googleLatLngLiteral(center),
        zoom: options.zoom ?? 15,
        minZoom: options.minZoom ?? 8,
        maxZoom: options.maxZoom ?? 20,
        disableDefaultUI: options.disableDefaultUI ?? false,
        zoomControl: options.zoomControl ?? true,
        cameraControl: false,
        panControl: false,
        rotateControl: false,
        fullscreenControl: options.fullscreenControl ?? true,
        streetViewControl: false,
        gestureHandling: options.gestureHandling || "greedy",
        clickableIcons: true,
        ...(wantsRotatableCamera ? {
            renderingType: maps.RenderingType?.VECTOR || "VECTOR",
            heading: options.heading ?? 0,
            tilt: options.tilt ?? 0,
            headingInteractionEnabled: true,
            tiltInteractionEnabled: true
        } : {
            styles: CLEAN_MAP_POI_STYLES
        })
    });

    return {
        map,
        supportsCameraRotation: wantsRotatableCamera,
        destroy() {
            maps.event.clearInstanceListeners(map);
            hostElement.innerHTML = "";
            hostElement.classList.remove("google-map-host");
        }
    };
}

function decodePolyline(encoded = "") {
    let index = 0;
    let lat = 0;
    let lng = 0;
    const coordinates = [];

    while (index < encoded.length) {
        let result = 0;
        let shift = 0;
        let byte = null;

        do {
            byte = encoded.charCodeAt(index++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);

        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        result = 0;
        shift = 0;

        do {
            byte = encoded.charCodeAt(index++) - 63;
            result |= (byte & 0x1f) << shift;
            shift += 5;
        } while (byte >= 0x20);

        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        coordinates.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }

    return coordinates;
}

async function getUserLocation() {
    const pickupInput = document.getElementById("pickup-input");
    const fallback = readCachedPickupLocation() || getFallbackPickupLocation();

    try {
        const position = await getCurrentPosition({ enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
        const coords = {
            lat: position.coords.latitude,
            lng: position.coords.longitude,
            label: "Current location"
        };
        userLatitude = coords.lat;
        userLongitude = coords.lng;

        const placeholderValue = coords.label;
        if (pickupInput) pickupInput.value = placeholderValue;

        const geocoded = await reverseGeocodeLocation(coords.lat, coords.lng);
        const resolvedLabel = geocoded?.name || geocoded?.fullAddress || coords.label;
        coords.label = resolvedLabel;
        coords.fullAddress = geocoded?.fullAddress || "";
        coords.placeId = geocoded?.placeId || "";

        if (pickupInput && pickupInput.value === placeholderValue) {
            pickupInput.value = resolvedLabel;
        }

        rememberPickupLocation(coords, resolvedLabel);
        return coords;
    } catch (error) {
        userLatitude = fallback.lat;
        userLongitude = fallback.lng;
        if (pickupInput && !pickupInput.value) pickupInput.value = fallback.label;
        return fallback;
    }
}

class UserLocationMarkerOverlay {
    constructor({ map, position, title = "Your pickup location" }) {
        this.position = position;
        this.overlay = new window.google.maps.OverlayView();
        this.element = document.createElement("div");
        this.element.className = "user-location-overlay-marker";
        this.element.style.cssText = "position:absolute;width:42px;height:54px;pointer-events:none;z-index:950;will-change:transform;";

        // Concentric Ripple Container
        this.rippleWrap = document.createElement("div");
        this.rippleWrap.className = "user-location-ripple-wrap";
        this.rippleWrap.innerHTML = `
            <div class="user-location-ripple-ring ring-1"></div>
            <div class="user-location-ripple-ring ring-2"></div>
            <div class="user-location-ripple-ring ring-3"></div>
        `;
        this.element.appendChild(this.rippleWrap);

        // Pin Image (New Green Passenger Pin Icon)
        this.pinImg = document.createElement("img");
        this.pinImg.src = "/assets/icons/webicons/passenger-pickup-marker.png";
        this.pinImg.alt = "Pickup point";
        this.pinImg.className = "user-location-pin-img";
        this.pinImg.style.cssText = "width:42px;height:54px;object-fit:contain;position:relative;z-index:2;filter:drop-shadow(0 4px 10px rgba(0,0,0,0.35));pointer-events:auto;";
        this.pinImg.title = title;
        this.element.appendChild(this.pinImg);

        // Floating Pointed "You are here" Tag
        this.bubbleCard = document.createElement("div");
        this.bubbleCard.className = "user-location-bubble-card user-location-wobble";
        const tHere = (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') ? window.LiphtUpI18n.t('services.you_are_here') : "You are here";
        this.bubbleCard.innerHTML = `
            <span class="user-location-bubble-text" data-i18n="services.you_are_here">${tHere}</span>
            <div class="user-location-bubble-arrow"></div>
        `;
        this.element.appendChild(this.bubbleCard);

        const dropInput = document.getElementById("drop-input");
        if (dropInput && dropInput.value.trim()) {
            this.bubbleCard.classList.remove("user-location-wobble");
        }

        // Keep bubble visible and wobble until destination is set
        this.fadeTimer = null;

        this.overlay.onAdd = () => {
            const panes = this.overlay.getPanes();
            const targetPane = panes?.overlayMouseTarget || panes?.overlayLayer || panes?.floatPane;
            if (targetPane) {
                targetPane.appendChild(this.element);
            }
        };

        this.overlay.draw = () => this.draw();
        this.overlay.onRemove = () => {
            if (this.fadeTimer) clearTimeout(this.fadeTimer);
            this.element.remove();
        };
        this.overlay.setMap(map);
    }

    draw() {
        const projection = this.overlay.getProjection();
        if (!projection || !this.position) return;
        const lat = this.position.lat != null ? this.position.lat : (typeof this.position.latitude === "number" ? this.position.latitude : 0);
        const lng = this.position.lng != null ? this.position.lng : (typeof this.position.longitude === "number" ? this.position.longitude : 0);
        const latLng = new window.google.maps.LatLng(lat, lng);
        const point = projection.fromLatLngToDivPixel(latLng);
        if (!point) return;
        this.element.style.transform = `translate(${point.x - 21}px, ${point.y - 52}px)`;
    }

    setPosition(coords) {
        this.position = coords;
        this.draw();
    }

    stopRipple() {
        if (this.rippleWrap) {
            this.rippleWrap.classList.add("is-hidden");
            this.rippleWrap.style.display = "none";
        }
        if (this.bubbleCard) {
            this.bubbleCard.classList.add("is-faded");
            this.bubbleCard.style.display = "none";
            this.bubbleCard.remove();
            this.bubbleCard = null;
        }
    }

    setMap(map) {
        this.overlay.setMap(map);
    }

    getPosition() {
        const lat = this.position.lat != null ? this.position.lat : (typeof this.position.latitude === "number" ? this.position.latitude : 0);
        const lng = this.position.lng != null ? this.position.lng : (typeof this.position.longitude === "number" ? this.position.longitude : 0);
        return new window.google.maps.LatLng(lat, lng);
    }
}

function addPickupMarker(coords) {
    if (isPassengerTripPickedUp) return;
    clearPickupMarker();
    if (!window.mapInstance || !window.google?.maps) return;

    if (window.google.maps.OverlayView) {
        userMarker = new UserLocationMarkerOverlay({
            map: window.mapInstance,
            position: coords,
            title: "Your pickup location"
        });
    } else {
        const maps = getGoogleMaps();
        userMarker = makeMarker({
            map: window.mapInstance,
            position: googleLatLngLiteral(coords),
            title: "Your pickup location",
            icon: {
                url: "/assets/icons/webicons/passenger-pickup-marker.png",
                scaledSize: new maps.Size(42, 54),
                anchor: new maps.Point(21, 52)
            },
            zIndex: 1000
        });
    }
}

let passengerLocationWatchId = null;
let passengerLocationAnimFrame = null;
let passengerLastAcceptedPos = null;
let passengerLastAcceptedTimestamp = 0;
let passengerLastAccurateFixAt = 0;
let passengerPendingJumpOutlier = null;
let passengerFollowMode = false;
let isCustomPickupSelected = false;

function isValidCoordinate(lat, lng) {
    return Number.isFinite(lat) && Number.isFinite(lng)
        && lat >= -90 && lat <= 90
        && lng >= -180 && lng <= 180
        && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001);
}

function startPassengerLocationWatcher() {
    if (passengerLocationWatchId != null) return;

    try {
        passengerLocationWatchId = watchPosition(
            (position) => {
                handlePassengerLocationUpdate(position);
            },
            (error) => {
                console.warn("[map] Passenger location watch error:", error);
            },
            {
                enableHighAccuracy: true,
                maximumAge: 10000,
                timeout: 10000
            }
        );
    } catch (err) {
        console.warn("[map] Failed to start passenger location watcher:", err);
    }
}

function stopPassengerLocationWatcher() {
    if (passengerLocationWatchId != null) {
        clearWatch(passengerLocationWatchId);
        passengerLocationWatchId = null;
    }
    if (passengerLocationAnimFrame) {
        cancelAnimationFrame(passengerLocationAnimFrame);
        passengerLocationAnimFrame = null;
    }
    passengerPendingJumpOutlier = null;
}

function handlePassengerLocationUpdate(position) {
    if (!position || !position.coords) return;

    const lat = Number(position.coords.latitude);
    const lng = Number(position.coords.longitude);
    const accuracy = Number(position.coords.accuracy) || 0;
    const timestamp = Number(position.timestamp) || Date.now();
    const now = Date.now();

    // 1. Validate coordinate ranges
    if (!isValidCoordinate(lat, lng)) {
        return;
    }

    // 2. Reject stale out-of-order readings
    if (passengerLastAcceptedTimestamp > 0 && timestamp < passengerLastAcceptedTimestamp) {
        return;
    }

    // 3. Accuracy filter: if accuracy > 100m and we had a fix with accuracy < 50m within last 30s
    if (accuracy > 100 && (now - passengerLastAccurateFixAt) < 30000) {
        return;
    }

    const currentTarget = { lat, lng };

    // 4. Speed jump filter: reject implausible speed jumps (> 55 m/s)
    if (passengerLastAcceptedPos) {
        const elapsedSec = Math.max(0.2, (timestamp - passengerLastAcceptedTimestamp) / 1000);
        const jumpDistance = calculateDistanceMeters(passengerLastAcceptedPos, currentTarget);
        const impliedSpeed = jumpDistance / elapsedSec;

        if (impliedSpeed > 55) {
            if (passengerPendingJumpOutlier &&
                calculateDistanceMeters(passengerPendingJumpOutlier, currentTarget) <= 40) {
                // Confirmed second reading: accept teleporation / jump
                passengerPendingJumpOutlier = null;
            } else {
                passengerPendingJumpOutlier = currentTarget;
                return;
            }
        } else {
            passengerPendingJumpOutlier = null;
        }
    }

    passengerLastAcceptedTimestamp = timestamp;
    passengerLastAcceptedPos = currentTarget;
    if (accuracy > 0 && accuracy < 50) {
        passengerLastAccurateFixAt = now;
    }

    if (isPassengerTripPickedUp) {
        userLatitude = currentTarget.lat;
        userLongitude = currentTarget.lng;
        return;
    }

    // Preserve chosen pickup location during map pick or when custom pickup address was selected
    if (pickupMapPickMode) {
        return;
    }
    if (isCustomPickupSelected && !assignedDriverTrackingDriverId) {
        return;
    }

    animatePassengerMarker(currentTarget);
}

function animatePassengerMarker(targetPos) {
    if (isPassengerTripPickedUp) {
        userLatitude = targetPos.lat;
        userLongitude = targetPos.lng;
        return;
    }
    if (!userMarker) {
        addPickupMarker(targetPos);
        userLatitude = targetPos.lat;
        userLongitude = targetPos.lng;
        return;
    }

    const currentPos = userMarker.getPosition?.();
    const startLat = currentPos ? (typeof currentPos.lat === "function" ? currentPos.lat() : Number(currentPos.lat)) : targetPos.lat;
    const startLng = currentPos ? (typeof currentPos.lng === "function" ? currentPos.lng() : Number(currentPos.lng)) : targetPos.lng;

    const dist = calculateDistanceMeters({ lat: startLat, lng: startLng }, targetPos);
    if (dist < 0.5) {
        userMarker.setPosition(targetPos);
        userLatitude = targetPos.lat;
        userLongitude = targetPos.lng;
        return;
    }

    if (passengerLocationAnimFrame) {
        cancelAnimationFrame(passengerLocationAnimFrame);
        passengerLocationAnimFrame = null;
    }

    const durationMs = 600;
    const startTime = performance.now();

    const step = (time) => {
        const progress = Math.min(1, (time - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);

        const currentLat = startLat + (targetPos.lat - startLat) * eased;
        const currentLng = startLng + (targetPos.lng - startLng) * eased;
        const interp = { lat: currentLat, lng: currentLng };

        userMarker.setPosition(interp);
        userLatitude = currentLat;
        userLongitude = currentLng;

        if (progress < 1) {
            passengerLocationAnimFrame = requestAnimationFrame(step);
        } else {
            passengerLocationAnimFrame = null;
            userMarker.setPosition(targetPos);
            userLatitude = targetPos.lat;
            userLongitude = targetPos.lng;
        }
    };

    passengerLocationAnimFrame = requestAnimationFrame(step);

    // Decoupled camera: only pan if explicitly in follow mode
    if (passengerFollowMode && window.mapInstance) {
        window.mapInstance.panTo(googleLatLngLiteral(targetPos));
    }
}

window.startPassengerLocationWatcher = startPassengerLocationWatcher;
window.stopPassengerLocationWatcher = stopPassengerLocationWatcher;
window.handlePassengerLocationUpdate = handlePassengerLocationUpdate;

function inferDriverVehicleType(driver) {
    const text = [
        driver.vehicle_type,
        driver.vehicleType,
        driver.vehicle_model,
        driver.vehicleModel,
        driver.vehicleName
    ].filter(Boolean).join(" ").toLowerCase();

    if (text.includes("auto") || text.includes("rickshaw") || text.includes("tuk")) return "auto";
    return "bike";
}

function createDriverMarkerIcon(driver) {
    const maps = getGoogleMaps();
    const vehicleType = inferDriverVehicleType(driver);
    return {
        url: VEHICLE_MARKER_ASSETS[vehicleType],
        scaledSize: new maps.Size(48, 48),
        anchor: new maps.Point(24, 24)
    };
}

function getDriverDocumentHeading(driver) {
    return normalizeHeading(
        driver.driverHeading
        ?? driver.heading
        ?? driver.driverLocation?.heading
        ?? driver.driverLocation?.bearing
    );
}

function stopDriverMarkerCoast(existing) {
    if (existing.coastFrame) {
        cancelAnimationFrame(existing.coastFrame);
        existing.coastFrame = null;
    }
}

function beginDriverMarkerCoast(existing) {
    stopDriverMarkerCoast(existing);
    // Disabled dead-reckoning coasting extrapolation to prevent vehicle icons from drifting off-road into non-route areas
    return;
}

function animateGlobalDriverMarker(existing, targetPosition, targetHeading = null, routePath = [], prevRouteIndex = -1, targetRouteIndex = -1) {
    if (existing.animationFrame) cancelAnimationFrame(existing.animationFrame);
    stopDriverMarkerCoast(existing);

    const current = existing.marker.getPosition();
    const now0 = performance.now();
    if (!current || typeof requestAnimationFrame !== "function") {
        existing.marker.setPosition(targetPosition);
        if (targetHeading != null) existing.marker.setHeading?.(targetHeading);
        if (existing === activeDriverMarker && Array.isArray(activeDriverRouteState.routePath) && activeDriverRouteState.routePath.length >= 2) {
            updateAssignedDriverRouteProgressAtPosition(targetPosition);
        }
        existing.lastFixAt = now0;
        return;
    }

    const startPosition = { lat: current.lat(), lng: current.lng() };
    const latitudeDelta = targetPosition.lat - startPosition.lat;
    const longitudeDelta = targetPosition.lng - startPosition.lng;
    if (Math.abs(latitudeDelta) > 0.05 || Math.abs(longitudeDelta) > 0.05) {
        existing.marker.setPosition(targetPosition);
        if (targetHeading != null) existing.marker.setHeading?.(targetHeading);
        if (existing === activeDriverMarker && Array.isArray(activeDriverRouteState.routePath) && activeDriverRouteState.routePath.length >= 2) {
            updateAssignedDriverRouteProgressAtPosition(targetPosition);
        }
        existing.lastFixAt = now0;
        existing.lastMoveDistanceMeters = 0;
        existing.speedMetersPerSecond = 0;
        return;
    }

    const distanceMeters = calculateDistanceMeters(startPosition, targetPosition);
    existing.lastMoveDistanceMeters = distanceMeters;

    const startHeading = normalizeHeading(existing.marker?.heading ?? existing.heading ?? targetHeading);

    if (distanceMeters < 0.8) {
        existing.marker.setPosition(targetPosition);
        if (targetHeading != null) {
            existing.heading = smoothHeading(startHeading, targetHeading, 0.35);
            existing.marker.setHeading?.(existing.heading);
        }
        if (existing === activeDriverMarker && Array.isArray(activeDriverRouteState.routePath) && activeDriverRouteState.routePath.length >= 2) {
            updateAssignedDriverRouteProgressAtPosition(targetPosition);
        }
        existing.lastFixAt = now0;
        existing.speedMetersPerSecond = 0;
        return;
    }

    // Adaptive arrival interval using Exponential Moving Average (EMA)
    // Eliminates the 20% freeze stop between updates while maintaining responsiveness
    const sinceLastFix = existing.lastFixAt ? Math.max(150, now0 - existing.lastFixAt) : DRIVER_MARKER_ANIMATION_MS;
    existing.intervalEma = existing.intervalEma
        ? (existing.intervalEma * 0.65 + sinceLastFix * 0.35)
        : sinceLastFix;
    const duration = Math.min(DRIVER_MARKER_ANIMATION_MAX_MS, Math.max(DRIVER_MARKER_ANIMATION_MIN_MS, existing.intervalEma));
    existing.speedMetersPerSecond = duration > 0 ? distanceMeters / (duration / 1000) : 0;
    existing.lastFixAt = now0;

    // Build intermediate polyline waypoints if moving forward along an active route
    const routeAnimData = (Array.isArray(routePath) && routePath.length >= 2 && prevRouteIndex >= 0 && targetRouteIndex >= prevRouteIndex)
        ? buildRouteAnimationWaypoints(startPosition, targetPosition, routePath, prevRouteIndex, targetRouteIndex)
        : null;

    const startedAt = now0;
    const isAssignedActiveMarker = (existing === activeDriverMarker);

    const step = (now) => {
        const progress = Math.min(1, (now - startedAt) / duration);
        // Smooth linear-dominant interpolation prevents stop-and-go pulsing between consecutive updates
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
            framePosition = sphericalInterpolate(startPosition, targetPosition, eased);
        }
        existing.marker.setPosition(framePosition);

        // Synchronize route progress: erase travelled route directly behind current frame position
        if (isAssignedActiveMarker && Array.isArray(activeDriverRouteState.routePath) && activeDriverRouteState.routePath.length >= 2) {
            updateAssignedDriverRouteProgressAtPosition(framePosition);
        }

        let frameHeading = startHeading;
        const desiredHeading = (segHeading != null) ? segHeading : targetHeading;
        if (desiredHeading != null && startHeading != null) {
            const curDelta = shortestHeadingDelta(startHeading, desiredHeading);
            frameHeading = normalizeHeading(startHeading + (curDelta * eased));
            existing.marker.setHeading(frameHeading);
        } else if (desiredHeading != null) {
            frameHeading = desiredHeading;
            existing.marker.setHeading(frameHeading);
        }
        existing.heading = frameHeading;

        // Synchronize passenger camera smoothly during marker animation
        if (isAssignedActiveMarker && passengerNavigationModeEnabled && !passengerUserInteracted && window.mapInstance) {
            if (passengerFirstRouteFitComplete) {
                updatePassengerNavigationCameraTracking(framePosition, frameHeading, existing.speedMetersPerSecond);
            }
        }

        if (progress < 1) {
            existing.animationFrame = requestAnimationFrame(step);
        } else {
            const finalHeading = (segHeading != null ? segHeading : targetHeading) ?? frameHeading ?? existing.heading;
            existing.heading = finalHeading;
            existing.marker.setPosition(targetPosition);
            existing.marker.setHeading?.(existing.heading);
            existing.animationFrame = null;
            beginDriverMarkerCoast(existing);
        }
    };
    existing.animationFrame = requestAnimationFrame(step);
}

const DRIVER_LOCATION_VISIBLE_MS = 150 * 1000; // 2.5 minutes freshness window for live map presence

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

function isLiveDriverVisible(driver) {
    if (!driver) return false;
    const location = driver.driverLocation || driver.location || {};
    const lat = Number(location.lat);
    const lng = Number(location.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;

    if (driver.desiredAvailability === "offline" || driver.driverAvailability === "offline" || driver.isConnected === false) return false;

    const lastLocationAt = getTimestampMs(driver.lastLocationAt || driver.lastSeenAt || driver.updatedAt);
    if (!lastLocationAt) return false;

    return (Date.now() - lastLocationAt) <= DRIVER_LOCATION_VISIBLE_MS;
}

function upsertGlobalDriverMarker(driverId, driver) {
    if (!window.mapInstance) return;

    if (assignedDriverTrackingDriverId) {
        // When a specific driver is assigned, remove ALL idle global markers (including this one)
        // The assigned driver is tracked exclusively via the activeDriverMarker / handleAssignedDriverLocation pipeline
        const existing = globalDriverMarkers.get(driverId);
        if (existing) {
            if (existing.animationFrame) cancelAnimationFrame(existing.animationFrame);
            stopDriverMarkerCoast(existing);
            existing.marker?.setMap?.(null);
            removeMarker(existing.marker);
            globalDriverMarkers.delete(driverId);
        }
        return;
    }

    const location = driver.driverLocation || {};
    const rawPosition = {
        lat: Number(location.lat),
        lng: Number(location.lng)
    };
    const vehicleType = inferDriverVehicleType(driver);
    const existing = globalDriverMarkers.get(driverId);
    // For idle drivers, avoid snapping to stale historic routes to prevent position jittering
    const { position, heading } = resolveDriverRenderState(existing, rawPosition, driver, [], driverId);

    if (!existing) {
        const marker = new RotatingVehicleMarker({
            map: window.mapInstance,
            position,
            title: `${driver.name || "Online Driver"} - ${vehicleType}`,
            vehicleType,
            heading,
            zIndex: 500
        });

        globalDriverMarkers.set(driverId, {
            marker,
            vehicleType,
            heading,
            rawPosition,
            lastRawPosition: rawPosition,
            routeMatchIndex: -1,
            routeMatchFraction: 0,
            routeMatchPoint: null,
            animationFrame: null,
            coastFrame: null,
            lastFixAt: performance.now(),
            speedMetersPerSecond: 0
        });
        setGlobalDriverMarkerVisibility(driverId, globalDriverMarkers.get(driverId));
        updateVehicleMarkerLegend();
        return;
    }

    existing.rawPosition = rawPosition;
    animateGlobalDriverMarker(existing, position, heading);
    existing.marker.setTitle(`${driver.name || "Online Driver"} - ${vehicleType}`);
    if (existing.vehicleType !== vehicleType) {
        existing.marker.setVehicleType?.(vehicleType);
        existing.marker.setIcon?.(createDriverMarkerIcon(driver));
        existing.vehicleType = vehicleType;
        updateVehicleMarkerLegend();
    }
    if (heading != null && !existing.animationFrame) {
        existing.heading = heading;
        existing.marker.setHeading?.(heading);
    }
}

function removeGlobalDriverMarker(driverId) {
    const existing = globalDriverMarkers.get(driverId);
    if (!existing) return;
    if (existing.animationFrame) cancelAnimationFrame(existing.animationFrame);
    stopDriverMarkerCoast(existing);
    removeMarker(existing.marker);
    globalDriverMarkers.delete(driverId);
    updateVehicleMarkerLegend();
}

function clearGlobalDriverMarkers() {
    clearClusterMarkers();
    Array.from(globalDriverMarkers.keys()).forEach(removeGlobalDriverMarker);
}

function resetActiveDriverRouteState() {
    activeDriverRouteState = {
        driverId: "",
        targetKey: "",
        routePath: [],
        lastPolyline: "",
        lastRoutePosition: null,
        lastRouteAt: 0,
        routeRequestInFlight: false,
        queuedDetail: null,
        hasPassedDestination: false
    };
}

function clearActiveDriverMarker(event) {
    if (activeDriverMarker?.animationFrame) cancelAnimationFrame(activeDriverMarker.animationFrame);
    if (activeDriverMarker) stopDriverMarkerCoast(activeDriverMarker);
    removeMarker(activeDriverMarker?.marker);
    activeDriverMarker = null;
    passengerDriverPendingOutlier = null;
    passengerDriverLastAcceptedFixAt = null;
    passengerDriverLastAcceptedRaw = null;
    const finishedRideId = String(event?.detail?.rideId || assignedDriverTrackingRideId || "").trim();
    if (finishedRideId) {
        lastCompletedRideId = finishedRideId;
        completedRideIds.add(finishedRideId);
        if (completedRideIds.size > 100) {
            const oldest = completedRideIds.values().next().value;
            completedRideIds.delete(oldest);
        }
    }
    assignedDriverTrackingDriverId = "";
    assignedDriverTrackingRideId = "";
    passengerFirstRouteFitComplete = false;
    resetPassengerCameraToOverview();
    clearAssignedDriverRoute();
    clearRouteAndDestination();
    resetActiveDriverRouteState();
    syncGlobalDriverMarkerVisibility();
}

function getActiveRideTarget(detail = {}) {
    const status = detail.rideStatus || detail.status || "";
    const isDestinationLeg = status === "started" || status === "en_route";
    const target = isDestinationLeg
        ? normalizeCoordinatePair(detail.drop_lat, detail.drop_lng)
        : normalizeCoordinatePair(detail.pickup_lat, detail.pickup_lng);

    if (!Number.isFinite(target.lat) || !Number.isFinite(target.lng)) return null;
    return target;
}

// Validates that a backend-supplied encoded polyline belongs to the active leg
// (never using the Pickup->Drop `route_polyline` during the Driver->Pickup leg)
// and that the driver is currently on or near that polyline (within 75m).
// When the driver takes a different road or is in background mode without live
// polyline updates, this returns null so `refreshActiveDriverRoute` fetches the
// real live road route via `fetchRoadRouteDetails(position, target)`.
function selectValidBackendRoute(detail, position, target) {
    if (!detail || !position) return null;
    const status = String(detail.rideStatus || detail.status || "").toLowerCase();
    const isDestinationLeg = status === "started" || status === "en_route";
    const expectedLeg = isDestinationLeg ? "destination" : "pickup";
    const isShareRide = detail.rideType === "share" && Boolean(detail.parentTripId || detail.sharedInfo?.parentTripId);

    const candidates = [];
    if (detail.sharedInfo?.routePolyline) {
        candidates.push({ poly: detail.sharedInfo.routePolyline, checkTargetEnd: false });
    }
    if (detail.routePolyline) {
        const legTag = detail.routePolylineLeg ? String(detail.routePolylineLeg).toLowerCase() : "";
        if (!legTag || legTag === expectedLeg) {
            candidates.push({ poly: detail.routePolyline, checkTargetEnd: !isShareRide });
        }
    }
    // Only consider `route_polyline` (the pre-booked Pickup -> Drop polyline) during the destination leg
    if (isDestinationLeg && detail.route_polyline) {
        candidates.push({ poly: detail.route_polyline, checkTargetEnd: !isShareRide });
    }

    for (const candidate of candidates) {
        const decoded = decodePolyline(candidate.poly);
        if (!Array.isArray(decoded) || decoded.length < 2) continue;
        if (candidate.checkTargetEnd && target) {
            const endPt = decoded[decoded.length - 1];
            if (calculateDistanceMeters(endPt, target) > 600) {
                continue;
            }
        }
        const match = matchPositionToRoute(position, decoded, -1);
        if (match && match.distanceMeters <= ROUTE_SNAP_HYSTERESIS_METERS) {
            return { polyline: candidate.poly, routePath: decoded, match };
        }
    }
    return null;
}

async function refreshActiveDriverRoute(detail, position, target) {
    const driverId = detail.driver_id || detail.driverId || "assigned";
    const targetKey = `${driverId}:${target.lat}:${target.lng}`;
    const destinationPosition = upsertRideDestinationMarker(detail);
    const targetChanged = activeDriverRouteState.targetKey !== targetKey;
    const moved = calculateDistanceMeters(activeDriverRouteState.lastRoutePosition, position);
    const elapsed = Date.now() - activeDriverRouteState.lastRouteAt;

    if (targetChanged) {
        activeDriverRouteState.routePath = [];
        activeDriverRouteState.lastPolyline = "";
        activeDriverRouteState.lastRoutePosition = null;
        activeDriverRouteState.lastRouteAt = 0;
        activeDriverRouteState.hasPassedDestination = false;
        passengerFirstRouteFitComplete = false;
        if (activeDriverMarker) {
            activeDriverMarker.routeMatchIndex = -1;
            activeDriverMarker.routeMatchFraction = 0;
            activeDriverMarker.routeMatchPoint = null;
            activeDriverMarker.isPastDestination = false;
        }
    }

    const isShareRide = detail.rideType === "share" && Boolean(detail.parentTripId || detail.sharedInfo?.parentTripId);
    const validBackend = selectValidBackendRoute(detail, position, target);
    if (validBackend) {
        const polyChanged = activeDriverRouteState.lastPolyline !== validBackend.polyline || targetChanged || !activeDriverRouteState.routePath.length;
        activeDriverRouteState.driverId = driverId;
        activeDriverRouteState.targetKey = targetKey;
        activeDriverRouteState.routePath = validBackend.routePath;
        activeDriverRouteState.lastPolyline = validBackend.polyline;
        activeDriverRouteState.lastRoutePosition = position;
        activeDriverRouteState.lastRouteAt = Date.now();
        if (polyChanged) {
            drawAssignedDriverRoute(validBackend.routePath, position, target, destinationPosition);
        }
        if (isShareRide && detail.sharedInfo?.nextPickup) {
            renderPassengerNextPickup(detail.sharedInfo.nextPickup, position);
        }
        if (detail.status === "started" || detail.status === "en_route" || detail.rideStatus === "started" || detail.rideStatus === "en_route") {
            clearPickupMarker();
        }
        renderAssignedDriverTracking(null, calculateDistanceMeters(position, target) / 1000);
        return;
    }

    if (isShareRide && detail.sharedInfo) {
        renderPassengerNextPickup(detail.sharedInfo.nextPickup, position);
        if (detail.status === "started" || detail.status === "en_route" || detail.rideStatus === "started" || detail.rideStatus === "en_route") {
            clearPickupMarker();
        }
    }

    // Check if the driver is still on our currently cached routePath for this target
    const existingMatch = (!targetChanged && activeDriverRouteState.routePath.length >= 2)
        ? matchPositionToRoute(position, activeDriverRouteState.routePath, activeDriverMarker?.routeMatchIndex ?? -1)
        : null;
    if (existingMatch && existingMatch.distanceMeters <= ROUTE_SNAP_HYSTERESIS_METERS) {
        return;
    }

    // Driver is either on a new leg without a backend route or has deviated off the current route:
    // throttle live Directions API recalculation to once every 6 seconds.
    if (!targetChanged && activeDriverRouteState.lastRouteAt > 0 && elapsed < 6000) {
        return;
    }
    if (!targetChanged && activeDriverRouteState.lastRoutePosition && moved < 10 && activeDriverRouteState.routePath.length >= 2) {
        return;
    }

    if (activeDriverRouteState.routeRequestInFlight) {
        activeDriverRouteState.queuedDetail = detail;
        return;
    }

    activeDriverRouteState.routeRequestInFlight = true;
    const hadRoutePath = activeDriverRouteState.routePath.length > 0;
    try {
        const routeDetails = await fetchRoadRouteDetails(position, target);

        if (!routeDetails?.routePath?.length) {
            const straightLineDistanceKm = calculateDistanceMeters(position, target) / 1000;
            drawAssignedDriverRoute([], position, target, destinationPosition);
            if (detail.status === "started" || detail.status === "en_route" || detail.rideStatus === "started" || detail.rideStatus === "en_route") {
                clearPickupMarker();
            }
            renderAssignedDriverTracking(routeDetails, straightLineDistanceKm);
            return;
        }

        activeDriverRouteState.driverId = driverId;
        activeDriverRouteState.targetKey = targetKey;
        activeDriverRouteState.routePath = routeDetails.routePath;
        activeDriverRouteState.lastPolyline = "";
        activeDriverRouteState.lastRoutePosition = position;
        activeDriverRouteState.lastRouteAt = Date.now();

        if (activeDriverMarker) {
            activeDriverMarker.routeMatchIndex = -1;
            activeDriverMarker.routeMatchFraction = 0;
            activeDriverMarker.routeMatchPoint = null;
            const latestRaw = activeDriverMarker.lastRawPosition || position;
            const snapped = resolveDriverRenderState(activeDriverMarker, latestRaw, detail, routeDetails.routePath, driverId);
            animateGlobalDriverMarker(activeDriverMarker, snapped.position, snapped.heading, routeDetails.routePath, -1, snapped.routeMatchIndex);
        }

        drawAssignedDriverRoute(routeDetails.routePath, position, target, destinationPosition);
        if (!hadRoutePath) assignedDriverLastDistanceKm = null;
        if (detail.status === "started" || detail.status === "en_route" || detail.rideStatus === "started" || detail.rideStatus === "en_route") {
            clearPickupMarker();
        }
        renderAssignedDriverTracking(routeDetails);
    } catch (error) {
        console.warn("Assigned driver route heading lookup failed:", error);
        const straightLineDistanceKm = calculateDistanceMeters(position, target) / 1000;
        drawAssignedDriverRoute([], position, target, destinationPosition);
        if (detail.status === "started" || detail.status === "en_route" || detail.rideStatus === "started" || detail.rideStatus === "en_route") {
            clearPickupMarker();
        }
        renderAssignedDriverTracking(null, straightLineDistanceKm);
    } finally {
        activeDriverRouteState.routeRequestInFlight = false;
        const queuedDetail = activeDriverRouteState.queuedDetail;
        activeDriverRouteState.queuedDetail = null;
        if (queuedDetail) {
            handleAssignedDriverLocation({ detail: queuedDetail });
        }
    }
}

async function handleAssignedDriverLocation(event) {
    const detail = event.detail || {};
    if (!window.mapInstance) {
        pendingAssignedDriverDetail = detail;
        return;
    }
    const locStatus = detail.status || detail.rideStatus;
    if (["started", "en_route"].includes(locStatus) || Boolean(detail.pinVerifiedAt)) {
        isPassengerTripPickedUp = true;
        clearPickupMarker();
    }

    const eventRideId = String(detail.rideId || detail.ride_id || "").trim();
    if (eventRideId && (completedRideIds.has(eventRideId) || (lastCompletedRideId && eventRideId === lastCompletedRideId))) {
        return; // Discard late arriving event from previously completed ride
    }
    if (assignedDriverTrackingRideId && eventRideId && eventRideId !== assignedDriverTrackingRideId) {
        return; // Discard event from another ride while tracking active ride
    }
    if (eventRideId && !assignedDriverTrackingRideId) {
        assignedDriverTrackingRideId = eventRideId;
    }

    const location = detail.driverLocation || detail;
    const rawPosition = {
        lat: Number(location.lat),
        lng: Number(location.lng)
    };
    if (!Number.isFinite(rawPosition.lat) || !Number.isFinite(rawPosition.lng)) return;

    const sourceTimestamp = getTimestampMs(
        detail.driverLocationUpdatedAt 
        || detail.lastClientTimestampMs
        || detail.clientTimestampMs
        || detail.lastLocationAt 
        || detail.updatedAt 
        || location.updatedAt 
        || location.timestamp
    );

    const nowMs = performance.now();
    const filteredPosition = filterAssignedDriverPositionOutlier(rawPosition, nowMs, sourceTimestamp);
    if (!filteredPosition) {
        // Discarded stale or unconfirmed outlier
        return;
    }

    const vehicleType = inferDriverVehicleType(detail);
    const target = getActiveRideTarget(detail);
    const driverId = detail.driver_id || detail.driverId || "assigned";
    assignedDriverTrackingDriverId = driverId;
    syncGlobalDriverMarkerVisibility();

    // Clear pre-booking route/destination only ONCE on initial marker creation (before marker exists)
    // Do NOT clear on every tick — that destroys destinationMarker every GPS update causing heading jitter
    if (!activeDriverMarker) {
        clearRouteAndDestination();
    }

    // Ensure destination marker is placed or kept, never destroyed during live tracking
    const destinationPosition = upsertRideDestinationMarker(detail);

    // Remove the assigned driver from global idle markers map (they are tracked separately now)
    const existingGlobal = driverId ? globalDriverMarkers.get(driverId) : null;
    if (existingGlobal) {
        if (existingGlobal.animationFrame) cancelAnimationFrame(existingGlobal.animationFrame);
        stopDriverMarkerCoast(existingGlobal);
        existingGlobal.marker?.setMap?.(null);
        removeMarker(existingGlobal.marker);
        globalDriverMarkers.delete(driverId);
    }

    const existing = activeDriverMarker;
    if (target) {
        const targetKey = `${driverId}:${target.lat}:${target.lng}`;
        if (activeDriverRouteState.targetKey !== targetKey) {
            activeDriverRouteState.routePath = [];
            activeDriverRouteState.lastPolyline = "";
            activeDriverRouteState.hasPassedDestination = false;
            if (existing) {
                existing.routeMatchIndex = -1;
                existing.routeMatchFraction = 0;
                existing.routeMatchPoint = null;
                existing.isPastDestination = false;
            }
        }
        const validBackend = selectValidBackendRoute(detail, filteredPosition, target);
        if (validBackend && (!activeDriverRouteState.routePath.length || activeDriverRouteState.lastPolyline !== validBackend.polyline)) {
            activeDriverRouteState.driverId = driverId;
            activeDriverRouteState.targetKey = targetKey;
            activeDriverRouteState.routePath = validBackend.routePath;
            activeDriverRouteState.lastPolyline = validBackend.polyline;
            activeDriverRouteState.lastRoutePosition = filteredPosition;
            activeDriverRouteState.lastRouteAt = Date.now();
            if (existing) {
                existing.routeMatchIndex = -1;
                existing.routeMatchFraction = 0;
                existing.routeMatchPoint = null;
            }
            drawAssignedDriverRoute(validBackend.routePath, filteredPosition, target, destinationPosition);
        }
    }

    const prevRouteIndex = existing?.routeMatchIndex ?? -1;
    const routePath = target ? activeDriverRouteState.routePath : [];
    const { position, heading, routeMatchIndex, routeMatchFraction, routeMatchPoint } = resolveDriverRenderState(existing, filteredPosition, detail, routePath, driverId);

    // Only immediately set polyline progress on initial marker placement;
    // when activeDriverMarker already exists, animateGlobalDriverMarker updates the green
    // route line frame-by-frame at `framePosition` so the line never jumps ahead of the vehicle!
    if (!activeDriverMarker && routePath.length >= 2 && routeMatchIndex >= 0) {
        updateAssignedDriverRouteProgress(routePath, routeMatchIndex, routeMatchPoint);
    }

    if (target) {
        const targetKey = `${driverId}:${target.lat}:${target.lng}`;
        if (activeDriverRouteState.targetKey !== targetKey || !activeDriverRouteState.routePath.length) {
            renderAssignedDriverTracking(null, calculateDistanceMeters(position, target) / 1000);
        }
        refreshActiveDriverRoute(detail, filteredPosition, target).catch((error) => {
            console.warn("Assigned driver route heading refresh failed:", error);
        });
    }

    if (!activeDriverMarker) {
        activeDriverMarker = {
            marker: new RotatingVehicleMarker({
                map: window.mapInstance,
                position,
                title: detail.driver_name || "Assigned Driver",
                vehicleType,
                heading,
                zIndex: 950,
                live: true
            }),
            vehicleType,
            heading,
            lastRawPosition: filteredPosition,
            routeMatchIndex: routeMatchIndex >= 0 ? routeMatchIndex : -1,
            routeMatchFraction: routeMatchFraction ?? 0,
            routeMatchPoint: routeMatchPoint ?? null,
            animationFrame: null,
            coastFrame: null,
            lastFixAt: nowMs,
            speedMetersPerSecond: 0
        };
        if (passengerNavigationModeEnabled && !passengerUserInteracted) {
            applyPassengerNavigationCamera(position, heading, true);
        }
        return;
    }

    animateGlobalDriverMarker(activeDriverMarker, position, heading, routePath, prevRouteIndex, activeDriverMarker.routeMatchIndex);
    activeDriverMarker.marker.setTitle(detail.driver_name || "Assigned Driver");
    if (activeDriverMarker.vehicleType !== vehicleType) {
        activeDriverMarker.marker.setVehicleType(vehicleType);
        activeDriverMarker.vehicleType = vehicleType;
    }
}

function startGlobalDriverPresenceListener() {
    if (globalDriversUnsubscribe) {
        globalDriversUnsubscribe();
        globalDriversUnsubscribe = null;
    }

    const driversPresenceQuery = query(
        collection(db, "driverMapPresence"),
        where("driverAvailability", "==", "searching")
    );

    globalDriversUnsubscribe = onSnapshot(driversPresenceQuery, (snapshot) => {
        const currentDriverIds = new Set();
        snapshot.forEach((docSnap) => {
            const driverId = docSnap.id;
            const driver = { id: driverId, ...docSnap.data() };
            currentDriverIds.add(driverId);

            if (!isLiveDriverVisible(driver)) {
                removeGlobalDriverMarker(driverId);
            } else {
                upsertGlobalDriverMarker(driverId, driver);
            }
        });

        // Remove any markers no longer present in driverMapPresence snapshot
        globalDriverMarkers.forEach((_, driverId) => {
            if (!currentDriverIds.has(driverId)) {
                removeGlobalDriverMarker(driverId);
            }
        });

        syncGlobalDriverMarkerVisibility();
        updateVehicleMarkerLegend();
    }, (error) => {
        console.warn("Global live driver listener failed:", error);
    });
}

async function refreshLivePickupAfterMapReady(initialCoords) {
    isCustomPickupSelected = false;
    const coords = await getUserLocation();
    const pickupInput = document.getElementById("pickup-input");
    const label = coords.label || pickupInput?.value || "Current location";

    rememberPickupLocation(coords, label);
    addPickupMarker(coords);

    const movedFromInitial = Math.abs(coords.lat - initialCoords.lat) > 0.00001
        || Math.abs(coords.lng - initialCoords.lng) > 0.00001;
    if (movedFromInitial) {
        window.mapInstance?.panTo(googleLatLngLiteral(coords));
    }

    window.dispatchEvent(new CustomEvent("pickup-location-updated", {
        detail: { name: label, lat: coords.lat, lng: coords.lng }
    }));

    if (!window.selectedDestination) return;

    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }
    await renderDestinationFare(window.selectedDestination, fareQuoteBox, fareAmountSpan);
}

export async function initializeMapEngine() {
    const mapContainer = document.getElementById("map-container");
    if (!mapContainer) return;
    const coords = getInitialPickupLocation();

    try {
        hidePickupSuggestions();
        hideDestinationSuggestions();
        pickupMapPickMode = null;
        destinationMapPickMode = null;
        hideCenterMapPicker();
        window.latestFareQuote = null;
        window.selectedDestination = null;
        window.dispatchEvent(new CustomEvent("fare-quote-reset"));

        setupFareEngineListeners();
        setupPickupSearchListeners();

        console.log('[map] Initializing map engine...');
        await loadGoogleMaps();
        addGoogleMapStyles();

        if (globalDriversUnsubscribe) {
            globalDriversUnsubscribe();
            globalDriversUnsubscribe = null;
        }
        stopPassengerLocationWatcher();
        clearClusterMarkers();
        passengerInitialDiscoveryFitComplete = false;
        isCustomPickupSelected = false;
        clearGlobalDriverMarkers();
        clearActiveDriverMarker();
        clearRouteAndDestination();
        clearPickupMarker();

        if (mainMapShell) {
            mainMapShell.destroy();
            mainMapShell = null;
            passengerNavToggleButton = null;
        }

        mainMapShell = await createRideMapSurface(mapContainer, {
            center: coords,
            zoom: 15,
            zoomControl: true,
            fullscreenControl: true,
            enableCameraRotation: true
        });

        window.mapInstance = mainMapShell.map;
        ensurePassengerNavToggleButton(mapContainer);
        ensurePassengerRecenterButton(mapContainer);
        addPickupMarker(coords);
        if (pendingAssignedDriverDetail) {
            const detail = pendingAssignedDriverDetail;
            pendingAssignedDriverDetail = null;
            handleAssignedDriverLocation({ detail });
        }

        window.mapInstance.addListener("dragstart", () => {
            centerMapPickerElement?.classList.add("is-moving");
            if (assignedDriverTrackingDriverId) setPassengerMapInteracted(true);
        });
        window.mapInstance.addListener("dragend", () => {
            centerMapPickerElement?.classList.remove("is-moving");
        });
        window.mapInstance.addListener("zoom_changed", () => {
            if (assignedDriverTrackingDriverId) setPassengerMapInteracted(true);
            syncGlobalDriverMarkerVisibility();
        });

        setupFareEngineListeners();
        setupPickupSearchListeners();
        startGlobalDriverPresenceListener();
        startPassengerLocationWatcher();
        updateVehicleMarkerLegend();
        window.dispatchEvent(new CustomEvent("map-engine-ready", {
            detail: { pickup: { lat: coords.lat, lng: coords.lng } }
        }));

        refreshLivePickupAfterMapReady(coords).catch((error) => {
            console.warn("Current pickup location refresh failed:", error);
        });
    } catch (error) {
        console.error('[map] Engine initialization failed:', error);
        showAlert(`Map Error: ${error.message}`);
        throw error;
    }
}

function setupPickupSearchListeners() {
    if (pickupSearchListenersBound) return;

    const pickupInput = document.getElementById("pickup-input");
    if (!pickupInput) return;
    pickupSearchListenersBound = true;

    pickupInput.addEventListener("focus", () => {
        hideDestinationSuggestions();
        hidePickupSuggestions();
        window.updateQuickLocationOptions?.('pickup');
    });

    pickupInput.addEventListener("input", () => {
        if (pickupInput.readOnly) return;
        cancelCenterMapPick();
        const query = pickupInput.value.trim();

        if (pickupSearchTimer) clearTimeout(pickupSearchTimer);
        if (pickupSearchAbortController) {
            pickupSearchAbortController.abort();
            pickupSearchAbortController = null;
        }
        hideDestinationSuggestions();

        window.latestFareQuote = null;
        window.dispatchEvent(new CustomEvent("fare-quote-reset"));
        clearRouteAndDestination();

        if (query.length < 1) {
            hidePickupSuggestions();
            return;
        }

        const cachedPickups = getCachedAutocompleteResults(query);
        if (cachedPickups) {
            showPickupSuggestions(pickupInput, cachedPickups.slice(0, MAX_VISIBLE_SUGGESTIONS));
        }

        pickupSearchTimer = setTimeout(async () => {
            const requestId = ++pickupSearchRequestId;
            const pickups = await searchGooglePickups(query);
            if (requestId !== pickupSearchRequestId || pickupInput.readOnly || pickupInput.value.trim() !== query) return;
            showPickupSuggestions(pickupInput, pickups.slice(0, MAX_VISIBLE_SUGGESTIONS));
        }, DESTINATION_SEARCH_DEBOUNCE_MS);
    });
}

function ensurePickupSuggestions(pickupInput) {
    let suggestions = document.getElementById("pickup-suggestions");
    if (suggestions) return suggestions;

    suggestions = document.createElement("div");
    suggestions.id = "pickup-suggestions";
    suggestions.className = "location-suggestions destination-suggestions";
    suggestions.setAttribute("role", "listbox");
    pickupInput.closest(".services-location-card")?.after(suggestions);
    return suggestions;
}

function hidePickupSuggestions() {
    document.getElementById("pickup-suggestions")?.classList.remove("is-visible");
}

async function searchGooglePickups(query) {
    return searchGoogleAutocomplete(query, "pickup");
}

function showPickupSuggestions(pickupInput, pickups, showEmptyMessage = true) {
    if (!pickups || !pickups.length) {
        hidePickupSuggestions();
        return;
    }

    const suggestions = ensurePickupSuggestions(pickupInput);
    suggestions.innerHTML = `
        <div class="destination-suggestions-title">Pickup search results</div>
        ${pickups.map((pickup, index) => `
            <button class="destination-suggestion-item" type="button" role="option" data-index="${index}">
                <span class="destination-suggestion-pin"><span class="webicon webicon-current-location" aria-hidden="true"></span></span>
                <span>
                    <strong class="destination-suggestion-main">${escapeHtml(pickup.mainName || pickup.name)}</strong>
                    <small class="destination-suggestion-sub">${escapeHtml(pickup.fullAddress || "Tripura, India")}</small>
                    <span class="destination-suggestion-meta"><span>${escapeHtml(pickup.typeHint)}</span></span>
                </span>
            </button>
        `).join("")}
    `;

    suggestions.querySelectorAll(".destination-suggestion-item[data-index]").forEach((item) => {
        item.addEventListener("click", async () => {
            const selected = pickups[Number(item.dataset.index)];
            if (!selected) return;

            const resolved = await resolveGooglePlace(selected);
            if (!resolved) return;

            cancelCenterMapPick();
            isCustomPickupSelected = true;
            const existingDestination = window.selectedDestination;
            userLatitude = resolved.lat;
            userLongitude = resolved.lng;
            pickupInput.value = resolved.mainName || resolved.name;
            rememberPickupLocation(resolved, pickupInput.value);
            hidePickupSuggestions();
            window.updateQuickLocationOptions?.(null);
            addPickupMarker(resolved);
            window.mapInstance?.panTo(googleLatLngLiteral(resolved));
            window.mapInstance?.setZoom(15);
            window.dispatchEvent(new CustomEvent("pickup-location-updated", {
                detail: { name: pickupInput.value, lat: resolved.lat, lng: resolved.lng }
            }));

            window.latestFareQuote = null;
            window.dispatchEvent(new CustomEvent("fare-quote-reset"));
            clearRouteAndDestination();

            if (existingDestination) {
                window.selectedDestination = existingDestination;
                const fareQuoteBox = document.getElementById("fare-quote-box");
                const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
                if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
                if (fareQuoteBox) {
                    fareQuoteBox.classList.remove("d-none");
                    fareQuoteBox.classList.add("d-flex");
                }
                await renderDestinationFare(existingDestination, fareQuoteBox, fareAmountSpan);
            }
        });
    });
    suggestions.classList.add("is-visible");
}

function hideCenterMapPicker() {
    centerMapPickerElement?.remove();
    centerMapPickerElement = null;
    document.getElementById("map-container")?.classList.remove("is-location-pick-mode");
}

function cancelCenterMapPick() {
    pickupMapPickMode = null;
    destinationMapPickMode = null;
    hideCenterMapPicker();
}

function showCenterMapPicker(kind) {
    const mapContainer = document.getElementById("map-container");
    if (!mapContainer) return;

    hideCenterMapPicker();
    centerMapPickerElement = document.createElement("div");
    centerMapPickerElement.className = `map-center-location-picker is-${kind}`;
    centerMapPickerElement.innerHTML = `
        <span class="map-center-pin-shadow" aria-hidden="true"></span>
        <span class="map-center-pin-wrap" aria-hidden="true">
            <span class="map-center-pin-head"></span>
            <span class="map-center-pin-stick"></span>
        </span>
        <div class="map-center-picker-actions">
            <span>Move the map to place the ${kind} pin exactly</span>
            <button class="map-center-picker-confirm" type="button">Select ${kind}</button>
        </div>
    `;

    centerMapPickerElement.querySelector(".map-center-picker-confirm")?.addEventListener("click", async (event) => {
        const center = window.mapInstance?.getCenter?.();
        if (!center) return;

        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = "Selecting...";
        const lat = center.lat();
        const lng = center.lng();
        if (kind === "pickup") {
            await completePickupMapPick(lat, lng);
        } else {
            await completeDestinationMapPick(lat, lng);
        }
    });

    mapContainer.classList.add("is-location-pick-mode");
    mapContainer.appendChild(centerMapPickerElement);
}

function startPickupMapPick(pickupInput) {
    if (!window.mapInstance) {
        showAlert("Map is not ready yet. Please wait a moment and try again.");
        return;
    }

    cancelCenterMapPick();
    pickupMapPickMode = {
        pickupInput,
        existingDestination: window.selectedDestination
    };
    hidePickupSuggestions();
    hideDestinationSuggestions();
    window.latestFareQuote = null;
    window.dispatchEvent(new CustomEvent("fare-quote-reset"));
    clearRouteAndDestination();
    window.mapInstance.panTo({ lat: userLatitude, lng: userLongitude });
    window.mapInstance.setZoom(16);
    showCenterMapPicker("pickup");
    window.dispatchEvent(new CustomEvent("pickup-location-updated", {
        detail: { name: "Move the map and confirm the pickup pin" }
    }));
}
window.startPickupMapPick = startPickupMapPick;
window.useCurrentPickupLocation = useCurrentPickupLocation;

async function completePickupMapPick(lat, lng) {
    if (!pickupMapPickMode) return;

    const pickMode = pickupMapPickMode;
    pickupMapPickMode = null;
    isCustomPickupSelected = true;

    const result = await reverseGeocodeLocation(lat, lng);
    const pickup = {
        lat,
        lng,
        name: result?.name || result?.fullAddress || "Pinned pickup",
        fullAddress: result?.fullAddress || ""
    };

    userLatitude = lat;
    userLongitude = lng;
    pickMode.pickupInput.value = pickup.name;
    rememberPickupLocation(pickup, pickup.name);
    hideCenterMapPicker();
    window.updateQuickLocationOptions?.(null);
    addPickupMarker(pickup);
    window.mapInstance?.panTo({ lat, lng });
    window.mapInstance?.setZoom(15);
    window.dispatchEvent(new CustomEvent("pickup-location-updated", {
        detail: { name: pickup.name, lat, lng }
    }));

    if (!pickMode.existingDestination) return;
    window.selectedDestination = pickMode.existingDestination;
    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }
    await renderDestinationFare(pickMode.existingDestination, fareQuoteBox, fareAmountSpan);
}

export async function useCurrentPickupLocation() {
    const pickupInput = document.getElementById("pickup-input");
    if (!pickupInput || pickupInput.readOnly) return;
    cancelCenterMapPick();
    isCustomPickupSelected = false;

    if (pickupSearchTimer) clearTimeout(pickupSearchTimer);
    if (pickupSearchAbortController) {
        pickupSearchAbortController.abort();
        pickupSearchAbortController = null;
    }

    const existingDestination = window.selectedDestination;
    hidePickupSuggestions();

    const previousValue = pickupInput.value;
    pickupInput.placeholder = "Detecting current location...";
    pickupInput.value = "";

    try {
        const coords = await getUserLocation();
        pickupInput.value = coords.label || coords.fullAddress || "Current location";
        addPickupMarker(coords);
        window.mapInstance?.panTo(googleLatLngLiteral(coords));
        window.mapInstance?.setZoom(16);
        window.dispatchEvent(new CustomEvent("pickup-location-updated", {
            detail: { name: pickupInput.value, lat: coords.lat, lng: coords.lng }
        }));
    } catch (err) {
        console.warn("Could not retrieve current location:", err);
        pickupInput.value = previousValue || "Current location";
    }

    window.latestFareQuote = null;
    window.dispatchEvent(new CustomEvent("fare-quote-reset"));
    clearRouteAndDestination();

    if (!existingDestination) return;
    window.selectedDestination = existingDestination;
    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }
    await renderDestinationFare(existingDestination, fareQuoteBox, fareAmountSpan);
}

export async function forceRefreshUserLocation() {
    const pickupInput = document.getElementById("pickup-input");
    const refreshBtn = document.getElementById("services-refresh-location-btn");
    const overlay = document.getElementById("map-refresh-overlay");
    const statusEl = document.getElementById("services-location-status");

    if (refreshBtn) refreshBtn.classList.add("is-refreshing");
    if (overlay) overlay.classList.remove("d-none");
    if (statusEl) {
        statusEl.textContent = (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function') 
            ? window.LiphtUpI18n.t('services.refreshing_location') 
            : "Refreshing location...";
    }

    try {
        try {
            localStorage.removeItem(PICKUP_CACHE_KEY);
        } catch {}

        if (pickupSearchTimer) clearTimeout(pickupSearchTimer);
        if (pickupSearchAbortController) {
            pickupSearchAbortController.abort();
            pickupSearchAbortController = null;
        }

        const position = await getCurrentPosition({ enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
        const coords = {
            lat: position.coords.latitude,
            lng: position.coords.longitude,
            label: "Current location"
        };
        userLatitude = coords.lat;
        userLongitude = coords.lng;

        const geocoded = await reverseGeocodeLocation(coords.lat, coords.lng);
        const resolvedLabel = geocoded?.name || geocoded?.fullAddress || coords.label;
        coords.label = resolvedLabel;
        coords.fullAddress = geocoded?.fullAddress || "";
        coords.placeId = geocoded?.placeId || "";

        if (pickupInput) {
            pickupInput.value = resolvedLabel;
        }

        rememberPickupLocation(coords, resolvedLabel);

        addPickupMarker(coords);
        if (window.mapInstance) {
            window.mapInstance.panTo(googleLatLngLiteral(coords));
            window.mapInstance.setZoom(16);
        }

        window.dispatchEvent(new CustomEvent("pickup-location-updated", {
            detail: { name: coords.label, lat: coords.lat, lng: coords.lng }
        }));

        if (statusEl) {
            statusEl.textContent = resolvedLabel;
        }

        if (window.selectedDestination) {
            const fareQuoteBox = document.getElementById("fare-quote-box");
            const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
            await renderDestinationFare(window.selectedDestination, fareQuoteBox, fareAmountSpan);
        }
    } catch (err) {
        console.warn("Manual location refresh error:", err);
        if (statusEl) {
            statusEl.textContent = (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === 'function')
                ? window.LiphtUpI18n.t('services.gps_error')
                : "GPS Error";
        }
    } finally {
        if (refreshBtn) refreshBtn.classList.remove("is-refreshing");
        if (overlay) overlay.classList.add("d-none");
    }
}

function setupFareEngineListeners() {
    if (fareEngineListenersBound) return;

    const dropInput = document.getElementById("drop-input");
    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (!dropInput) return;

    fareEngineListenersBound = true;
    dropInput.addEventListener("focus", () => {
        hidePickupSuggestions();
        hideDestinationSuggestions();
        window.updateQuickLocationOptions?.('destination');
    });

    dropInput.addEventListener("input", (event) => {
        if (passengerDestinationLocked || dropInput.readOnly) return;
        cancelCenterMapPick();
        hidePickupSuggestions();

        const query = event.target.value.trim();

        if (destinationSearchTimer) {
            clearTimeout(destinationSearchTimer);
        }

        if (destinationSearchAbortController) {
            destinationSearchAbortController.abort();
            destinationSearchAbortController = null;
        }

        if (query.length < 1) {
            resetDestinationFareState(fareQuoteBox);
            hideDestinationSuggestions();
            return;
        }

        window.latestFareQuote = null;

        const cachedDestinations = getCachedAutocompleteResults(query);
        if (cachedDestinations) {
            showDestinationSuggestions(dropInput, cachedDestinations.slice(0, MAX_VISIBLE_SUGGESTIONS), fareQuoteBox, fareAmountSpan);
        }

        destinationSearchTimer = setTimeout(async () => {
            const requestId = ++destinationSearchRequestId;
            const destinations = await searchGoogleDestinations(query);

            if (requestId !== destinationSearchRequestId || passengerDestinationLocked || dropInput.readOnly || dropInput.value.trim() !== query) {
                return;
            }

            if (destinations.length) {
                showDestinationSuggestions(dropInput, destinations.slice(0, MAX_VISIBLE_SUGGESTIONS), fareQuoteBox, fareAmountSpan);
                if (fareQuoteBox) {
                    fareQuoteBox.classList.add("d-none");
                    fareQuoteBox.classList.remove("d-flex");
                }
            } else {
                resetDestinationFareState(fareQuoteBox);
                showDestinationSuggestions(dropInput, [], fareQuoteBox, fareAmountSpan);
            }
        }, DESTINATION_SEARCH_DEBOUNCE_MS);
    });
}

function resetDestinationFareState(fareQuoteBox) {
    if (fareQuoteBox) {
        fareQuoteBox.classList.add("d-none");
        fareQuoteBox.classList.remove("d-flex");
    }
    window.latestFareQuote = null;
    window.selectedDestination = null;
    window.dispatchEvent(new CustomEvent("fare-quote-reset"));
    clearRouteAndDestination();
}

function getPlaceTypeHint(place = {}) {
    const text = [
        place.typeHint,
        ...(place.types || []),
        place.name,
        place.mainName,
        place.fullAddress
    ].filter(Boolean).join(" ").toLowerCase();

    if (/(hospital|clinic|medical|health)/.test(text)) return "Hospital";
    if (/(school|college|academy|vidyalaya|university)/.test(text)) return "School";
    if (/(market|bazar|bazaar|chowmuhani|shop|store|mall)/.test(text)) return "Market";
    if (/(police|thana)/.test(text)) return "Police";
    if (/(hindu_temple|mandir|temple|place_of_worship)/.test(text)) return "Temple";
    if (/(station|stand|bus|railway|transit_station)/.test(text)) return "Station";
    if (/(bank|atm|sbi|state bank)/.test(text)) return "Bank";
    if (/(office|court|local_government_office)/.test(text)) return "Office";
    if (/(village|locality|sublocality|neighborhood)/.test(text)) return "Locality";
    if (/(route|road|street)/.test(text)) return "Road";
    return "Place";
}

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function ensureDestinationSuggestions(dropInput) {
    let suggestions = document.getElementById("destination-suggestions");
    if (suggestions) return suggestions;

    suggestions = document.createElement("div");
    suggestions.id = "destination-suggestions";
    suggestions.className = "destination-suggestions";
    suggestions.setAttribute("role", "listbox");
    dropInput.closest(".services-location-card")?.after(suggestions);
    return suggestions;
}

function hideDestinationSuggestions() {
    const suggestions = document.getElementById("destination-suggestions");
    if (!suggestions) return;
    suggestions.classList.remove("is-visible");
}

async function searchGoogleDestinations(query) {
    return searchGoogleAutocomplete(query, "destination");
}

function normalizeAutocompleteQuery(query) {
    return String(query || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getAutocompleteLocationKey() {
    const lat = Number(userLatitude || TRIPURA_CENTER.lat).toFixed(2);
    const lng = Number(userLongitude || TRIPURA_CENTER.lng).toFixed(2);
    return `${lat},${lng}`;
}

function getCachedAutocompleteResults(query) {
    const normalizedQuery = normalizeAutocompleteQuery(query);
    if (!normalizedQuery) return null;

    const locationKey = getAutocompleteLocationKey();
    const now = Date.now();
    let bestMatch = null;
    for (const [key, entry] of autocompleteCache) {
        if (now - entry.timestamp > AUTOCOMPLETE_CACHE_TTL_MS) {
            autocompleteCache.delete(key);
            continue;
        }
        if (entry.locationKey !== locationKey) continue;
        if (entry.query === normalizedQuery) {
            return entry.results;
        }
        if (entry.query.startsWith(normalizedQuery)) {
            if (!bestMatch || entry.query.length < bestMatch.query.length) bestMatch = entry;
        } else if (normalizedQuery.startsWith(entry.query) && Array.isArray(entry.results) && entry.results.length) {
            const words = normalizedQuery.split(/\s+/).filter(Boolean);
            const filtered = entry.results.filter(r => {
                const text = `${r.mainName || r.name || ""} ${r.fullAddress || ""}`.toLowerCase();
                return words.every(w => text.includes(w));
            });
            if (filtered.length && (!bestMatch || entry.query.length > bestMatch.query.length)) {
                bestMatch = { results: filtered, query: entry.query };
            }
        }
    }
    return bestMatch ? bestMatch.results : null;
}

function cacheAutocompleteResults(query, results) {
    const locationKey = getAutocompleteLocationKey();
    const normalizedQuery = normalizeAutocompleteQuery(query);
    const key = `${locationKey}|${normalizedQuery}`;
    autocompleteCache.delete(key);
    autocompleteCache.set(key, { query: normalizedQuery, locationKey, results, timestamp: Date.now() });
    while (autocompleteCache.size > AUTOCOMPLETE_CACHE_MAX_ENTRIES) {
        autocompleteCache.delete(autocompleteCache.keys().next().value);
    }
}

async function searchGoogleAutocomplete(query, kind) {
    const cached = getCachedAutocompleteResults(query);
    if (cached) return cached;

    const clientResults = await searchClientGoogleAutocomplete(query);
    if (Array.isArray(clientResults) && clientResults.length) {
        cacheAutocompleteResults(query, clientResults);
        return clientResults;
    }

    const controller = new AbortController();
    if (kind === "pickup") pickupSearchAbortController = controller;
    else destinationSearchAbortController = controller;

    try {
        const requestQuery = query.trim().length === 1 ? `${query.trim()} Tripura` : query.trim();
        const params = new URLSearchParams({
            q: requestQuery,
            lat: String(userLatitude || TRIPURA_CENTER.lat),
            lng: String(userLongitude || TRIPURA_CENTER.lng)
        });
        const response = await fetch(`/api/google-autocomplete?${params.toString()}`, {
            signal: controller.signal,
            headers: { Accept: "application/json" }
        });
        const data = await response.json().catch(() => ({}));
        if (controller.signal.aborted || !response.ok) return [];

        const results = (Array.isArray(data.results) ? data.results : []).map((place) => ({
            ...place,
            ...normalizeCoordinatePair(place.lat, place.lng),
            typeHint: place.typeHint || getPlaceTypeHint(place),
            source: "google",
            provider: "google"
        }));
        cacheAutocompleteResults(query, results);
        return results;
    } catch (error) {
        if (error.name !== "AbortError") console.warn(`Google ${kind} search failed:`, error);
        return [];
    }
}

function searchClientGoogleAutocomplete(query) {
    const maps = getGoogleMaps();
    const places = maps?.places;
    if (!query.trim()) return Promise.resolve(null);
    if (!places) {
        return loadGoogleMaps()
            .then(() => searchClientGoogleAutocomplete(query))
            .catch(() => null);
    }

    return tryModernGoogleAutocomplete(query, maps, places);
}

function tryModernGoogleAutocomplete(query, maps, places) {
    if (places?.AutocompleteSuggestion?.fetchAutocompleteSuggestions) {
        const center = {
            lat: Number(userLatitude || TRIPURA_CENTER.lat),
            lng: Number(userLongitude || TRIPURA_CENTER.lng)
        };
        return places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
            input: query.trim(),
            includedRegionCodes: ["in"],
            locationBias: { circle: { center, radius: 50000 } }
        }).then(({ suggestions = [] }) => {
            const results = suggestions
                .map((suggestion) => suggestion.placePrediction)
                .filter(Boolean)
                .map((prediction) => {
                    const mainName = prediction.structuredFormat?.mainText?.text
                        || prediction.mainText?.text
                        || prediction.text?.text
                        || "";
                    const fullAddress = prediction.structuredFormat?.secondaryText?.text
                        || prediction.secondaryText?.text
                        || prediction.text?.text
                        || "";
                    return {
                        placeId: prediction.placeId || "",
                        name: mainName || fullAddress,
                        mainName: mainName || fullAddress,
                        fullAddress: fullAddress || mainName,
                        types: Array.isArray(prediction.types) ? prediction.types : [],
                        lat: null,
                        lng: null,
                        typeHint: getPlaceTypeHint(prediction),
                        source: "google",
                        provider: "google"
                    };
                });
            if (results.length) return results;
            return searchDirectGoogleAutocomplete(query).then((directRes) => directRes?.length ? directRes : searchLegacyGoogleAutocomplete(query, maps, places));
        }).catch(() => searchDirectGoogleAutocomplete(query)
            .then((results) => results?.length ? results : searchLegacyGoogleAutocomplete(query, maps, places)));
    }

    return searchDirectGoogleAutocomplete(query)
        .then((results) => results?.length ? results : searchLegacyGoogleAutocomplete(query, maps, places));
}

async function searchDirectGoogleAutocomplete(query) {
    try {
        const key = await getGoogleBrowserKey();
        if (!key) return null;
        if (!autocompleteSessionToken) {
            autocompleteSessionToken = globalThis.crypto?.randomUUID?.()
                || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        }

        const response = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Goog-Api-Key": key,
                "X-Goog-FieldMask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types"
            },
            body: JSON.stringify({
                input: query.trim(),
                includedRegionCodes: ["in"],
                sessionToken: autocompleteSessionToken,
                locationBias: {
                    circle: {
                        center: {
                            latitude: Number(userLatitude || TRIPURA_CENTER.lat),
                            longitude: Number(userLongitude || TRIPURA_CENTER.lng)
                        },
                        radius: 50000
                    }
                }
            })
        });
        if (!response.ok) return null;

        const data = await response.json().catch(() => ({}));
        return (Array.isArray(data.suggestions) ? data.suggestions : [])
            .map((suggestion) => suggestion.placePrediction)
            .filter(Boolean)
            .map((prediction) => {
                const mainName = prediction.structuredFormat?.mainText?.text
                    || prediction.text?.text
                    || "";
                const fullAddress = prediction.structuredFormat?.secondaryText?.text
                    || prediction.secondaryText?.text
                    || "";
                return {
                    placeId: prediction.placeId || "",
                    name: mainName || fullAddress,
                    mainName: mainName || fullAddress,
                    fullAddress: fullAddress || mainName,
                    types: Array.isArray(prediction.types) ? prediction.types : [],
                    lat: null,
                    lng: null,
                    typeHint: getPlaceTypeHint(prediction),
                    source: "google",
                    provider: "google"
                };
            });
    } catch (error) {
        console.warn("Google direct autocomplete failed:", error);
        return null;
    }
}

function searchLegacyGoogleAutocomplete(query, maps, places) {
    if (!places?.AutocompleteService) return Promise.resolve(null);

    if (!googleAutocompleteService) {
        try {
            googleAutocompleteService = new places.AutocompleteService();
        } catch {
            return Promise.resolve(null);
        }
    }

    const location = new maps.LatLng(
        Number(userLatitude || TRIPURA_CENTER.lat),
        Number(userLongitude || TRIPURA_CENTER.lng)
    );

    return new Promise((resolve) => {
        try {
            googleAutocompleteService.getPlacePredictions({
                input: query.trim(),
                locationBias: {
                    center: location,
                    radius: 50000
                },
                componentRestrictions: { country: "in" }
            }, (predictions, status) => {
                if (status !== places.PlacesServiceStatus?.OK && status !== "OK") {
                    resolve([]);
                    return;
                }

                resolve((Array.isArray(predictions) ? predictions : []).map((prediction) => ({
                    placeId: prediction.place_id || "",
                    name: prediction.structured_formatting?.main_text || prediction.description || "",
                    mainName: prediction.structured_formatting?.main_text || prediction.description || "",
                    fullAddress: prediction.structured_formatting?.secondary_text || prediction.description || "",
                    types: Array.isArray(prediction.types) ? prediction.types : [],
                    lat: null,
                    lng: null,
                    typeHint: getPlaceTypeHint(prediction),
                    source: "google",
                    provider: "google"
                })));
            });
        } catch {
            resolve([]);
        }
    }).catch(() => null);
}

async function resolveGooglePlace(destination) {
    const existingCoords = normalizeCoordinatePair(destination.lat, destination.lng);
    if (Number.isFinite(existingCoords.lat) && Number.isFinite(existingCoords.lng)) {
        return {
            ...destination,
            lat: existingCoords.lat,
            lng: existingCoords.lng,
            source: "google",
            provider: "google"
        };
    }

    if (!destination.placeId) return null;

    const maps = getGoogleMaps();
    if (maps?.places?.Place) {
        try {
            const place = new maps.places.Place({ id: destination.placeId });
            await place.fetchFields({ fields: ["displayName", "formattedAddress", "location", "types"] });
            const lat = typeof place.location?.lat === "function" ? place.location.lat() : place.location?.latitude;
            const lng = typeof place.location?.lng === "function" ? place.location.lng() : place.location?.longitude;
            const coords = normalizeCoordinatePair(lat, lng);
            if (Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
                const name = place.displayName || destination.name || destination.mainName || "";
                const fullAddress = place.formattedAddress || destination.fullAddress || "";
                return {
                    ...destination,
                    name: name || destination.name,
                    mainName: name || destination.mainName,
                    fullAddress: fullAddress || destination.fullAddress,
                    lat: coords.lat,
                    lng: coords.lng,
                    types: place.types || destination.types || [],
                    placeId: destination.placeId,
                    source: "google",
                    provider: "google"
                };
            }
        } catch (sdkError) {
            console.warn("Client-side Place.fetchFields failed, trying backend:", sdkError);
        }
    }

    try {
        const params = new URLSearchParams({ placeId: destination.placeId });
        const response = await fetch(`/api/google-place-detail?${params.toString()}`, {
            headers: { Accept: "application/json" }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.result) return null;

        const coords = normalizeCoordinatePair(data.result.lat, data.result.lng);
        if (!Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) {
            return null;
        }

        return {
            ...destination,
            ...data.result,
            lat: coords.lat,
            lng: coords.lng,
            placeId: data.result.placeId || destination.placeId,
            source: "google",
            provider: "google"
        };
    } catch (error) {
        console.warn("Google place detail lookup failed:", error);
        return null;
    }
}

function showDestinationSuggestions(dropInput, destinations, fareQuoteBox, fareAmountSpan, showEmptyMessage = true) {
    if (!destinations || !destinations.length) {
        if (!showEmptyMessage) {
            hideDestinationSuggestions();
            return;
        }
        const suggestions = ensureDestinationSuggestions(dropInput);
        suggestions.innerHTML = `
            <div class="destination-suggestion-empty">
                <div>No Google result found for this name.</div>
            </div>
        `;
        suggestions.classList.add("is-visible");
        return;
    }

    const suggestions = ensureDestinationSuggestions(dropInput);

    suggestions.innerHTML = `
        <div class="destination-suggestions-title">Search results</div>
        ${destinations.map((destination, index) => `
            <button class="destination-suggestion-item" type="button" role="option" data-index="${index}">
                <span class="destination-suggestion-pin"><span class="webicon webicon-destination" aria-hidden="true"></span></span>
                <span>
                    <strong class="destination-suggestion-main">${escapeHtml(destination.mainName || destination.name)}</strong>
                    <small class="destination-suggestion-sub">${escapeHtml(destination.fullAddress || "Tripura, India")}</small>
                    <span class="destination-suggestion-meta">
                        <span>${escapeHtml(destination.typeHint || getPlaceTypeHint(destination))}</span>
                    </span>
                </span>
            </button>
        `).join("")}
    `;

    suggestions.querySelectorAll(".destination-suggestion-item").forEach((item) => {
        item.addEventListener("click", async () => {
            const selected = destinations[Number(item.dataset.index)];
            if (!selected) return;
            await chooseDestination(selected, dropInput, fareQuoteBox, fareAmountSpan);
            window.updateQuickLocationOptions?.(null);
        });
    });

    suggestions.classList.add("is-visible");
}

async function chooseDestination(destination, dropInput, fareQuoteBox, fareAmountSpan) {
    cancelCenterMapPick();
    dropInput.value = destination.mainName || destination.name;
    hideDestinationSuggestions();
    window.latestFareQuote = null;
    window.dispatchEvent(new CustomEvent("fare-quote-reset"));
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }

    const resolved = await resolveGooglePlace(destination);
    if (!resolved) {
        startDestinationMapPick(destination, dropInput, fareQuoteBox, fareAmountSpan);
        return;
    }

    window.selectedDestination = buildSelectedDestination(resolved);
    const fareRendered = await renderDestinationFare(resolved, fareQuoteBox, fareAmountSpan);
    if (!fareRendered) {
        startDestinationMapPick(destination, dropInput, fareQuoteBox, fareAmountSpan);
    }
}

function buildSelectedDestination(destination) {
    return {
        name: destination.mainName || destination.name,
        fullAddress: destination.fullAddress || "",
        lat: destination.lat,
        lng: destination.lng,
        source: "google",
        provider: "google",
        placeId: destination.placeId || "",
        eLoc: "",
        typeHint: destination.typeHint || getPlaceTypeHint(destination)
    };
}

function startDestinationMapPick(destination, dropInput, fareQuoteBox, fareAmountSpan) {
    if (!window.mapInstance) {
        showAlert("Map is not ready yet. Please wait a moment and try again.");
        return;
    }

    cancelCenterMapPick();
    hidePickupSuggestions();
    hideDestinationSuggestions();
    window.latestFareQuote = null;
    window.dispatchEvent(new CustomEvent("fare-quote-reset"));
    clearRouteAndDestination();
    if (fareAmountSpan) fareAmountSpan.innerText = "Move map and confirm drop";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }

    destinationMapPickMode = {
        destination,
        dropInput,
        fareQuoteBox,
        fareAmountSpan
    };

    window.mapInstance.panTo({ lat: userLatitude, lng: userLongitude });
    window.mapInstance.setZoom(16);
    showCenterMapPicker("drop");

    dropInput.value = destination.mainName || destination.name || dropInput.value;
}
window.startDestinationMapPick = startDestinationMapPick;

async function reverseGeocodeLocation(lat, lng) {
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
        console.warn("Google reverse geocode for map selection failed:", error);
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
            console.warn("Client-side Geocoder fallback failed:", clientErr);
        }
    }

    return null;
}

async function completeDestinationMapPick(lat, lng) {
    if (!destinationMapPickMode) return;

    const pickMode = destinationMapPickMode;
    destinationMapPickMode = null;

    const destination = {
        ...pickMode.destination,
        lat,
        lng,
        source: "google-map-pick",
        provider: "google",
        typeHint: pickMode.destination.typeHint || "Pinned location"
    };

    const result = await reverseGeocodeLocation(lat, lng);
    if (result) {
        destination.name = result.name || destination.name;
        destination.mainName = result.name || destination.mainName;
        destination.fullAddress = result.fullAddress || destination.fullAddress;
        destination.placeId = result.placeId || destination.placeId || "";
    }

    hideCenterMapPicker();
    window.updateQuickLocationOptions?.(null);
    pickMode.dropInput.value = destination.mainName || destination.name || destination.fullAddress || "Pinned destination";
    window.selectedDestination = buildSelectedDestination(destination);
    renderDestinationFare(destination, pickMode.fareQuoteBox, pickMode.fareAmountSpan);
}

export async function fetchRoadRouteDetails(origin, destination) {
    const originCoords = normalizeCoordinatePair(origin.lat, origin.lng);
    const destinationCoords = normalizeCoordinatePair(destination.lat, destination.lng);

    if (
        !Number.isFinite(originCoords.lat) ||
        !Number.isFinite(originCoords.lng) ||
        !Number.isFinite(destinationCoords.lat) ||
        !Number.isFinite(destinationCoords.lng)
    ) {
        return null;
    }

    // Tier 1: Fetch from backend Google route endpoint
    try {
        const params = new URLSearchParams({
            originLat: String(originCoords.lat),
            originLng: String(originCoords.lng),
            destinationLat: String(destinationCoords.lat),
            destinationLng: String(destinationCoords.lng)
        });
        const response = await fetch(`/api/google-route?${params.toString()}`, {
            headers: { Accept: "application/json" }
        });
        if (response.ok) {
            const data = await response.json().catch(() => ({}));
            const dist = Number(data?.distanceKm);
            if (Number.isFinite(dist) && dist > 0) {
                return {
                    distanceKm: dist,
                    durationMinutes: Number.isFinite(Number(data.durationMinutes)) ? Number(data.durationMinutes) : null,
                    routePath: data.encodedPolyline ? decodePolyline(data.encodedPolyline) : []
                };
            }
        }
    } catch (error) {
        console.warn("Backend Google route endpoint fetch failed, attempting client-side Maps Services:", error);
    }

    // Tier 2: Fallback to client-side Google Maps DirectionsService
    if (window.google?.maps?.DirectionsService) {
        try {
            const directionsResult = await new Promise((resolve) => {
                const ds = new window.google.maps.DirectionsService();
                ds.route(
                    {
                        origin: originCoords,
                        destination: destinationCoords,
                        travelMode: window.google.maps.TravelMode.DRIVING
                    },
                    (res, status) => {
                        if (status === "OK" && res?.routes?.[0]?.legs?.[0]) {
                            const leg = res.routes[0].legs[0];
                            const distanceKm = leg.distance.value / 1000;
                            const durationMinutes = Math.round(leg.duration.value / 60);
                            const routePath = res.routes[0].overview_path || [];
                            resolve({ distanceKm, durationMinutes, routePath });
                        } else {
                            resolve(null);
                        }
                    }
                );
            });
            if (directionsResult) return directionsResult;
        } catch (clientErr) {
            console.warn("Client-side DirectionsService failed:", clientErr);
        }
    }

    // Tier 3: Fallback to client-side Google Maps DistanceMatrixService
    if (window.google?.maps?.DistanceMatrixService) {
        try {
            const distanceMatrixResult = await new Promise((resolve) => {
                const dms = new window.google.maps.DistanceMatrixService();
                dms.getDistanceMatrix(
                    {
                        origins: [originCoords],
                        destinations: [destinationCoords],
                        travelMode: window.google.maps.TravelMode.DRIVING
                    },
                    (res, status) => {
                        if (status === "OK" && res?.rows?.[0]?.elements?.[0]?.status === "OK") {
                            const elem = res.rows[0].elements[0];
                            resolve({
                                distanceKm: elem.distance.value / 1000,
                                durationMinutes: Math.round(elem.duration.value / 60),
                                routePath: []
                            });
                        } else {
                            resolve(null);
                        }
                    }
                );
            });
            if (distanceMatrixResult) return distanceMatrixResult;
        } catch (matrixErr) {
            console.warn("Client-side DistanceMatrixService failed:", matrixErr);
        }
    }

    // Tier 4: Fallback to Haversine distance with 1.25 road curvature factor
    try {
        const straightDistanceKm = calculateDistanceMeters(originCoords, destinationCoords) / 1000;
        if (Number.isFinite(straightDistanceKm) && straightDistanceKm > 0) {
            const estDistanceKm = Math.max(0.5, Math.round(straightDistanceKm * 1.25 * 100) / 100);
            const estDurationMinutes = Math.max(3, Math.round((estDistanceKm / 25) * 60));
            return {
                distanceKm: estDistanceKm,
                durationMinutes: estDurationMinutes,
                routePath: [originCoords, destinationCoords]
            };
        }
    } catch (fallbackErr) {
        console.warn("Haversine road fallback failed:", fallbackErr);
    }

    return null;
}

let fareQuoteRequestSeq = 0;

async function renderDestinationFare(destination, fareQuoteBox, fareAmountSpan) {
    const requestSeq = ++fareQuoteRequestSeq;
    const destinationCoords = normalizeCoordinatePair(destination.lat, destination.lng);
    if (!Number.isFinite(destinationCoords.lat) || !Number.isFinite(destinationCoords.lng)) {
        return false;
    }

    const resolvedFareAmountEl = fareAmountSpan || document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    const isAvailabilityPriceEl = resolvedFareAmountEl?.id === "availability-price-amount";

    const routeDetails = await fetchRoadRouteDetails(
        { lat: userLatitude, lng: userLongitude },
        destinationCoords
    );
    // Ignore stale responses if the user changed pickup or destination while fetching
    if (requestSeq !== fareQuoteRequestSeq) {
        return true;
    }

    const distance = Number(routeDetails?.distanceKm);
    if (!Number.isFinite(distance) || distance < 0) {
        window.latestFareQuote = null;
        window.dispatchEvent(new CustomEvent("fare-quote-reset"));
        if (resolvedFareAmountEl) resolvedFareAmountEl.innerText = isAvailabilityPriceEl ? "—" : "Road route unavailable";
        if (fareQuoteBox) {
            fareQuoteBox.classList.remove("d-none");
            fareQuoteBox.classList.add("d-flex");
        }
        return true;
    }

    if (!isDistanceServiceable(distance)) {
        window.latestFareQuote = null;
        window.dispatchEvent(new CustomEvent("fare-quote-reset"));
        if (resolvedFareAmountEl) resolvedFareAmountEl.innerText = isAvailabilityPriceEl ? "—" : "Outside service area";
        if (fareQuoteBox) {
            fareQuoteBox.classList.remove("d-none");
            fareQuoteBox.classList.add("d-flex");
        }
        showAlert(`This destination is about ${distance.toFixed(0)} km away, which is beyond LiphtUp's current service area of ${MAX_SERVICEABLE_DISTANCE_KM} km. Please choose a closer destination.`);
        return true;
    }

    const billedDistanceKm = Number(distance.toFixed(2));
    const estimatedDurationMinutes = routeDetails?.durationMinutes || Math.max(5, Math.round((distance / 25) * 60));
    const fareQuotedAt = new Date();
    const fareOptions = calculateFareOptions(billedDistanceKm, fareQuotedAt);

    window.latestFareQuote = {
        pickup_lat: userLatitude,
        pickup_lng: userLongitude,
        drop_lat: destinationCoords.lat,
        drop_lng: destinationCoords.lng,
        drop_name: destination.mainName || destination.name,
        drop_full_address: destination.fullAddress || "",
        drop_source: "google",
        drop_provider: "google",
        drop_place_id: destination.placeId || "",
        drop_eloc: "",
        drop_type_hint: destination.typeHint || getPlaceTypeHint(destination),
        distance_km: billedDistanceKm,
        duration_minutes: estimatedDurationMinutes,
        fare_quoted_at: fareQuotedAt.toISOString(),
        is_night_fare: isNightFareTime(fareQuotedAt),
        fare_options: fareOptions
    };

    if (resolvedFareAmountEl && !isAvailabilityPriceEl) {
        resolvedFareAmountEl.innerText = "Choose a ride";
    }
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }

    drawDestinationAndRoute(destination, routeDetails?.routePath || [], {
        distanceKm: routeDetails?.distanceKm,
        durationMinutes: routeDetails?.durationMinutes
    });
    window.dispatchEvent(new CustomEvent("fare-quote-updated", {
        detail: window.latestFareQuote
    }));
    return true;
}

function drawDestinationAndRoute(destination, routePath = [], routeMetrics = {}) {
    if (!window.mapInstance) return;

    const maps = getGoogleMaps();
    const destinationCoords = normalizeCoordinatePair(destination.lat, destination.lng);
    if (!Number.isFinite(destinationCoords.lat) || !Number.isFinite(destinationCoords.lng)) return;

    clearRouteAndDestination();

    destinationMarker = makeMarker({
        map: window.mapInstance,
        position: googleLatLngLiteral(destinationCoords),
        title: destination.mainName || destination.name || "Drop location",
        icon: {
            url: "/assets/icons/webicons/destination-flag-marker.png",
            scaledSize: new maps.Size(42, 54),
            anchor: new maps.Point(21, 52)
        },
        zIndex: 900
    });

    const path = Array.isArray(routePath) && routePath.length >= 2
        ? routePath
        : [
            { lat: userLatitude, lng: userLongitude },
            { lat: destinationCoords.lat, lng: destinationCoords.lng }
        ];

    routePolyline = new maps.Polyline({
        map: window.mapInstance,
        path,
        strokeColor: "#1a73e8",
        strokeOpacity: 0.92,
        strokeWeight: 5
    });

    const bounds = new maps.LatLngBounds();
    path.forEach((point) => bounds.extend(point));
    bounds.extend({ lat: userLatitude, lng: userLongitude });
    bounds.extend(destinationCoords);
    window.mapInstance.fitBounds(bounds, { top: 50, right: 50, bottom: 50, left: 50 });
    renderRouteMetric(routeMetrics.distanceKm, routeMetrics.durationMinutes);
}

function calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(lat1 * Math.PI / 180)
        * Math.cos(lat2 * Math.PI / 180)
        * Math.sin(dLon / 2)
        * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

window.addEventListener("user-session-ready", () => {
    if (!document.getElementById("map-container")) return;
    initializeMapEngine().catch((error) => {
        console.error("Google map engine initialization failed:", error);
    });
});

window.addEventListener("prefill-destination-request", async (event) => {
    const query = event.detail?.query?.trim();
    if (!query || passengerDestinationLocked) return;

    const dropInput = document.getElementById("drop-input");
    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (!dropInput) return;

    dropInput.value = query;
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }

    const destinations = await searchGoogleDestinations(query);
    if (passengerDestinationLocked || dropInput.value.trim() !== query) return;

    if (destinations.length) {
        await chooseDestination(destinations[0], dropInput, fareQuoteBox, fareAmountSpan);
        return;
    }

    resetDestinationFareState(fareQuoteBox);
    showDestinationSuggestions(dropInput, [], fareQuoteBox, fareAmountSpan);
});

window.addEventListener("passenger-destination-lock-changed", (event) => {
    passengerDestinationLocked = Boolean(event.detail?.locked);
    if (!passengerDestinationLocked) return;

    destinationMapPickMode = null;
    pickupMapPickMode = null;
    hideCenterMapPicker();
    if (destinationSearchTimer) {
        clearTimeout(destinationSearchTimer);
        destinationSearchTimer = null;
    }
    if (destinationSearchAbortController) {
        destinationSearchAbortController.abort();
        destinationSearchAbortController = null;
    }
    if (pickupSearchTimer) {
        clearTimeout(pickupSearchTimer);
        pickupSearchTimer = null;
    }
    if (pickupSearchAbortController) {
        pickupSearchAbortController.abort();
        pickupSearchAbortController = null;
    }
    hidePickupSuggestions();
    hideDestinationSuggestions();
});

window.addEventListener("driver-location-updated", handleAssignedDriverLocation);
window.addEventListener("ride-completed-clear-map", clearActiveDriverMarker);

window.addEventListener("request-destination-pick-on-map", () => {
    if (passengerDestinationLocked) return;
    const dropInput = document.getElementById("drop-input");
    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (!dropInput) return;

    clearRouteAndDestination();
    if (fareAmountSpan) fareAmountSpan.innerText = "Move map and confirm drop";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }

    destinationMapPickMode = {
        destination: { name: "Dropped Pin" },
        dropInput,
        fareQuoteBox,
        fareAmountSpan
    };

    window.mapInstance.panTo({ lat: userLatitude, lng: userLongitude });
    window.mapInstance.setZoom(16);
    showCenterMapPicker("drop");
});

window.addEventListener("locations-swapped", async (event) => {
    const { pickup, destination } = event.detail;
    if (!pickup || !destination) return;

    userLatitude = pickup.lat;
    userLongitude = pickup.lng;
    addPickupMarker(pickup);
    rememberPickupLocation(pickup, pickup.name);

    window.dispatchEvent(new CustomEvent("pickup-location-updated", {
        detail: { name: pickup.name || pickup.mainName, lat: pickup.lat, lng: pickup.lng }
    }));

    window.selectedDestination = buildSelectedDestination(destination);
    upsertRideDestinationMarker({
        drop_lat: destination.lat,
        drop_lng: destination.lng,
        drop_name: destination.name
    });

    const fareQuoteBox = document.getElementById("fare-quote-box");
    const fareAmountSpan = document.getElementById("fare-amount") || document.getElementById("availability-price-amount");
    if (fareAmountSpan) fareAmountSpan.innerText = "Just a sec...";
    if (fareQuoteBox) {
        fareQuoteBox.classList.remove("d-none");
        fareQuoteBox.classList.add("d-flex");
    }
    await renderDestinationFare(window.selectedDestination, fareQuoteBox, fareAmountSpan);
});

// Expand map, show navigation toggle, and turn off passenger marker ripple & "You are here" tag once driver is assigned
window.addEventListener("driver-assigned", () => {
    document.getElementById("services-map-card")?.classList.add("is-expanded");
    document.getElementById("services-map-card")?.classList.add("is-active-trip");
    userMarker?.stopRipple?.();
    const mapContainer = document.getElementById("map-container");
    if (mapContainer) ensurePassengerNavToggleButton(mapContainer);
});
window.addEventListener("ride-status-updated", (event) => {
    const ride = event.detail?.ride;
    const status = event.detail?.status || ride?.status;
    const pickedUp = ["started", "en_route"].includes(status) || Boolean(ride?.pinVerifiedAt);
    if (pickedUp) {
        isPassengerTripPickedUp = true;
        clearPickupMarker();
    }
    if (["accepted", "arrived", "started", "en_route"].includes(status)) {
        document.getElementById("services-map-card")?.classList.add("is-expanded");
        document.getElementById("services-map-card")?.classList.add("is-active-trip");
        userMarker?.stopRipple?.();
        const mapContainer = document.getElementById("map-container");
        if (mapContainer) ensurePassengerNavToggleButton(mapContainer);
    } else if (["completed", "cancelled"].includes(status)) {
        isPassengerTripPickedUp = false;
        document.getElementById("services-map-card")?.classList.remove("is-expanded");
        document.getElementById("services-map-card")?.classList.remove("is-active-trip");
        userMarker?.stopRipple?.();
    }
});
window.addEventListener("ride-completed-clear-map", () => {
    isPassengerTripPickedUp = false;
    document.getElementById("services-map-card")?.classList.remove("is-expanded");
    document.getElementById("services-map-card")?.classList.remove("is-active-trip");
    userMarker?.stopRipple?.();
});

// Immediately listen to driver presence on module load
try {
    startGlobalDriverPresenceListener();
} catch (e) {
    console.warn("Auto start global driver listener skipped:", e);
}

window.addEventListener("user-logged-out", () => {
    isCustomPickupSelected = false;
    stopPassengerLocationWatcher();
    clearClusterMarkers();
    clearGlobalDriverMarkers();
});

window.addEventListener("ride-service-selected", () => {
    syncGlobalDriverMarkerVisibility();
});

document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        stopPassengerLocationWatcher();
    } else if (window.mapInstance) {
        startPassengerLocationWatcher();
    }
});
