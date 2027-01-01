"""Server-authoritative ride lifecycle operations."""
from __future__ import annotations

import calendar
import math
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

import httpx
import logging
from fastapi import APIRouter, BackgroundTasks, Depends, Query, Request
from firebase_admin import firestore as fb_firestore
from firebase_admin import messaging as fb_messaging
from pydantic import BaseModel, ConfigDict, Field

from ..core.auth import current_user
from ..core.config import get_env
from ..core.distance_reconciliation import (
    reconcile_ride_distance,
    ReconciliationResult,
    STATUS_AUTO_ACCEPTED,
    STATUS_AUTO_RESOLVED,
    STATUS_UNDER_REVIEW,
)
from ..core.errors import ApiError
from ..core.failures import report_backend_failure
from ..core.fare_policy import (
    FREE_DROPOFF_EXTRA_KM,
    FULL_FARE_PROGRESS_RATIO,
    MAX_SERVICEABLE_DISTANCE_KM,
    RIDE_SERVICES,
    ZERO_TRAVEL_THRESHOLD_KM,
    calculate_fare,
    get_service_fare_policy,
)
from ..core.firebase import get_admin_app
from ..core.geo import decode_polyline, haversine_km, road_distance_along_route_km
from ..core.share_config import (
    SHARE_MAX_DETOUR_MIN,
    SHARE_MAX_OFFER_DRIVERS,
    SHARE_MAX_PICKUP_M,
    SHARE_MAX_SEATS,
    SHARE_OFFER_TIMEOUT_S,
    SHARE_PICKUP_WAIT_S,
    SHARE_PRIORITY_WINDOW_S,
    SHARE_ZONE_RADIUS_M,
    calculate_share_fare,
)
from ..core.share_routing import (
    find_optimal_share_route,
    recompute_shared_info_and_stops,
)
from ..core.telegram import (
    claim_and_send_sensitive_ride_alert,
    is_sensitive_time_window,
)
from .notify import _collect_tokens, _is_notification_eligible
from ..dispatch.pools import DispatchPoolManager
from ..dispatch.runner import (
    get_consecutive_errors,
    nudge_dispatch,
    run_dispatch,
    set_custom_fallback_handler,
)

router = APIRouter(prefix="/rides", tags=["rides"])
logger = logging.getLogger(__name__)

def _dispatch_with_fallback(
    db: Any,
    driver_id: str = "",
    driver_profile: Optional[dict[str, Any]] = None,
    driver_location: Optional[dict[str, float]] = None,
) -> None:
    """Trigger pool dispatch, and invoke legacy fallback if repeated errors occur."""
    try:
        run_dispatch(db)
    except Exception as exc:
        print(f"[DISPATCH_RUNNER_EXC] Error during pool dispatch execution: {exc}")
    if get_consecutive_errors() >= 3 and driver_id and driver_profile and driver_location:
        print(
            f"[DISPATCH_FALLBACK] Error threshold reached ({get_consecutive_errors()}/3). "
            f"Invoking fallback legacy match for driver {driver_id}."
        )
        _match_pending_requests_for_driver(db, driver_id, driver_profile, driver_location)

def _global_legacy_fallback(db: Any) -> None:
    print("[DISPATCH_FALLBACK] Executing global legacy fallback sweep across searching drivers.")
    try:
        searching = list(db.collection("driverPresence").where("driverAvailability", "==", "searching").limit(20).stream())
        for doc in searching:
            d_data = doc.to_dict() or {}
            d_uid = doc.id
            d_prof = db.collection("users").document(d_uid).get().to_dict() or {}
            d_l = d_data.get("driverLocation") or d_prof.get("driverLocation") or d_prof.get("location")
            if d_uid and d_l:
                _match_pending_requests_for_driver(db, d_uid, d_prof, d_l)
    except Exception as e:
        print(f"[DISPATCH_FALLBACK] Legacy fallback sweep error: {e}")

set_custom_fallback_handler(_global_legacy_fallback)

ACTIVE_PASSENGER_STATUSES = {"pending", "accepted", "arrived", "started", "en_route"}
DISPATCH_BATCH_SIZE = 10
DISPATCH_TIMEOUT_MS = 12000
DRIVER_NOTIFICATION_ELIGIBLE_HOURS = 12
DRIVER_LOCATION_VISIBLE_SECONDS = DRIVER_NOTIFICATION_ELIGIBLE_HOURS * 60 * 60
KOLKATA_TZ = ZoneInfo("Asia/Kolkata")
# Heartbeat gap threshold used to accrue "online hours" for the driver
# dashboard. Only small, continuous gaps between GPS/availability writes are
# credited as online time -- a phone that was closed for hours and just
# reconnected should not suddenly get hours of "online" time backdated.
ONLINE_HEARTBEAT_MAX_GAP_SECONDS = 90
SAFETY_REPORT_CATEGORIES = {
    "unsafe_driving",
    "harassment",
    "route_deviation",
    "vehicle_condition",
    "payment_dispute",
    "rude_behavior",
    "other",
}
APP_BASE_URL = (get_env("PUBLIC_APP_URL") or get_env("APP_BASE_URL") or "https://liphtup.in").rstrip("/")
PENDING_REQUEST_DEFAULT_TTL_SECONDS = 25 * 60  # 25 minutes
AUTO_NO_SHOW_COOLDOWN_SECONDS = 15 * 60  # 15 minutes cooldown after repeated no-shows
MAX_AUTO_NO_SHOW_THRESHOLD = 3


def _safe_ride_dict(ride: dict[str, Any]) -> dict[str, Any]:
    """Strip Firestore Sentinel and non-JSON-serializable types from a ride dict for API responses."""
    safe: dict[str, Any] = {}
    for k, v in ride.items():
        if hasattr(v, "isoformat"):
            # DatetimeWithNanoseconds or datetime — convert to ISO string
            safe[k] = v.isoformat()
        elif isinstance(v, dict):
            safe[k] = _safe_ride_dict(v)
        elif isinstance(v, list):
            safe[k] = [
                _safe_ride_dict(item) if isinstance(item, dict) else
                (item.isoformat() if hasattr(item, "isoformat") else item)
                for item in v
                if not hasattr(item, "_sentinel")
            ]
        elif hasattr(v, "_sentinel") or type(v).__name__ in ("Sentinel", "Increment"):
            # Firestore SERVER_TIMESTAMP, Increment — skip, will be set server-side
            pass
        else:
            safe[k] = v
    return safe


class RideCreateBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    pickupName: str = Field(min_length=1, max_length=200)
    dropName: str = Field(min_length=1, max_length=200)
    pickupLat: float
    pickupLng: float
    dropLat: float
    dropLng: float
    vehicleType: str = Field(min_length=1, max_length=20)
    dropFullAddress: str = Field(default="", max_length=500)
    dropSource: str = Field(default="", max_length=40)
    dropProvider: str = Field(default="", max_length=40)
    dropPlaceId: str = Field(default="", max_length=200)
    dropEloc: str = Field(default="", max_length=100)
    dropTypeHint: str = Field(default="", max_length=100)
    rideType: Optional[str] = Field(default="normal", max_length=20)


class DriverTransitionBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    action: str = Field(min_length=1, max_length=30)
    pin: str = Field(default="", max_length=4)


class DriverAvailabilityBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    status: str = Field(min_length=1, max_length=20)
    lat: Optional[float] = None
    lng: Optional[float] = None


class DriverLocationBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    lat: float
    lng: float
    rideId: Optional[str] = Field(default=None, max_length=160)
    driverHeading: Optional[float] = None
    driverSpeed: Optional[float] = None
    driverAccuracy: Optional[float] = None
    heading: Optional[float] = None
    speed: Optional[float] = None
    accuracy: Optional[float] = None
    clientTimestampMs: Optional[int] = None
    timestamp: Optional[float] = None
    routePolyline: Optional[str] = Field(default=None, max_length=25000)
    routePolylineLeg: Optional[str] = Field(default=None, max_length=32)


class DriverPushTokenBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    token: str = Field(min_length=20, max_length=4096)
    userAgent: str = Field(default="", max_length=500)
    permission: str = Field(default="granted", max_length=30)


class UnregisterPushTokenBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    token: str = Field(min_length=10, max_length=4096)


class SosBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    lat: Optional[float] = None
    lng: Optional[float] = None
    note: str = Field(default="", max_length=300)


class ShareTripBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enable: bool = True


class SafetyReportBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    rideId: str = Field(default="", max_length=160)
    category: str = Field(min_length=1, max_length=40)
    description: str = Field(default="", max_length=1000)


class PendingRideRequestBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    pickupName: str = Field(min_length=1, max_length=200)
    dropName: str = Field(min_length=1, max_length=200)
    pickupLat: float
    pickupLng: float
    dropLat: float
    dropLng: float
    vehicleType: str = Field(default="auto", max_length=20)
    searchRadius: Optional[float] = Field(default=5000.0)
    mode: str = Field(default="notify_only", max_length=30)
    fareEstimate: Optional[dict[str, Any]] = None
    activatesAt: Optional[str] = None
    dropFullAddress: Optional[str] = Field(default="", max_length=500)
    rideType: Optional[str] = Field(default="normal", max_length=20)


class PendingRideCancelBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    reason: Optional[str] = Field(default="cancelled_by_user", max_length=100)


class PassengerRideCancelBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    reason: Optional[str] = Field(default="cancelled_by_passenger", max_length=100)
    keepPendingRequest: bool = Field(default=False)


class DemandEventBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    eventType: str = Field(min_length=1, max_length=50)
    pickupLat: Optional[float] = None
    pickupLng: Optional[float] = None
    vehicleType: Optional[str] = Field(default="auto", max_length=20)
    metadata: Optional[dict[str, Any]] = None


# RIDE_SERVICES, MAX_SERVICEABLE_DISTANCE_KM, FULL_FARE_PROGRESS_RATIO,
# FREE_DROPOFF_EXTRA_KM, and ZERO_TRAVEL_THRESHOLD_KM all come from
# api/core/fare_policy.py, which reads /fare-policy.config.json -- the same
# file js/fare-policy.js reads. Edit that JSON file to change pricing; there
# is nothing fare-related to edit in this router.


def _calculate_fare(service: dict[str, Any], distance_km: float) -> int:
    return calculate_fare(service, distance_km)


def _ride_service(ride: dict[str, Any]) -> dict[str, Any]:
    fare_per_km = ride.get("fare_per_km")
    fare_base = ride.get("fare_base")
    if fare_per_km is not None and fare_base is not None:
        return {
            "name": ride.get("service_name") or "Ride",
            "capacity": int(ride.get("passenger_capacity") or 1),
            "base": float(fare_base or 0),
            "per_km": float(fare_per_km or 0),
            "min_fare": float(ride.get("fare_min") or fare_base or 0),
        }
    service = RIDE_SERVICES.get(str(ride.get("vehicle_type") or "").lower())
    if service:
        return service
    return {
        "name": ride.get("service_name") or "Ride",
        "capacity": 1,
        "base": float(ride.get("fare_base") or 0),
        "per_km": float(ride.get("fare_per_km") or 0),
        "min_fare": float(ride.get("fare_base") or 0),
    }


def _location_from_ride(ride: dict[str, Any], key: str) -> Optional[dict[str, float]]:
    value = ride.get(key)
    if not isinstance(value, dict):
        return None
    lat, lng = value.get("lat"), value.get("lng")
    if isinstance(lat, (int, float)) and isinstance(lng, (int, float)):
        return {"lat": float(lat), "lng": float(lng)}
    return None


def _finite_float(value: Any, default: float = 0.0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


def _coord_or_none(value: Any) -> Optional[float]:
    if value is None:
        return None
    try:
        f = float(value)
        if math.isfinite(f) and abs(f) > 1e-4:
            return f
    except (TypeError, ValueError):
        pass
    return None


def _format_rupees(value: float) -> str:
    return f"Rs {round(value):g}"


def _driver_fare_adjustment(ride: dict[str, Any], action: str) -> dict[str, Any]:
    original_fare = _finite_float(ride.get("fare"))
    planned_km = max(0.0, _finite_float(ride.get("distance_km")))
    service = _ride_service(ride)
    status = str(ride.get("status") or "")
    pickup = {"lat": _finite_float(ride.get("pickup_lat")), "lng": _finite_float(ride.get("pickup_lng"))}
    drop = {"lat": _finite_float(ride.get("drop_lat")), "lng": _finite_float(ride.get("drop_lng"))}
    current = _location_from_ride(ride, "driverLocation")

    onboard = status in {"started", "en_route"} or bool(ride.get("pinVerifiedAt"))
    distance_to_drop_km = planned_km
    extra_dropoff_km = 0.0
    progress_ratio = 0.0
    travelled_km = 0.0
    charged_distance_km = planned_km
    reason = "full_trip"
    note = f"Final fare is {_format_rupees(original_fare)}."
    final_fare = original_fare

    prior_max_travelled = _finite_float(ride.get("max_travelled_km") or ride.get("travelled_after_pickup_km") or 0.0)
    prior_max_ratio = _finite_float(ride.get("max_progress_ratio") or ride.get("progress_ratio") or 0.0)
    prior_max_extra = _finite_float(ride.get("max_extra_dropoff_km") or ride.get("extra_dropoff_distance_km") or 0.0)

    if current and planned_km > 0:
        # "How far past/short of the exact drop pin is the driver right now"
        # is a small, local distance -- straight-line is fine there.
        distance_to_drop_km = _haversine_km(current["lat"], current["lng"], drop["lat"], drop["lng"])

        # "How much of the trip has the driver actually covered" is NOT a
        # small local distance -- it spans the whole route, so on a winding
        # road straight-line (haversine) distance from pickup to the driver's
        # current GPS ping is always shorter than the road distance actually
        # driven, which would systematically under-count progress_ratio and
        # under-pay the driver on non-straight routes. Use the real road
        # route (the Google-Routes polyline saved when the ride was created)
        # to measure distance travelled ALONG the road instead, falling back
        # to straight-line only when no route polyline was stored (e.g. an
        # older ride, or the routing call failed at creation time).
        route_points = decode_polyline(str(ride.get("route_polyline") or ""))
        road_travelled_km = road_distance_along_route_km(route_points, current)
        pickup_to_current_km = (
            road_travelled_km
            if road_travelled_km is not None
            else _haversine_km(pickup["lat"], pickup["lng"], current["lat"], current["lng"])
        )

        # Detect destination overshoot past the free buffer
        is_past_drop = False
        if distance_to_drop_km > FREE_DROPOFF_EXTRA_KM:
            dist_pickup_curr = _haversine_km(pickup["lat"], pickup["lng"], current["lat"], current["lng"])
            dist_pickup_drop = _haversine_km(pickup["lat"], pickup["lng"], drop["lat"], drop["lng"])
            if route_points and len(route_points) >= 2:
                if (road_travelled_km is not None and road_travelled_km >= planned_km * FULL_FARE_PROGRESS_RATIO) or prior_max_ratio >= FULL_FARE_PROGRESS_RATIO:
                    p_last = route_points[-1]
                    p_prev = route_points[-2]
                    for pt in reversed(route_points[:-1]):
                        if pt[0] != p_last[0] or pt[1] != p_last[1]:
                            p_prev = pt
                            break
                    d_lat = p_last[0] - p_prev[0]
                    d_lng = (p_last[1] - p_prev[1]) * (math.cos(math.radians(p_last[0])) or 1.0)
                    pt_lat = current["lat"] - p_last[0]
                    pt_lng = (current["lng"] - p_last[1]) * (math.cos(math.radians(p_last[0])) or 1.0)
                    forward_dot = (pt_lat * d_lat) + (pt_lng * d_lng)
                    if forward_dot >= 0:
                        is_past_drop = True
            else:
                d_lat = drop["lat"] - pickup["lat"]
                d_lng = (drop["lng"] - pickup["lng"]) * (math.cos(math.radians(pickup["lat"])) or 1.0)
                pt_lat = current["lat"] - drop["lat"]
                pt_lng = (current["lng"] - drop["lng"]) * (math.cos(math.radians(drop["lat"])) or 1.0)
                forward_dot = (pt_lat * d_lat) + (pt_lng * d_lng)
                if forward_dot >= 0 or dist_pickup_curr > dist_pickup_drop or pickup_to_current_km > planned_km:
                    is_past_drop = True

        if is_past_drop:
            extra_dropoff_km = max(distance_to_drop_km, prior_max_extra)
            pickup_to_current_km = planned_km + extra_dropoff_km
        elif prior_max_extra > 0 and distance_to_drop_km > FREE_DROPOFF_EXTRA_KM:
            extra_dropoff_km = max(distance_to_drop_km, prior_max_extra)

        curr_progress_ratio = max(0.0, min(1.0, pickup_to_current_km / planned_km))
        curr_travelled_km = max(0.0, pickup_to_current_km if is_past_drop else min(pickup_to_current_km, planned_km))

        # Monotonicity guard: travel progress can NEVER decrease due to jitter, out-of-order, or stale GPS ticks
        progress_ratio = max(prior_max_ratio, curr_progress_ratio)
        travelled_km = max(prior_max_travelled, curr_travelled_km)
    elif prior_max_travelled > 0:
        # Fallback when GPS is temporarily missing/offline at terminal event, but was tracked during ride
        travelled_km = prior_max_travelled
        progress_ratio = prior_max_ratio
        if prior_max_extra > 0:
            extra_dropoff_km = prior_max_extra
            distance_to_drop_km = prior_max_extra

    if not onboard:
        final_fare = 0
        charged_distance_km = 0
        reason = "not_picked_up"
        note = "Passenger trip did not start, so no fare is charged."
    elif not current and prior_max_travelled <= ZERO_TRAVEL_THRESHOLD_KM:
        reason = "gps_unavailable"
        note = f"GPS was unavailable at trip end. Fare stays {_format_rupees(original_fare)}."
    elif travelled_km <= ZERO_TRAVEL_THRESHOLD_KM:
        final_fare = 0
        charged_distance_km = 0
        reason = "zero_passenger_travel"
        note = "No travel after pickup was detected, so the fare is Rs 0."
    elif progress_ratio < FULL_FARE_PROGRESS_RATIO:
        charged_distance_km = travelled_km
        raw_fare = _calculate_fare(service, charged_distance_km)
        # Bounded: never negative, never exceeds original fare for partial trip
        final_fare = max(0, min(round(original_fare), round(raw_fare)))
        reason = "partial_trip"
        note = (
            f"Only {round(progress_ratio * 100)}% of the trip was completed. "
            f"Reduced fare: {_format_rupees(final_fare)}."
        )
    elif action == "complete" and extra_dropoff_km > FREE_DROPOFF_EXTRA_KM:
        extra_billable_km = extra_dropoff_km - FREE_DROPOFF_EXTRA_KM
        charged_distance_km = planned_km + extra_billable_km
        raw_fare = _calculate_fare(service, charged_distance_km)
        final_fare = max(round(original_fare), round(raw_fare))
        reason = "extra_after_drop"
        note = (
            f"Drop was {round(extra_dropoff_km * 1000)}m past the destination. "
            f"Final fare: {_format_rupees(final_fare)}."
        )
    else:
        charged_distance_km = planned_km
        final_fare = original_fare
        reason = "full_trip_threshold"
        note = f"At least 90% of the trip was completed. Fare stays {_format_rupees(final_fare)}."

    if (
        action == "complete"
        and onboard
        and str(ride.get("rideType") or "") == "share"
        and ride.get("fareLocked") is not None
    ):
        final_fare = _finite_float(ride.get("fareLocked")) or original_fare
        reason = "share_fixed_fare"
        note = f"Shared ride fixed fare is {_format_rupees(final_fare)}."

    return {
        "original_fare": round(original_fare),
        "final_fare": round(final_fare),
        "planned_distance_km": round(planned_km, 3),
        "travelled_after_pickup_km": round(travelled_km, 3),
        "charged_distance_km": round(charged_distance_km, 3),
        "distance_to_drop_km": round(distance_to_drop_km, 3),
        "extra_dropoff_distance_km": round(extra_dropoff_km, 3),
        "progress_ratio": round(progress_ratio, 4),
        "reason": reason,
        "message": note,
    }


def _coordinate(value: float, minimum: float, maximum: float) -> float:
    if not math.isfinite(value) or value < minimum or value > maximum:
        raise ApiError("Invalid ride coordinates.", 400)
    return round(value, 7)


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    return haversine_km(lat1, lng1, lat2, lng2)


def _timestamp_seconds(value: Any) -> Optional[float]:
    if hasattr(value, "timestamp"):
        return value.timestamp()
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _driver_type(driver: dict[str, Any]) -> str:
    v_type = str(driver.get("vehicle_type") or driver.get("vehicleType") or "").strip().lower()
    if v_type in {"auto", "bike"}:
        return v_type

    text = " ".join(
        str(driver.get(key) or "")
        for key in ("vehicle_type", "vehicleType", "vehicle_model", "vehicleModel", "vehicleName")
    ).lower()

    if "auto" in text or "rickshaw" in text or "tuk" in text or "3w" in text or "three" in text:
        return "auto"

    return "bike"


def _require_role(profile: dict[str, Any], expected_role: str, message: str) -> None:
    if profile.get("role") != expected_role:
        raise ApiError(message, 403)


def _to_utc_datetime(val: Any) -> Optional[datetime]:
    if not val:
        return None
    if isinstance(val, datetime):
        if val.tzinfo is None:
            return val.replace(tzinfo=KOLKATA_TZ).astimezone(timezone.utc)
        return val.astimezone(timezone.utc)
    if isinstance(val, dict):
        secs = val.get("seconds") or val.get("_seconds")
        if secs is not None:
            try:
                return datetime.fromtimestamp(float(secs), tz=timezone.utc)
            except Exception:
                pass
    if hasattr(val, "timestamp") and callable(getattr(val, "timestamp")):
        try:
            return datetime.fromtimestamp(val.timestamp(), tz=timezone.utc)
        except Exception:
            pass
    try:
        s = str(val).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=KOLKATA_TZ).astimezone(timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _require_approved_driver(profile: dict[str, Any], message: str) -> None:
    v_status = profile.get("verificationStatus") or profile.get("verification_status") or profile.get("status")
    if profile.get("role") != "driver" or v_status != "approved":
        raise ApiError(message, 403)


def _coarse_location(location: Optional[dict[str, float]]) -> Optional[dict[str, float]]:
    if not location:
        return None
    return {
        "lat": round(float(location["lat"]), 4),
        "lng": round(float(location["lng"]), 4),
    }


def _build_driver_availability_updates(
    status: str,
    profile: dict[str, Any],
    location: Optional[dict[str, float]] = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    online = status != "offline"
    now = datetime.now(timezone.utc)
    notification_eligible_until = (
        now + timedelta(hours=DRIVER_NOTIFICATION_ELIGIBLE_HOURS)
        if online
        else datetime.fromtimestamp(0, timezone.utc)
    )
    v_status = profile.get("verificationStatus") or profile.get("verification_status") or profile.get("status") or "approved"
    user_update: dict[str, Any] = {
        "driverAvailability": status,
        "desiredAvailability": "online" if online else "offline",
        "isConnected": online,
        "notificationEligibleUntil": notification_eligible_until,
        "driverAvailabilityUpdatedAt": fb_firestore.SERVER_TIMESTAMP,
        "lastSeenAt": fb_firestore.SERVER_TIMESTAMP,
    }
    presence_update: dict[str, Any] = {
        "uid": str(profile.get("uid") or "")[:160],
        "name": str(profile.get("name") or "Driver")[:80],
        "phone": str(profile.get("phone") or "")[:40],
        "driverAvailability": status,
        "desiredAvailability": "online" if online else "offline",
        "verificationStatus": v_status,
        "vehicle_model": profile.get("vehicle_model") or profile.get("vehicleModel") or "",
        "vehicle_number": profile.get("vehicle_number") or profile.get("vehicleNumber") or "",
        "vehicle_type": _driver_type(profile),
        "isConnected": online,
        "notificationEligibleUntil": notification_eligible_until,
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
        "lastSeenAt": fb_firestore.SERVER_TIMESTAMP,
    }
    map_presence_update = {
        key: presence_update[key]
        for key in (
            "uid", "name", "driverAvailability", "desiredAvailability",
            "verificationStatus", "vehicle_model", "vehicle_type", "isConnected",
            "updatedAt", "lastSeenAt",
        )
    }
    eff_loc = location or profile.get("driverLocation") or profile.get("location")
    eff_lat = _coord_or_none(eff_loc.get("lat")) if isinstance(eff_loc, dict) else None
    eff_lng = _coord_or_none(eff_loc.get("lng")) if isinstance(eff_loc, dict) else None

    if eff_lat is not None and eff_lng is not None:
        loc_dict = {"lat": eff_lat, "lng": eff_lng}
        user_update["driverLocation"] = loc_dict
        user_update["lastLocationAt"] = fb_firestore.SERVER_TIMESTAMP
        presence_update["driverLocation"] = loc_dict
        presence_update["lastLocationAt"] = fb_firestore.SERVER_TIMESTAMP
        map_presence_update["driverLocation"] = _coarse_location(loc_dict)
        map_presence_update["lastLocationAt"] = fb_firestore.SERVER_TIMESTAMP

    return user_update, presence_update, map_presence_update


def _kolkata_day_str(moment: Optional[datetime] = None) -> str:
    from ..core.service_day import service_date_str
    return service_date_str(moment)


def _daily_stats_ref(db, uid: str, day: Optional[str] = None):
    day = day or _kolkata_day_str()
    return db.collection("driverDailyStats").document(f"{uid}_{day}"), day


def _bump_daily_stats(db, uid: str, increments: dict[str, Any]) -> None:
    """Best-effort increment of today's per-driver dashboard counters
    (earnings, completed/declined rides, online seconds). Never raises --
    a dashboard counter must never block or fail a ride/GPS/availability
    write, which is why this is called after the main operation succeeds."""
    if not increments or not uid:
        return
    try:
        ref, day = _daily_stats_ref(db, uid)
        payload: dict[str, Any] = {
            "driver_id": uid,
            "date": day,
            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
        }
        for key, value in increments.items():
            payload[key] = fb_firestore.Increment(value)
        ref.set(payload, merge=True)
    except Exception:  # noqa: BLE001
        pass


def _accumulate_online_seconds(db, uid: str, previous_moment: Any, still_online: bool) -> None:
    """Adds elapsed time to today's driverDailyStats.online_seconds, based
    on the gap since the driver's previously recorded heartbeat (GPS ping or
    availability write). Only short, continuous gaps count -- see
    ONLINE_HEARTBEAT_MAX_GAP_SECONDS."""
    if not still_online:
        return
    previous_seconds = _timestamp_seconds(previous_moment)
    if previous_seconds is None:
        return
    elapsed = datetime.now(timezone.utc).timestamp() - previous_seconds
    if 0 < elapsed <= ONLINE_HEARTBEAT_MAX_GAP_SECONDS:
        _bump_daily_stats(db, uid, {"online_seconds": elapsed})
        try:
            db.collection("users").document(uid).set({
                "lifetime_online_seconds": fb_firestore.Increment(elapsed),
            }, merge=True)
        except Exception:
            pass


_SHARE_LIVE_CHILD_STATUSES = {"accepted", "arrived", "started", "en_route"}


def _open_share_trip_driver_ids(db, driver_id: Optional[str] = None) -> set[str]:
    busy: set[str] = set()
    try:
        if driver_id:
            stream = db.collection("shareTrips").where("driverId", "==", driver_id).stream()
            for trip_snap in stream:
                trip = trip_snap.to_dict() or {}
                if trip.get("status") not in {"to_pickup", "active"}:
                    continue
                trip_driver = str(trip.get("driverId") or "").strip()
                if not trip_driver:
                    continue
                if int(trip.get("remoteOnBoard") or 0) > 0:
                    busy.add(trip_driver)
                    continue
                child_ids = trip.get("childRideIds") or []
                if not child_ids:
                    continue
                live = False
                for child_id in child_ids:
                    child_snap = db.collection("rides").document(str(child_id)).get()
                    if child_snap.exists and (child_snap.to_dict() or {}).get("status") in _SHARE_LIVE_CHILD_STATUSES:
                        live = True
                        break
                if live:
                    busy.add(trip_driver)
                else:
                    try:
                        trip_snap.reference.update({
                            "status": "completed",
                            "seatsUsed": 0,
                            "endedAt": fb_firestore.SERVER_TIMESTAMP,
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        })
                    except Exception:
                        pass
        else:
            # Global driver scan: do not execute O(N*M) sequential round trips across all child rides on the hot path
            stream = db.collection("shareTrips").where("status", "in", ["to_pickup", "active"]).stream()
            for trip_snap in stream:
                trip = trip_snap.to_dict() or {}
                trip_driver = str(trip.get("driverId") or "").strip()
                if not trip_driver:
                    continue
                if int(trip.get("remoteOnBoard") or 0) > 0 or bool(trip.get("childRideIds")):
                    busy.add(trip_driver)
    except Exception:
        pass
    return busy


def _available_drivers(db, pickup_lat: float, pickup_lng: float, vehicle_type: str) -> list[dict[str, Any]]:
    now = datetime.now(timezone.utc).timestamp()
    busy_driver_ids = _open_share_trip_driver_ids(db)

    candidates: list[dict[str, Any]] = []
    for snapshot in db.collection("driverPresence").where("driverAvailability", "in", ["searching", "online"]).stream():
        driver = snapshot.to_dict() or {}
        uid = str(driver.get("uid") or snapshot.id)
        if uid in busy_driver_ids:
            continue
        location = driver.get("driverLocation") or {}
        lat, lng = location.get("lat"), location.get("lng")
        last_seen = _timestamp_seconds(driver.get("lastLocationAt") or driver.get("lastSeenAt") or driver.get("updatedAt"))
        v_status = driver.get("verificationStatus") or driver.get("verification_status") or driver.get("status")
        is_approved = v_status == "approved" or driver.get("is_verified") is True or driver.get("isApproved") is True
        if (
            not is_approved
            or (last_seen is not None and now - last_seen > DRIVER_LOCATION_VISIBLE_SECONDS)
            or (last_seen is None and not driver.get("isConnected"))
            or not isinstance(lat, (int, float))
            or not isinstance(lng, (int, float))
            or _driver_type(driver) != vehicle_type
        ):
            continue
        try:
            from ..core.fee_engine import get_driver_fee_summary
            fee_sum = get_driver_fee_summary(db, uid)
            if (fee_sum.get("restriction") or {}).get("is_restricted"):
                continue
        except Exception:
            pass
        candidates.append({
            "uid": uid,
            "distance": _haversine_km(pickup_lat, pickup_lng, float(lat), float(lng)),
        })
    candidates.sort(key=lambda item: item["distance"])
    return candidates


def _availability_for_location_update(profile: dict[str, Any], ride_id: str, db: Any = None, uid: str = "") -> tuple[str, str]:
    """Derive availability and persisted desiredAvailability for a location update.

    Rules:
    - If the driver is intentionally offline (desiredAvailability == 'offline'), preserve offline.
    - If there's an active ride_id, availability is 'busy'.
    - If db and uid are given, verify driver has no active ride or open share trip before returning 'searching'.
    - Otherwise availability is 'searching'.
    Returns (availability, desiredAvailability)
    """
    desired = str(profile.get("desiredAvailability") or "").strip().lower()
    driver_avail = str(profile.get("driverAvailability") or "").strip().lower()
    if desired == "offline" or (not desired and driver_avail == "offline"):
        return "offline", "offline"
    if ride_id:
        # When a ride is active the driver is busy but their desiredAvailability
        # remains whatever they had persisted (default to 'online').
        return "busy", ("online" if desired != "offline" else "offline")
    if db is not None and uid:
        try:
            from ..services.db import driver_has_open_share_trips, driver_has_other_active_rides
            if driver_has_other_active_rides(db, uid) or driver_has_open_share_trips(db, uid):
                return "busy", ("online" if desired != "offline" else "offline")
        except Exception:
            pass
    # Not offline and no active ride => searching
    return "searching", ("online" if desired != "offline" else "offline")


async def _server_route(pickup_lat: float, pickup_lng: float, drop_lat: float, drop_lng: float) -> tuple[float, int, str]:
    """Returns (distance_km, duration_minutes, encoded_polyline).

    Attempts to calculate high-precision route via Google Routes API. If Google
    Routes API is unavailable, times out, or fails, falls back gracefully to
    road-factor-adjusted haversine distance so ride creation never breaks.
    """
    key = get_env("GOOGLE_MAPS_SERVER_KEY")
    if key:
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(4.0, connect=2.5)) as client:
                response = await client.post(
                    "https://routes.googleapis.com/directions/v2:computeRoutes",
                    headers={
                        "Content-Type": "application/json",
                        "X-Goog-Api-Key": key,
                        "X-Goog-FieldMask": "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline",
                    },
                    json={
                        "origin": {"location": {"latLng": {"latitude": pickup_lat, "longitude": pickup_lng}}},
                        "destination": {"location": {"latLng": {"latitude": drop_lat, "longitude": drop_lng}}},
                        "travelMode": "DRIVE",
                        "routingPreference": "TRAFFIC_UNAWARE",
                        "computeAlternativeRoutes": False,
                        "units": "METRIC",
                    },
                )
            if response.is_success:
                data = response.json()
                route = (data.get("routes") or [None])[0]
                if route and route.get("distanceMeters"):
                    duration = str(route.get("duration") or "0").rstrip("s")
                    encoded_polyline = str((route.get("polyline") or {}).get("encodedPolyline") or "")
                    return float(route["distanceMeters"]) / 1000, max(1, round(float(duration) / 60)), encoded_polyline
        except Exception:  # noqa: BLE001
            pass

    # Fast fallback: Haversine distance with standard 1.25 road curvature factor
    straight_km = _haversine_km(pickup_lat, pickup_lng, drop_lat, drop_lng)
    road_km = max(0.5, round(straight_km * 1.25, 2))
    est_duration_min = max(2, round((road_km / 25.0) * 60))
    return road_km, est_duration_min, ""


def _history_update(ride_id: str, ride: dict[str, Any]) -> dict[str, Any]:
    """Create the minimum compatible history record for a verified ride."""
    fare_adj = ride.get("fare_adjustment") or {}
    planned_km = float(ride.get("distance_km") or 0.0)
    actual_distance_km = float(fare_adj.get("charged_distance_km", 0.0))
    return {
        "ride_id": ride_id,
        "passenger_id": ride.get("passenger_id"),
        "driver_id": ride.get("driver_id"),
        "pickup_location": ride.get("pickup_display_address") or ride.get("pickup_name") or "Pickup not recorded",
        "pickup_display_address": ride.get("pickup_display_address") or "",
        "pickup_formatted_address": ride.get("pickup_formatted_address") or "",
        "pickup_landmark": ride.get("pickup_landmark") or "",
        "drop_location": ride.get("drop_display_address") or ride.get("drop_name") or "Drop not recorded",
        "drop_display_address": ride.get("drop_display_address") or "",
        "drop_formatted_address": ride.get("drop_formatted_address") or ride.get("drop_full_address") or "",
        "drop_full_address": ride.get("drop_full_address") or "",
        "drop_landmark": ride.get("drop_landmark") or "",
        "verifiedAt": ride.get("pinVerifiedAt") or ride.get("verifiedAt") or fb_firestore.SERVER_TIMESTAMP,
        "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
        "finalStatusAt": fb_firestore.SERVER_TIMESTAMP,
        "distance_km": round(actual_distance_km, 3),
        "planned_distance_km": round(float(fare_adj.get("planned_distance_km", planned_km)), 3),
        "actual_travelled_km": round(float(fare_adj.get("travelled_after_pickup_km", actual_distance_km)), 3),
        "duration_minutes": float(ride.get("duration_minutes") or 0),
        "fare_amount": float(ride.get("fare") or 0),
        "quoted_fare_amount": float(ride.get("quoted_fare") or ride.get("fare_original") or ride.get("fare") or 0),
        "fare_adjustment": fare_adj,
        "distance_status": ride.get("distance_status") or "zero",
        "counted_distance_km": round(float(ride.get("counted_distance_km") or 0.0), 3),
        "distance_reconciliation": ride.get("distance_reconciliation") or {},
        "trip_status": "cancelled_by_passenger",
        "final_status": "cancelled",
        "cancelled_by": "passenger",
        "payment_status": ride.get("payment_status") or "pending",
        "driver_name": ride.get("driver_name") or "Driver",
        "passenger_name": ride.get("passenger_name") or "Passenger",
        "vehicle_model": ride.get("vehicle_model") or "Vehicle",
        "vehicle_number": ride.get("vehicle_number") or "Number not recorded",
        "vehicle_type": ride.get("vehicle_type") or "",
        "service_name": ride.get("service_name") or "",
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
        "source": "fastapi_passenger_cancellation",
    }


def _driver_history_update(ride_id: str, ride: dict[str, Any], status: str) -> dict[str, Any]:
    """Build a server-owned history record for driver lifecycle transitions."""
    cancelled = status == "cancelled_by_driver"
    completed = status == "completed"
    fare_adj = ride.get("fare_adjustment") or {}
    planned_km = float(ride.get("distance_km") or 0.0)
    if "charged_distance_km" in fare_adj:
        actual_distance_km = float(fare_adj["charged_distance_km"] or 0.0)
    elif completed:
        actual_distance_km = planned_km
    else:
        actual_distance_km = 0.0
    return {
        "ride_id": ride_id,
        "passenger_id": ride.get("passenger_id"),
        "driver_id": ride.get("driver_id"),
        "pickup_location": ride.get("pickup_display_address") or ride.get("pickup_name") or "Pickup not recorded",
        "drop_location": ride.get("drop_display_address") or ride.get("drop_name") or "Drop not recorded",
        "pickup_display_address": ride.get("pickup_display_address") or "",
        "drop_display_address": ride.get("drop_display_address") or "",
        "drop_full_address": ride.get("drop_full_address") or "",
        "verifiedAt": ride.get("pinVerifiedAt") or fb_firestore.SERVER_TIMESTAMP,
        "completedAt": fb_firestore.SERVER_TIMESTAMP if completed else None,
        "cancelledAt": fb_firestore.SERVER_TIMESTAMP if cancelled else None,
        "finalStatusAt": fb_firestore.SERVER_TIMESTAMP,
        "distance_km": round(actual_distance_km, 3),
        "planned_distance_km": round(float(fare_adj.get("planned_distance_km", planned_km)), 3),
        "actual_travelled_km": round(float(fare_adj.get("travelled_after_pickup_km", actual_distance_km)), 3),
        "duration_minutes": float(ride.get("duration_minutes") or 0),
        "fare_amount": float(ride.get("fare") or 0),
        "quoted_fare_amount": float(ride.get("quoted_fare") or ride.get("fare_original") or ride.get("fare") or 0),
        "fare_adjustment": fare_adj,
        "distance_status": ride.get("distance_status") or "zero",
        "counted_distance_km": round(float(ride.get("counted_distance_km") or 0.0), 3),
        "distance_reconciliation": ride.get("distance_reconciliation") or {},
        "trip_status": status,
        "final_status": "completed" if completed else "cancelled" if cancelled else "verified",
        "cancelled_by": "driver" if cancelled else "",
        "payment_status": ride.get("payment_status") or "pending",
        "driver_name": ride.get("driver_name") or "Driver",
        "passenger_name": ride.get("passenger_name") or "Passenger",
        "vehicle_model": ride.get("vehicle_model") or "Vehicle",
        "vehicle_number": ride.get("vehicle_number") or "Number not recorded",
        "vehicle_type": ride.get("vehicle_type") or "",
        "service_name": ride.get("service_name") or "",
        "source": "fastapi_driver_lifecycle",
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
    }


@router.post("")
async def create_passenger_ride(
    body: RideCreateBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Create a ride using server-calculated route, fare, PIN, and dispatch."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    ride_requested_at = datetime.now(timezone.utc)
    is_share = (getattr(body, "rideType", "normal") == "share") or (body.vehicleType.strip().lower() == "share")
    lookup_vehicle = "auto" if is_share else body.vehicleType.strip().lower()
    service = get_service_fare_policy(lookup_vehicle, ride_requested_at)
    if not service:
        raise ApiError("Choose a supported ride service.", 400)
    pickup_lat = _coordinate(body.pickupLat, -90, 90)
    pickup_lng = _coordinate(body.pickupLng, -180, 180)
    drop_lat = _coordinate(body.dropLat, -90, 90)
    drop_lng = _coordinate(body.dropLng, -180, 180)
    if _haversine_km(pickup_lat, pickup_lng, drop_lat, drop_lng) < 0.01:
        raise ApiError("Pickup and destination must be different.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile_snapshot = db.collection("users").document(uid).get()
        profile = profile_snapshot.to_dict() or {}
        _require_role(profile, "passenger", "Only passengers can create ride requests.")
        distance_km, duration_minutes, route_polyline = await _server_route(pickup_lat, pickup_lng, drop_lat, drop_lng)
        if not math.isfinite(distance_km) or distance_km < 0 or distance_km > MAX_SERVICEABLE_DISTANCE_KM:
            raise ApiError("This destination is outside LiphtUp's current service area.", 400)
        
        fare = calculate_share_fare(distance_km * 1000) if is_share else _calculate_fare(service, distance_km)
        priority_candidates: list[dict[str, Any]] = []
        if is_share:
            try:
                active_trips = db.collection("shareTrips").where("status", "==", "active").stream()
                for trip_snap in active_trips:
                    trip_data = trip_snap.to_dict() or {}
                    seats_used = int(trip_data.get("seatsUsed") or 0)
                    if seats_used >= SHARE_MAX_SEATS:
                        continue
                    driver_id = trip_data.get("driverId")
                    if not driver_id:
                        continue

                    anchor_id = trip_data.get("anchorRideId")
                    anchor_drop_lat = None
                    anchor_drop_lng = None
                    if anchor_id:
                        a_doc = db.collection("rides").document(anchor_id).get()
                        if a_doc.exists:
                            a_data = a_doc.to_dict() or {}
                            anchor_drop_lat = a_data.get("drop_lat")
                            anchor_drop_lng = a_data.get("drop_lng")

                    if anchor_drop_lat is not None and anchor_drop_lng is not None:
                        anchor_dist_m = (
                            _haversine_km(
                                drop_lat,
                                drop_lng,
                                float(anchor_drop_lat),
                                float(anchor_drop_lng),
                            )
                            * 1000.0
                        )
                        if anchor_dist_m > SHARE_ZONE_RADIUS_M:
                            continue

                    drv_presence = db.collection("driverPresence").document(driver_id).get()
                    drv_loc = drv_presence.to_dict().get("driverLocation", {}) if drv_presence.exists else {}
                    drv_lat = drv_loc.get("lat")
                    drv_lng = drv_loc.get("lng")
                    if drv_lat is None or drv_lng is None:
                        continue
                    try:
                        from ..core.fee_engine import get_driver_fee_summary
                        fee_sum = get_driver_fee_summary(db, driver_id)
                        if (fee_sum.get("restriction") or {}).get("is_restricted"):
                            continue
                    except Exception:
                        pass

                    pickup_dist_m = (
                        _haversine_km(
                            pickup_lat,
                            pickup_lng,
                            float(drv_lat),
                            float(drv_lng),
                        )
                        * 1000.0
                    )
                    if pickup_dist_m > SHARE_MAX_PICKUP_M:
                        continue

                    pending_stops = [
                        s for s in trip_data.get("stopOrder", []) if s.get("status") != "completed"
                    ]
                    cand_pickup = {
                        "rideId": "candidate",
                        "kind": "pickup",
                        "lat": pickup_lat,
                        "lng": pickup_lng,
                        "status": "pending",
                    }
                    cand_drop = {
                        "rideId": "candidate",
                        "kind": "drop",
                        "lat": drop_lat,
                        "lng": drop_lng,
                        "status": "pending",
                    }

                    baseline_etas: dict[str, str] = {}
                    for cid in trip_data.get("childRideIds", []):
                        c_doc = db.collection("rides").document(cid).get()
                        if c_doc.exists:
                            c_data = c_doc.to_dict() or {}
                            b = c_data.get("baselineEtaIso") or (c_data.get("sharedInfo") or {}).get("baselineEtaIso")
                            if b:
                                baseline_etas[cid] = str(b)

                    opt_route = find_optimal_share_route(
                        (float(drv_lat), float(drv_lng)),
                        pending_stops,
                        baseline_etas,
                        candidate_stops=[cand_pickup, cand_drop],
                    )
                    if opt_route is not None and opt_route.get("valid"):
                        priority_candidates.append({
                            "driverId": driver_id,
                            "pickupDistM": pickup_dist_m,
                            "detourMin": float(opt_route.get("max_delay_min", 0.0)),
                        })
            except Exception:
                pass

        if priority_candidates:
            priority_candidates.sort(key=lambda x: (x["pickupDistM"], x["detourMin"]))
            priority_driver_ids = [c["driverId"] for c in priority_candidates[:SHARE_MAX_OFFER_DRIVERS]]
            first_driver_id = priority_driver_ids[0]
            driver_ids = [first_driver_id]
            is_priority = True
        else:
            drivers = _available_drivers(db, pickup_lat, pickup_lng, "auto" if is_share else body.vehicleType.strip().lower())
            first_batch = drivers[:DISPATCH_BATCH_SIZE]
            driver_ids = [driver["uid"] for driver in first_batch]
            is_priority = False
            priority_driver_ids = []

        ride_ref = db.collection("rides").document()

        ride_data = {
            "passenger_id": uid,
            "passenger_name": str(profile.get("name") or user.get("name") or "Passenger")[:80],
            "passenger_phone": str(profile.get("phone") or user.get("phone_number") or "")[:40],
            "passenger_gender": str(profile.get("gender") or "Others")[:20],
            "pickup_name": body.pickupName.strip(),
            "drop_name": body.dropName.strip(),
            "drop_full_address": body.dropFullAddress.strip(),
            "pickup_lat": pickup_lat,
            "pickup_lng": pickup_lng,
            "drop_lat": drop_lat,
            "drop_lng": drop_lng,
            "distance_km": round(distance_km, 2),
            "duration_minutes": duration_minutes,
            # Saved so post-trip fare adjustment can measure how much of the
            # trip the driver actually drove along the real road, instead of
            # a straight line -- see road_distance_along_route_km() in
            # api/core/geo.py and _driver_fare_adjustment() below.
            "route_polyline": route_polyline,
            "fare": fare,
            "quoted_fare": fare,
            "fare_original": fare,
            "fare_base": service["base"] if not is_share else fare,
            "fare_per_km": service["per_km"] if not is_share else 0,
            "fare_min": service["min_fare"] if not is_share else fare,
            "fare_is_night": service["is_night_fare"] if not is_share else False,
            "fare_requested_at": ride_requested_at.isoformat(),
            "fare_currency": "INR",
            "vehicle_type": "auto" if is_share else body.vehicleType.strip().lower(),
            "service_name": "Shared Ride" if is_share else service["name"],
            "passenger_capacity": SHARE_MAX_SEATS if is_share else service["capacity"],
            "rideType": "share" if is_share else (getattr(body, "rideType", "normal") or "normal"),
            "fareLocked": fare if is_share else None,
            "status": "pending",
            "driver_id": None,
            "driver_name": None,
            "driver_phone": None,
            "vehicle_model": None,
            "vehicle_number": None,
            "driverAvailabilitySnapshot": None,
            "payment_methods": ["cash", "upi"],
            "payment_status": "pending",
            # No PIN is assigned at request time. It is only generated once a
            # driver accepts the ride (see accept_driver_ride below), so the
            # passenger never sees a pickup PIN before there is an assigned
            # driver to share it with.
            "verification_pin": None,
            "dispatch_mode": "priority_share" if is_priority else ("auto_share" if is_share else "normal"),
            "priority_driver_ids": priority_driver_ids if is_priority else [],
            "current_offer_driver_id": first_driver_id if is_priority else None,
            "offer_expires_at": (ride_requested_at + timedelta(seconds=SHARE_OFFER_TIMEOUT_S)).isoformat() if is_priority else None,
            "priority_window_expires_at": (ride_requested_at + timedelta(seconds=SHARE_PRIORITY_WINDOW_S)).isoformat() if is_priority else None,
            "detour_minutes": round(priority_candidates[0]["detourMin"], 1) if is_priority else 0.0,
            "eligible_driver_ids": driver_ids,
            "notified_driver_ids": driver_ids,
            "rejected_driver_ids": [],
            "dispatch_batch_size": DISPATCH_BATCH_SIZE,
            "dispatch_timeout_ms": DISPATCH_TIMEOUT_MS,
            "dispatch_total_candidates": len(priority_candidates) if is_priority else len(drivers),
            "dispatch_round": 1 if driver_ids else 0,
            "search_status": "searching_nearby_drivers",
            "createdAt": fb_firestore.SERVER_TIMESTAMP,
        }

        transaction = db.transaction()

        @fb_firestore.transactional
        def create_transaction(tx):
            # Only block if there is a ride already accepted or ongoing with an assigned driver
            ongoing_query = (
                db.collection("rides")
                .where("passenger_id", "==", uid)
                .where("status", "in", ["accepted", "arrived", "started", "en_route"])
                .limit(1)
            )
            if list(ongoing_query.stream(transaction=tx)):
                raise ApiError("You already have an ongoing trip with a driver.", 409)

            # Auto-cancel any unaccepted searching/pending ride documents for this passenger
            unaccepted_query = (
                db.collection("rides")
                .where("passenger_id", "==", uid)
                .where("status", "in", ["pending", "searching", "dispatching"])
            )
            old_docs = list(unaccepted_query.stream(transaction=tx))
            for old_doc in old_docs:
                old_data = old_doc.to_dict() or {}
                tx.update(old_doc.reference, {
                    "status": "cancelled_by_passenger",
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
                old_p_id = old_data.get("pendingRequestId")
                if old_p_id:
                    try:
                        tx.update(db.collection("pendingRideRequests").document(str(old_p_id)), {
                            "status": "cancelled",
                            "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        })
                    except Exception:
                        pass

            tx.set(ride_ref, ride_data)

        create_transaction(transaction)
        _cancel_all_passenger_pending_requests(db, uid, reason="superseded_by_live_ride")
        for d_id in driver_ids:
            try:
                if is_share:
                    n_title = "Share Ride Add-on" if is_priority else "Share Ride request"
                    n_body = f"Shared Ride: {body.pickupName.strip()} -> {body.dropName.strip()} (₹{fare})"
                    n_payload = {
                        "type": "share_addon" if is_priority else "share_ride",
                        "rideId": ride_ref.id,
                        "rideType": "share",
                        "fare": str(fare),
                        "pickupLocation": body.pickupName.strip(),
                        "dropLocation": body.dropName.strip(),
                        "detourMinutes": str(round(priority_candidates[0]["detourMin"], 1)) if is_priority else "0",
                        "url": f"{APP_BASE_URL}/driver-service?rideId={ride_ref.id}&from=push",
                    }
                else:
                    n_title = "New Ride Request"
                    n_body = f"Ride: {body.pickupName.strip()} -> {body.dropName.strip()} (₹{fare})"
                    n_payload = {
                        "type": "NEW_PASSENGER_AVAILABLE",
                        "rideId": ride_ref.id,
                        "rideType": str(ride_data.get("rideType") or "normal"),
                        "fare": str(fare),
                        "pickupLocation": body.pickupName.strip(),
                        "dropLocation": body.dropName.strip(),
                        "url": f"{APP_BASE_URL}/driver-service?rideId={ride_ref.id}&from=push",
                    }
                _send_driver_push_notification(db, d_id, n_title, n_body, n_payload)
            except Exception:
                pass

        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                ride_ref.id,
                action="created",
                actor_id=uid,
                actor_role="passenger",
                details={"vehicle_type": body.vehicleType, "ride_type": ride_data.get("rideType"), "fare": fare},
            )
        except Exception:
            pass

        try:
            DispatchPoolManager.sync_passenger_wpp(
                db=db,
                passenger_id=uid,
                pickup={"lat": pickup_lat, "lng": pickup_lng, "name": body.pickupName},
                drop={"lat": drop_lat, "lng": drop_lng, "name": body.dropName, "address": body.dropFullAddress},
                fare=fare,
                vehicle_type=ride_data.get("vehicle_type", "auto"),
                wants_share=is_share,
                seats=1,
                ride_id=ride_ref.id,
                metadata={"distance_km": distance_km, "duration_minutes": duration_minutes},
            )
            _dispatch_with_fallback(db)
        except Exception as p_err:
            print(f"Pool sync on create ride error: {p_err}")

        return {
            "ok": True,
            "rideId": ride_ref.id,
            "notifiedDriverIds": driver_ids,
            "ride": {key: value for key, value in ride_data.items() if key != "createdAt"},
        }
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not create this ride request.", 503)


# ---------------------------------------------------------------------------
# Pending Ride Requests (Feature 3): notify_only / auto / schedule
# IMPORTANT: These fixed-path routes MUST be registered before the
# /{ride_id} wildcard routes so FastAPI matches them without ambiguity.
# ---------------------------------------------------------------------------

def _cancel_all_passenger_pending_requests(
    db: Any,
    uid: str,
    reason: str = "cancelled_by_passenger",
    exclude_request_id: Optional[str] = None,
) -> None:
    """Cancel any active pendingRideRequests, dispatchNotifyMe, and dispatchScheduled docs for a passenger."""
    if not db or not uid:
        return
    now_ts = datetime.now(timezone.utc).timestamp()
    try:
        pending_docs = list(
            db.collection("pendingRideRequests")
            .where("passengerId", "==", uid)
            .where("status", "in", ["pending", "dispatching"])
            .stream()
        )
        for p_doc in pending_docs:
            if exclude_request_id and p_doc.id == exclude_request_id:
                continue
            try:
                p_doc.reference.update({
                    "status": "cancelled",
                    "cancelReason": reason[:100],
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
            except Exception:
                pass
            try:
                db.collection("dispatchNotifyMe").document(p_doc.id).update({
                    "status": "cancelled",
                    "updated_at": now_ts,
                })
            except Exception:
                pass
            try:
                db.collection("dispatchScheduled").document(p_doc.id).update({
                    "status": "cancelled",
                    "updated_at": now_ts,
                })
            except Exception:
                pass
            try:
                DispatchPoolManager.remove_passenger_wpp(db, p_doc.id, reason=reason)
            except Exception:
                pass
    except Exception as exc:
        logger.debug("Cleanup of passenger pending requests skipped: %s", exc)


@router.get("/pending-request/active")
def get_active_pending_request(
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Fetch active pending ride request for the passenger with lazy-expiry enforcement."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    db = fb_firestore.client(get_admin_app())

    # If the passenger already has an accepted/ongoing ride, any pending request is already fulfilled/superseded
    try:
        ongoing_rides = list(
            db.collection("rides")
            .where("passenger_id", "==", uid)
            .where("status", "in", ["accepted", "arrived", "started", "en_route"])
            .limit(1)
            .stream()
        )
        if ongoing_rides:
            _cancel_all_passenger_pending_requests(db, uid, reason="ride_already_accepted")
            return {"ok": True, "hasActivePending": False, "pendingRequest": None}
    except Exception:
        pass

    pending_q = (
        db.collection("pendingRideRequests")
        .where("passengerId", "==", uid)
        .where("status", "in", ["pending", "dispatching"])
        .limit(1)
    )
    docs = list(pending_q.stream())
    if not docs:
        return {"ok": True, "hasActivePending": False, "pendingRequest": None}

    doc = docs[0]
    data = doc.to_dict() or {}
    now = datetime.now(timezone.utc)
    expires_at = data.get("expiresAt")
    if expires_at:
        exp_time = (
            expires_at
            if isinstance(expires_at, datetime)
            else (datetime.fromtimestamp(expires_at.timestamp(), tz=timezone.utc) if hasattr(expires_at, "timestamp") else None)
        )
        if exp_time and now > exp_time:
            doc.reference.update({"status": "expired", "updatedAt": fb_firestore.SERVER_TIMESTAMP})
            _log_demand_event(db, "pending_expired", {"requestId": doc.id, "passengerId": uid})
            return {"ok": True, "hasActivePending": False, "pendingRequest": None}

    return {
        "ok": True,
        "hasActivePending": True,
        "pendingRequest": {**_safe_ride_dict(data), "requestId": doc.id},
    }


def check_driver_available_for_pickup(
    db: Any,
    pickup_lat: float,
    pickup_lng: float,
    search_radius_km: float = 5.0,
    vehicle_type: str = "auto",
    excluded_driver_ids: Optional[set[str]] = None,
) -> Optional[dict[str, Any]]:
    """Check whether any online/searching driver is currently within pickup radius."""
    if not db or pickup_lat is None or pickup_lng is None:
        return None
    req_veh = (vehicle_type or "auto").strip().lower()
    excluded = excluded_driver_ids or set()
    now_ts = datetime.now(timezone.utc).timestamp()

    def _is_user_truly_available(driver_id: str) -> bool:
        """Double-check users/{driverId} so stale DAP/driverPresence docs never trigger false alerts."""
        try:
            u_snap = db.collection("users").document(driver_id).get()
            if not u_snap or not getattr(u_snap, "exists", False):
                return False
            u_val = u_snap.to_dict() or {}
            if u_val.get("verificationStatus") != "approved":
                return False
            avail = str(u_val.get("driverAvailability") or "").strip().lower()
            if avail not in ("searching", "online"):
                return False
            if u_val.get("desiredAvailability") == "offline":
                return False
            return True
        except Exception:
            return False

    # 1. First check DAP (Dispatch Available Pool)
    try:
        from ..dispatch.config import COLLECTION_DAP, DRIVER_STALE_TIMEOUT_SEC
        max_dap_age = max(DRIVER_STALE_TIMEOUT_SEC, 180)
        stream = db.collection(COLLECTION_DAP).where("state", "in", ["IDLE", "SHARE_OPEN"]).stream()
        for doc in stream:
            if doc.id in excluded:
                continue
            d_val = doc.to_dict() or {}
            last_seen = _timestamp_seconds(d_val.get("last_seen_at") or d_val.get("updated_at"))
            if last_seen is None or (now_ts - last_seen) > max_dap_age:
                continue
            d_veh = str(d_val.get("vehicle_type") or "auto").strip().lower()
            if req_veh == "share" and d_veh != "auto":
                continue
            if req_veh not in ("any", "share") and req_veh != d_veh:
                continue
            d_loc = d_val.get("loc") or {}
            d_lat = d_loc.get("lat")
            d_lng = d_loc.get("lng")
            if d_lat is not None and d_lng is not None:
                dist = _haversine_km(float(d_lat), float(d_lng), pickup_lat, pickup_lng)
                if dist <= search_radius_km and _is_user_truly_available(doc.id):
                    return {"driverId": doc.id, "distanceKm": dist, "vehicleType": d_veh}
    except Exception as exc:
        logger.debug("DAP check error in check_driver_available_for_pickup: %s", exc)

    # 2. Fallback check driverPresence
    try:
        p_stream = db.collection("driverPresence").where("driverAvailability", "in", ["searching", "online"]).limit(25).stream()
        for dp_doc in p_stream:
            if dp_doc.id in excluded:
                continue
            dp_val = dp_doc.to_dict() or {}
            if dp_val.get("isConnected") is False or dp_val.get("desiredAvailability") == "offline":
                continue
            dp_last_seen = _timestamp_seconds(dp_val.get("lastLocationAt") or dp_val.get("lastSeenAt") or dp_val.get("updatedAt"))
            if dp_last_seen is None or (now_ts - dp_last_seen) > DRIVER_LOCATION_VISIBLE_SECONDS:
                continue
            dp_loc = dp_val.get("driverLocation") or {}
            dp_lat = dp_loc.get("lat")
            dp_lng = dp_loc.get("lng")
            if dp_lat is not None and dp_lng is not None:
                dp_veh = str(dp_val.get("vehicle_type") or dp_val.get("vehicleType") or "auto").strip().lower()
                if req_veh == "share" and dp_veh != "auto":
                    continue
                if req_veh not in ("any", "share") and req_veh != dp_veh:
                    continue
                dist = _haversine_km(float(dp_lat), float(dp_lng), pickup_lat, pickup_lng)
                if dist <= search_radius_km and _is_user_truly_available(dp_doc.id):
                    return {"driverId": dp_doc.id, "distanceKm": dist, "vehicleType": dp_veh}
    except Exception as exc:
        logger.debug("driverPresence check error in check_driver_available_for_pickup: %s", exc)

    return None


def check_and_notify_pending_passengers(
    db: Any,
    driver_uid: str,
    driver_loc: Optional[dict[str, Any]] = None,
    driver_vehicle_type: str = "auto",
) -> int:
    """Notify any nearby waiting passengers in notify_only or scheduled mode when a driver is free."""
    if not db or not driver_uid:
        return 0
    if not driver_loc or not isinstance(driver_loc, dict):
        return 0
    d_lat = _coord_or_none(driver_loc.get("lat"))
    d_lng = _coord_or_none(driver_loc.get("lng"))
    if d_lat is None or d_lng is None:
        return 0

    driver_veh = (driver_vehicle_type or "auto").strip().lower()
    now_dt = datetime.now(timezone.utc)
    now_ts = now_dt.timestamp()
    notified_count = 0

    try:
        pending_docs = list(
            db.collection("pendingRideRequests")
            .where("status", "==", "pending")
            .limit(50)
            .stream()
        )
        for doc in pending_docs:
            data = doc.to_dict() or {}
            passenger_id = str(data.get("passengerId") or "")
            if not passenger_id or passenger_id == driver_uid:
                continue

            last_notified = data.get("lastNotifiedAt")
            if last_notified:
                last_sec = _timestamp_seconds(last_notified)
                if last_sec and (now_ts - last_sec) < 300:
                    continue

            rejected_drivers = list(data.get("rejected_driver_ids") or [])
            if driver_uid in rejected_drivers:
                continue

            mode = str(data.get("mode") or "notify_only").strip().lower()
            if mode == "schedule":
                activates_at = data.get("activatesAt")
                if activates_at:
                    act_dt = _to_utc_datetime(activates_at)
                    if act_dt and act_dt > (now_dt + timedelta(minutes=20)):
                        continue

            req_veh = str(data.get("vehicleType") or "auto").strip().lower()
            if req_veh != "any" and req_veh != "share" and driver_veh != "any" and req_veh != driver_veh:
                continue

            pickup = data.get("pickup") or {}
            p_lat = _coord_or_none(pickup.get("lat"))
            p_lng = _coord_or_none(pickup.get("lng"))
            if p_lat is None or p_lng is None:
                continue

            search_radius_m = float(data.get("searchRadius") or 5000.0)
            search_radius_km = search_radius_m / 1000.0
            dist = _haversine_km(d_lat, d_lng, p_lat, p_lng)
            if dist <= search_radius_km:
                doc.reference.update({
                    "lastNotifiedAt": fb_firestore.SERVER_TIMESTAMP,
                    "matchedDriverId": driver_uid,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
                try:
                    db.collection("dispatchNotifyMe").document(doc.id).update({
                        "lastNotifiedAt": fb_firestore.SERVER_TIMESTAMP,
                        "updated_at": now_ts,
                    })
                except Exception:
                    pass

                p_name = pickup.get("name") or "your pickup location"
                title = "Driver Available Nearby!" if mode != "schedule" else "Driver Available for Scheduled Ride!"
                body = f"An approved driver is now available near {p_name}. Tap to start searching now!"
                _send_passenger_push_and_inapp(
                    db=db,
                    passenger_id=passenger_id,
                    title=title,
                    body=body,
                    data_payload={
                        "requestId": doc.id,
                        "type": "pending_driver_available",
                        "driverId": driver_uid,
                        "url": f"{APP_BASE_URL}/services?restorePending={doc.id}",
                    },
                )
                try:
                    DispatchPoolManager.enqueue_notification(
                        db,
                        recipient_id=passenger_id,
                        recipient_role="passenger",
                        notif_type="pending_driver_available",
                        title=title,
                        body=body,
                        data={
                            "requestId": doc.id,
                            "type": "pending_driver_available",
                            "driverId": driver_uid,
                            "url": f"{APP_BASE_URL}/services?restorePending={doc.id}",
                        },
                    )
                except Exception:
                    pass

                notified_count += 1
    except Exception as exc:
        logger.warning("Error in check_and_notify_pending_passengers: %s", exc)

    return notified_count


@router.post("/pending-request")
async def create_pending_request(
    body: PendingRideRequestBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Create or update a persistent pending ride request (Feature 3)."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    db = fb_firestore.client(get_admin_app())
    profile = db.collection("users").document(uid).get().to_dict() or {}
    _require_role(profile, "passenger", "Only passengers can create pending ride requests.")

    pickup_lat = _coordinate(body.pickupLat, -90, 90)
    pickup_lng = _coordinate(body.pickupLng, -180, 180)
    drop_lat = _coordinate(body.dropLat, -90, 90)
    drop_lng = _coordinate(body.dropLng, -180, 180)
    mode = body.mode.strip().lower()
    if mode not in {"auto", "notify_only", "schedule"}:
        mode = "notify_only"

    # Check for no-show cooldown on auto mode
    if mode == "auto":
        no_show_count = int(profile.get("autoNoShowCount") or 0)
        last_no_show = _timestamp_seconds(profile.get("lastAutoNoShowAt"))
        if no_show_count >= MAX_AUTO_NO_SHOW_THRESHOLD and last_no_show:
            elapsed = datetime.now(timezone.utc).timestamp() - last_no_show
            if elapsed < AUTO_NO_SHOW_COOLDOWN_SECONDS:
                remaining_min = math.ceil((AUTO_NO_SHOW_COOLDOWN_SECONDS - elapsed) / 60)
                raise ApiError(
                    f"Auto-booking is temporarily cooling down ({remaining_min} min remaining) due to recent missed requests. Please use 'Notify Me' mode instead.",
                    429,
                )

    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(seconds=PENDING_REQUEST_DEFAULT_TTL_SECONDS)
    activates_at_dt = None
    if body.activatesAt:
        activates_at_dt = _to_utc_datetime(body.activatesAt)
        if activates_at_dt:
            expires_at = max(now + timedelta(seconds=PENDING_REQUEST_DEFAULT_TTL_SECONDS), activates_at_dt + timedelta(hours=2))

    # Atomically supersede any unaccepted live ride search documents for this passenger
    excluded_driver_ids: set[str] = set()
    try:
        unaccepted_rides = list(
            db.collection("rides")
            .where("passenger_id", "==", uid)
            .where("status", "in", ["pending", "searching", "dispatching"])
            .stream()
        )
        for old_ride_doc in unaccepted_rides:
            old_r_data = old_ride_doc.to_dict() or {}
            for rej_id in (old_r_data.get("rejected_driver_ids") or []):
                if rej_id:
                    excluded_driver_ids.add(str(rej_id))
            for not_id in (old_r_data.get("notified_driver_ids") or []):
                if not_id:
                    excluded_driver_ids.add(str(not_id))
            try:
                old_ride_doc.reference.update({
                    "status": "cancelled_by_passenger",
                    "cancelReason": "switched_to_pending_request",
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
            except Exception:
                pass
            try:
                DispatchPoolManager.remove_passenger_wpp(db, old_ride_doc.id, reason="switched_to_pending_request")
            except Exception:
                pass
        if unaccepted_rides and mode != "auto":
            try:
                DispatchPoolManager.remove_passenger_wpp(db, uid, reason="switched_to_pending_request")
            except Exception:
                pass
    except Exception as sup_err:
        logger.debug("Supersede live rides in create_pending_request skipped: %s", sup_err)

    # Prevent duplicate active requests by reusing existing active document
    existing_q = (
        db.collection("pendingRideRequests")
        .where("passengerId", "==", uid)
        .where("status", "in", ["pending", "dispatching"])
        .limit(1)
    )
    existing_docs = list(existing_q.stream())
    if existing_docs:
        req_ref = existing_docs[0].reference
        for extra_doc in existing_docs[1:]:
            try:
                extra_doc.reference.update({
                    "status": "cancelled",
                    "cancelReason": "replaced_by_new_pending_request",
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
            except Exception:
                pass
    else:
        req_ref = db.collection("pendingRideRequests").document()

    fare_estimate = body.fareEstimate or {}
    pending_vehicle_type = body.vehicleType.strip().lower() or "auto"
    pending_is_share = (
        str(getattr(body, "rideType", "") or "").strip().lower() == "share"
        or pending_vehicle_type == "share"
    )
    pending_fare = float(fare_estimate.get("fare") or 0)
    pending_distance_km = float(fare_estimate.get("distance_km") or 0)
    if pending_is_share:
        pending_vehicle_type = "auto"
        if pending_distance_km <= 0:
            pending_distance_km = _haversine_km(pickup_lat, pickup_lng, drop_lat, drop_lng)
        pending_fare = float(calculate_share_fare(pending_distance_km * 1000.0))
    pending_doc_data = {
        "requestId": req_ref.id,
        "passengerId": uid,
        "passengerName": str(profile.get("name") or "User")[:80],
        "passengerPhone": str(profile.get("phone") or "")[:40],
        "pickup": {
            "name": body.pickupName.strip()[:200],
            "address": body.pickupName.strip()[:200],
            "lat": pickup_lat,
            "lng": pickup_lng,
        },
        "drop": {
            "name": body.dropName.strip()[:200],
            "address": (body.dropFullAddress or "").strip()[:500] or body.dropName.strip()[:200],
            "lat": drop_lat,
            "lng": drop_lng,
        },
        "vehicleType": pending_vehicle_type,
        "rideType": "share" if pending_is_share else "normal",
        "searchRadius": float(body.searchRadius or 5000.0),
        "mode": mode,
        "status": "pending",
        "createdAt": fb_firestore.SERVER_TIMESTAMP,
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
        "expiresAt": expires_at,
        "activatesAt": activates_at_dt,
        "fare": pending_fare,
        "distanceKm": pending_distance_km,
        "fareEstimate": fare_estimate,
        "lockedByDriverId": None,
        "dispatchLockedAt": None,
        "rideId": None,
        "lastNotifiedAt": None,
        "matchedDriverId": None,
        "scheduleTimedOut": False,
        "cancelledAt": None,
        "cancelReason": None,
        "rejected_driver_ids": [],
    }

    # Check if an approved driver is already available nearby right now.
    # For scheduled rides in the future, do NOT trigger immediate driver notification until scheduled time arrives.
    search_radius_m = float(body.searchRadius or 5000.0)
    search_radius_km = search_radius_m / 1000.0
    immediate_driver = None
    should_check_immediate = (
        mode != "schedule"
        or activates_at_dt is None
        or now >= activates_at_dt
    )
    if should_check_immediate:
        try:
            immediate_driver = check_driver_available_for_pickup(
                db,
                pickup_lat=pickup_lat,
                pickup_lng=pickup_lng,
                search_radius_km=search_radius_km,
                vehicle_type=pending_vehicle_type,
                excluded_driver_ids=excluded_driver_ids,
            )
        except Exception as imm_err:
            logger.debug("Immediate driver check error: %s", imm_err)

    if immediate_driver:
        pending_doc_data["lastNotifiedAt"] = fb_firestore.SERVER_TIMESTAMP
        pending_doc_data["matchedDriverId"] = immediate_driver["driverId"]
        try:
            _send_passenger_push_and_inapp(
                db=db,
                passenger_id=uid,
                title="Driver Available Nearby!" if mode != "schedule" else "Driver Available for Scheduled Ride!",
                body=f"An approved driver is now available near {body.pickupName}. Tap to start searching now!",
                data_payload={
                    "requestId": req_ref.id,
                    "type": "pending_driver_available",
                    "driverId": immediate_driver["driverId"],
                    "url": f"{APP_BASE_URL}/services?restorePending={req_ref.id}",
                },
            )
        except Exception as notif_err:
            logger.debug("Error sending immediate notification: %s", notif_err)

    req_ref.set(pending_doc_data, merge=True)

    now_ts = now.timestamp()
    try:
        if mode == "auto":
            DispatchPoolManager.sync_passenger_wpp(
                db=db,
                passenger_id=uid,
                pickup={"lat": pickup_lat, "lng": pickup_lng, "name": body.pickupName},
                drop={"lat": drop_lat, "lng": drop_lng, "name": body.dropName, "address": body.dropFullAddress},
                fare=pending_fare,
                vehicle_type=pending_vehicle_type,
                wants_share=pending_is_share,
                seats=1,
                mode="auto",
                pending_request_id=req_ref.id,
                metadata={"distance_km": pending_distance_km},
            )
            _dispatch_with_fallback(db)
        elif mode == "schedule":
            db.collection("dispatchScheduled").document(req_ref.id).set(pending_doc_data, merge=True)
            try:
                db.collection("dispatchNotifyMe").document(req_ref.id).update({"status": "cancelled", "updated_at": now_ts})
            except Exception:
                pass
            nudge_dispatch(db)
        elif mode in ("notify_only", "notify"):
            db.collection("dispatchNotifyMe").document(req_ref.id).set(pending_doc_data, merge=True)
            try:
                db.collection("dispatchScheduled").document(req_ref.id).update({"status": "cancelled", "updated_at": now_ts})
            except Exception:
                pass
            nudge_dispatch(db)
    except Exception as exc:
        print(f"Pool sync on create pending request error: {exc}")

    _log_demand_event(db, "pending_created", {
        "requestId": req_ref.id,
        "passengerId": uid,
        "mode": mode,
        "searchRadius": float(body.searchRadius or 5000.0),
        "vehicleType": body.vehicleType,
        "pickupLat": pickup_lat,
        "pickupLng": pickup_lng,
    })

    return {
        "ok": True,
        "requestId": req_ref.id,
        "mode": mode,
        "expiresAt": expires_at.isoformat(),
        "driverAvailableImmediately": bool(immediate_driver),
        "matchedDriverId": immediate_driver["driverId"] if immediate_driver else None,
        "pendingRequest": {**_safe_ride_dict(pending_doc_data), "requestId": req_ref.id},
    }


@router.post("/pending-request/{request_id}/cancel")
def cancel_pending_request(
    request_id: str,
    body: PendingRideCancelBody = PendingRideCancelBody(),
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Cancel an active pending ride request safely without blocking the user."""
    uid = str(user.get("uid") or "").strip()
    clean_req_id = request_id.strip()[:160]

    try:
        db = fb_firestore.client(get_admin_app())
        doc_ref = db.collection("pendingRideRequests").document(clean_req_id)
        doc_snap = doc_ref.get()
        if doc_snap.exists:
            doc_data = doc_snap.to_dict() or {}
            req_owner = str(doc_data.get("passengerId") or doc_data.get("passenger_id") or "").strip()
            is_admin = bool(user.get("admin") or user.get("role") == "admin")
            if req_owner and uid and req_owner != uid and not is_admin:
                raise ApiError("You can only cancel your own pending request.", 403)
            doc_ref.update({
                "status": "cancelled",
                "cancelReason": (body.reason or "cancelled_by_user")[:100],
                "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            })
            linked_ride_id = doc_data.get("rideId")
            linked_targets: set[str] = set()
            if linked_ride_id:
                try:
                    r_ref = db.collection("rides").document(str(linked_ride_id))
                    r_snap = r_ref.get()
                    if r_snap.exists:
                        r_data = r_snap.to_dict() or {}
                        r_ref.update({
                            "status": "cancelled_by_passenger",
                            "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        })
                        assigned_driver = str(r_data.get("driver_id") or r_data.get("driverId") or "").strip()
                        if assigned_driver and r_data.get("status") in {"accepted", "arrived", "started", "en_route"}:
                            linked_targets = {assigned_driver}
                except Exception:
                    pass
            all_cancel_targets = linked_targets
            for target_drv in all_cancel_targets:
                try:
                    _send_driver_push_notification(
                        db,
                        target_drv,
                        "Ride Cancelled",
                        "The passenger has cancelled this ride request.",
                        {"type": "RIDE_CANCELLED", "requestId": clean_req_id, "rideId": str(linked_ride_id or "")},
                    )
                except Exception:
                    pass
            try:
                _log_demand_event(db, "pending_cancelled", {
                    "requestId": clean_req_id,
                    "passengerId": uid,
                    "reason": (body.reason or "cancelled_by_user")[:100],
                })
            except Exception:
                pass
    except Exception as exc:
        print(f"Cancel pending request exception handled: {exc}")

    try:
        DispatchPoolManager.remove_passenger_wpp(db, clean_req_id, reason="cancelled_by_user")
        DispatchPoolManager.remove_passenger_wpp(db, uid, reason="cancelled_by_user")
    except Exception:
        pass

    try:
        now_ts = datetime.now(timezone.utc).timestamp()
        db.collection("dispatchNotifyMe").document(clean_req_id).update({"status": "cancelled", "updated_at": now_ts})
    except Exception:
        pass
    try:
        now_ts = datetime.now(timezone.utc).timestamp()
        db.collection("dispatchScheduled").document(clean_req_id).update({"status": "cancelled", "updated_at": now_ts})
    except Exception:
        pass

    return {"ok": True, "requestId": clean_req_id, "status": "cancelled"}


# ---------------------------------------------------------------------------
# End of pending-request routes
# ---------------------------------------------------------------------------


@router.post("/{ride_id}/transition")
def transition_driver_ride(
    ride_id: str,
    body: DriverTransitionBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Apply an authorized driver state transition in one Firestore transaction."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    action = body.action.strip().lower()
    allowed = {
        "arrive": ({"accepted"}, "arrived"),
        "start": ({"arrived"}, "started"),
        "verify_pin": ({"accepted", "arrived"}, "en_route"),
        "complete": ({"started", "en_route"}, "completed"),
        "cancel": ({"accepted", "arrived", "started", "en_route"}, "cancelled_by_driver"),
        "skip": ({"arrived"}, "no_show"),
        "mark_paid": ({"completed"}, "completed"),
    }
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)
    if action not in allowed:
        raise ApiError("Unsupported ride transition.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can update rides.")
        ride_ref = db.collection("rides").document(clean_ride_id)
        history_ref = db.collection("tripHistory").document(clean_ride_id)
        user_ref = db.collection("users").document(uid)

        # Pre-compute distance reconciliation and redispatch candidates before transaction defensively
        MAX_DRIVER_CANCEL_REQUEUES = 3
        pre_reconciliation: Optional[ReconciliationResult] = None
        pre_requeue_candidates: list[str] = []
        if action in {"complete", "cancel", "skip"}:
            try:
                pre_snap = ride_ref.get()
                pre_ride = pre_snap.to_dict() or {} if pre_snap.exists else {}
                onboard = bool(pre_ride.get("pinVerifiedAt") or pre_ride.get("status") in {"started", "en_route"})
                if (
                    action == "cancel"
                    and not onboard
                    and pre_ride.get("rideType") != "share"
                    and str(pre_ride.get("status") or "").strip().lower() in {"accepted", "arrived"}
                    and int(pre_ride.get("driver_cancel_count") or 0) < MAX_DRIVER_CANCEL_REQUEUES
                ):
                    try:
                        p_lat = float(pre_ride.get("pickup_lat") or 0.0)
                        p_lng = float(pre_ride.get("pickup_lng") or 0.0)
                        veh = str(pre_ride.get("vehicle_type") or "auto")
                        existing_rejected = set(str(x) for x in (pre_ride.get("rejected_driver_ids") or []) if x)
                        existing_rejected.add(uid)
                        all_cands = _available_drivers(db, p_lat, p_lng, veh)
                        pre_requeue_candidates = [
                            str(c["uid"]) for c in all_cands
                            if c.get("uid") and str(c["uid"]) not in existing_rejected
                        ][:DISPATCH_BATCH_SIZE]
                    except Exception:
                        pre_requeue_candidates = []
                if action == "skip" or (action == "cancel" and not onboard):
                    pre_reconciliation = ReconciliationResult(
                        status=STATUS_AUTO_RESOLVED,
                        final_km=0.0,
                        provisional_km=0.0,
                        method="CANCELLED_BEFORE_PICKUP",
                        reason_codes=["BEFORE_PICKUP"],
                        evidence={"onboard": False, "action": action},
                    )
                else:
                    fare_adj_pre = _driver_fare_adjustment(pre_ride, action)
                    p_km = max(0.0, _finite_float(pre_ride.get("distance_km")))
                    t_km = max(0.0, _finite_float(fare_adj_pre.get("travelled_after_pickup_km")))
                    c0_km = max(0.0, _finite_float(fare_adj_pre.get("charged_distance_km")))
                    extra_km = _finite_float(fare_adj_pre.get("extra_dropoff_distance_km"))

                    pickup_time = pre_ride.get("pinVerifiedAt") or pre_ride.get("startedAt")
                    trip_d = None
                    if pickup_time:
                        p_sec = _timestamp_seconds(pickup_time)
                        if p_sec is not None:
                            trip_d = max(0.0, (datetime.now(timezone.utc).timestamp() - p_sec) / 60.0)

                    p_dur = _finite_float(pre_ride.get("duration_minutes") or pre_ride.get("durationMinutes"))
                    if p_dur <= 0:
                        p_dur = None

                    drop_dist_m = None
                    if fare_adj_pre.get("distance_to_drop_km") is not None and (pre_ride.get("drop_lat") or pre_ride.get("dropLat")):
                        drop_dist_m = round(_finite_float(fare_adj_pre.get("distance_to_drop_km")) * 1000.0, 1)

                    last_loc = pre_ride.get("driverLocationUpdatedAt") or pre_ride.get("lastLocationAt")
                    last_age = None
                    if last_loc:
                        l_sec = _timestamp_seconds(last_loc)
                        if l_sec is not None:
                            last_age = max(0.0, datetime.now(timezone.utc).timestamp() - l_sec)

                    n_samp = pre_ride.get("breadcrumb_count") or pre_ride.get("n_samples")
                    cov = pre_ride.get("coverage")
                    m_gap = pre_ride.get("max_gap_s")

                    rec_inputs = {
                        "P": p_km,
                        "T": t_km,
                        "C0": c0_km,
                        "extra_past_drop_km": extra_km,
                        "D": trip_d,
                        "PD": p_dur,
                        "n_samples": n_samp,
                        "coverage": cov,
                        "max_gap_s": m_gap,
                        "last_sample_age_s": last_age,
                        "final_dist_to_drop_m": drop_dist_m,
                        "terminated_by": "driver_complete" if action == "complete" else "driver_cancel",
                        "passenger_confirmed": pre_ride.get("passenger_confirmed"),
                        "mock_location": pre_ride.get("mock_location") or pre_ride.get("is_mock"),
                    }
                    pre_reconciliation = reconcile_ride_distance(rec_inputs)
            except Exception as exc:
                pre_reconciliation = ReconciliationResult(
                    status=STATUS_UNDER_REVIEW,
                    final_km=None,
                    provisional_km=0.0,
                    method="INTERNAL_ERROR",
                    reason_codes=["INTERNAL_ERROR"],
                    evidence={"error": str(exc)},
                )

        transaction = db.transaction()
        result: dict[str, Any] = {}

        @fb_firestore.transactional
        def transition_transaction(tx):
            snapshot = ride_ref.get(transaction=tx)
            if not snapshot.exists:
                raise ApiError("Ride not found.", 404)
            ride = snapshot.to_dict() or {}
            pre_parent_trip_id = ride.get("parentTripId")
            pre_parent_ref = db.collection("shareTrips").document(pre_parent_trip_id) if pre_parent_trip_id else None
            pre_parent_snap = pre_parent_ref.get(transaction=tx) if pre_parent_ref is not None else None
            if ride.get("driver_id") != uid:
                raise ApiError("Only the assigned driver can update this ride.", 403)
            current_status = ride.get("status")
            valid_statuses, next_status = allowed[action]
            if current_status not in valid_statuses:
                if action == "verify_pin" and current_status in {"en_route", "started"}:
                    result.update(ride)
                    result["status"] = current_status
                    return
                if action == "cancel" and current_status in {"cancelled", "cancelled_by_driver", "cancelled_by_passenger"}:
                    result.update(ride)
                    result["status"] = current_status
                    return
                if action == "complete" and current_status == "completed":
                    result.update(ride)
                    result["status"] = current_status
                    return
                raise ApiError("This ride cannot be updated from its current state.", 409)
            if action == "verify_pin":
                stored_pin = str(ride.get("verification_pin") or "").strip().zfill(4)
                entered_pin = body.pin.strip().zfill(4)
                if not stored_pin or stored_pin != entered_pin:
                    raise ApiError("Incorrect verification PIN. Please verify with the passenger.", 400)

            updates: dict[str, Any] = {"updatedAt": fb_firestore.SERVER_TIMESTAMP}
            if action == "arrive":
                updates.update({
                    "status": next_status,
                    "arrivedAt": fb_firestore.SERVER_TIMESTAMP,
                })
            elif action == "skip":
                arrived_at = ride.get("arrivedAt")
                if not arrived_at:
                    raise ApiError("Driver arrival time not recorded.", 400)
                if isinstance(arrived_at, datetime):
                    arrived_dt = arrived_at
                elif hasattr(arrived_at, "timestamp"):
                    arrived_dt = datetime.fromtimestamp(arrived_at.timestamp(), tz=timezone.utc)
                else:
                    try:
                        arrived_dt = datetime.fromisoformat(str(arrived_at).replace("Z", "+00:00"))
                    except Exception:
                        raise ApiError("Invalid arrival time.", 400)
                if arrived_dt.tzinfo is None:
                    arrived_dt = arrived_dt.replace(tzinfo=timezone.utc)
                now_utc = datetime.now(timezone.utc)
                if (now_utc - arrived_dt).total_seconds() < SHARE_PICKUP_WAIT_S:
                    raise ApiError(f"Must wait at least {SHARE_PICKUP_WAIT_S} seconds before skipping no-show passenger.", 400)
                updates.update({
                    "status": "no_show",
                    "cancellation_reason": "no_show",
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                })
            elif action in {"verify_pin", "start"}:
                now_utc = datetime.now(timezone.utc)
                is_night = is_sensitive_time_window(now_utc, KOLKATA_TZ)
                p_gender = ride.get("passenger_gender")
                if not p_gender:
                    try:
                        p_snap = db.collection("users").document(str(ride.get("passenger_id") or "")).get(transaction=tx)
                        if p_snap.exists:
                            p_gender = (p_snap.to_dict() or {}).get("gender")
                    except Exception:
                        p_gender = None
                clean_gender = str(p_gender or "Others").strip().lower()
                is_sensitive_gender = clean_gender != "male"
                is_sensitive = bool(is_sensitive_gender and is_night)

                pin_updates: dict[str, Any] = {
                    "status": next_status,
                    "pinVerifiedAt": fb_firestore.SERVER_TIMESTAMP,
                    "startedAt": fb_firestore.SERVER_TIMESTAMP,
                    "sensitiveRide": is_sensitive,
                    "routePolylineLeg": "destination",
                }
                if ride.get("route_polyline"):
                    pin_updates["routePolyline"] = ride.get("route_polyline")
                else:
                    pin_updates["routePolyline"] = None
                if is_sensitive:
                    pin_updates["sensitiveRideDetectedAt"] = fb_firestore.SERVER_TIMESTAMP
                    pin_updates["sensitiveRideNotificationSent"] = False
                updates.update(pin_updates)
                result["is_sensitive"] = is_sensitive
                result["routePolyline"] = pin_updates["routePolyline"]
                result["routePolylineLeg"] = "destination"
            elif action == "complete":
                fare_adjustment = _driver_fare_adjustment(ride, action)
                final_fare_val = fare_adjustment["final_fare"]
                final_fare_paise = int(round(float(final_fare_val) * 100))
                wallet_paid_paise = int(ride.get("walletPaidAmountPaise") or int(round(float(ride.get("wallet_paid_amount") or 0) * 100)))
                cash_paid_paise = int(ride.get("cashPaidAmountPaise") or 0)
                coupon_applied = ride.get("couponApplied") or {}
                coupon_discount_paise = int(
                    coupon_applied.get("discountPaise")
                    or ride.get("couponDiscountAmountPaise")
                    or int(round(float(coupon_applied.get("discountAmount") or 0) * 100))
                )
                total_settled_paise = wallet_paid_paise + cash_paid_paise + coupon_discount_paise
                rem_fare_paise = max(0, final_fare_paise - total_settled_paise)
                overpaid_paise = max(0, total_settled_paise - final_fare_paise)
                is_fully_paid = rem_fare_paise == 0

                complete_updates = {
                    "status": next_status,
                    "completedAt": fb_firestore.SERVER_TIMESTAMP,
                    "fare": final_fare_val,
                    "farePaise": final_fare_paise,
                    "walletPaidAmountPaise": wallet_paid_paise,
                    "remainingFarePaise": rem_fare_paise,
                    "remaining_fare": round(rem_fare_paise / 100.0, 2),
                    "fare_adjustment": fare_adjustment,
                    "fareFinalizedAt": fb_firestore.SERVER_TIMESTAMP,
                }
                if overpaid_paise > 0:
                    complete_updates["overpaidAmountPaise"] = overpaid_paise
                    complete_updates["overpaymentFlag"] = True
                    try:
                        report_backend_failure(
                            service="rides",
                            operation="complete_ride_overpayment_detected",
                            error_message=f"Prepaid/coupon total ({total_settled_paise}p) exceeded adjusted final fare ({final_fare_paise}p) by {overpaid_paise}p.",
                            severity="MEDIUM",
                            actor_type="driver",
                            actor_id=uid,
                            resource_id=clean_ride_id,
                            context={
                                "finalFarePaise": final_fare_paise,
                                "walletPaidPaise": wallet_paid_paise,
                                "couponDiscountPaise": coupon_discount_paise,
                                "cashPaidPaise": cash_paid_paise,
                                "overpaidAmountPaise": overpaid_paise,
                            },
                            recommended_action="Review ride fare adjustment and refund excess wallet credit to passenger if applicable.",
                        )
                    except Exception:
                        pass
                if is_fully_paid:
                    complete_updates["payment_status"] = "paid"
                    complete_updates["paymentConfirmedAt"] = fb_firestore.SERVER_TIMESTAMP
                updates.update(complete_updates)
            elif action == "cancel":
                is_pre_pickup_requeue = (
                    ride.get("rideType") != "share"
                    and current_status in {"accepted", "arrived"}
                    and not ride.get("pinVerifiedAt")
                    and int(ride.get("driver_cancel_count") or 0) < MAX_DRIVER_CANCEL_REQUEUES
                )
                if is_pre_pickup_requeue:
                    rejected_ids = list(dict.fromkeys([*(ride.get("rejected_driver_ids") or []), uid]))
                    next_eligible = [d for d in pre_requeue_candidates if d not in set(rejected_ids)]
                    next_cancel_count = int(ride.get("driver_cancel_count") or 0) + 1
                    requeue_offer_expires = (datetime.now(timezone.utc) + timedelta(seconds=15)).isoformat() if next_eligible else None
                    requeue_updates = {
                        "status": "pending",
                        "search_status": "matched_offer_sent" if next_eligible else "no_available_drivers",
                        "eligible_driver_ids": next_eligible,
                        "rejected_driver_ids": rejected_ids,
                        "driver_cancel_count": next_cancel_count,
                        "redispatched": True,
                        "lastDriverCancelledAt": fb_firestore.SERVER_TIMESTAMP,
                        "driver_id": None,
                        "driver_name": None,
                        "driver_phone": None,
                        "driver_profile_photo": None,
                        "vehicle_model": None,
                        "vehicle_number": None,
                        "verification_pin": None,
                        "arrivedAt": None,
                        "acceptedAt": None,
                        "routePolyline": None,
                        "routePolylineLeg": None,
                        "driverLocation": None,
                        "driverLocationUpdatedAt": None,
                        "current_offer_driver_id": next_eligible[0] if next_eligible else None,
                        "offer_expires_at": requeue_offer_expires,
                        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                    }
                    tx.update(ride_ref, requeue_updates)
                    tx.update(user_ref, {"activeRideId": None})
                    from ..services.db import update_driver_presence_synchronized
                    update_driver_presence_synchronized(
                        db,
                        uid,
                        availability="searching",
                        desired_availability="online",
                        profile_data={**profile, "uid": uid},
                        batch_or_tx=tx,
                    )
                    result.update(ride)
                    result.update(requeue_updates)
                    result["status"] = "pending"
                    result["requeued"] = True
                    result["driver_cancel_count"] = next_cancel_count
                    return

                fare_adjustment = _driver_fare_adjustment(ride, action)
                updates.update({
                    "status": next_status,
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "fare": fare_adjustment["final_fare"],
                    "fare_adjustment": fare_adjustment,
                    "fareFinalizedAt": fb_firestore.SERVER_TIMESTAMP,
                })
            elif action == "mark_paid":
                updates.update({"payment_status": "paid", "payment_confirmed_by": uid, "paymentConfirmedAt": fb_firestore.SERVER_TIMESTAMP})

            if action in {"complete", "cancel", "skip"}:
                already_counted = bool(ride.get("distance_status") or current_status in {"completed", "cancelled", "cancelled_by_driver", "cancelled_by_passenger", "no_show"})
                if not already_counted:
                    rec = pre_reconciliation
                    if rec is None:
                        rec = ReconciliationResult(
                            status=STATUS_UNDER_REVIEW,
                            final_km=None,
                            provisional_km=max(0.0, float(fare_adjustment.get("charged_distance_km", 0.0))) if 'fare_adjustment' in locals() else 0.0,
                            method="INTERNAL_ERROR",
                            reason_codes=["INTERNAL_ERROR"],
                            evidence={"fallback": True},
                        )

                    day_key = _kolkata_day_str()
                    daily_stat_ref, _ = _daily_stats_ref(db, uid, day=day_key)
                    daily_doc_id = f"{uid}_{day_key}"

                    if rec.status in {STATUS_AUTO_ACCEPTED, STATUS_AUTO_RESOLVED}:
                        final_km_val = float(rec.final_km or 0.0)
                        if final_km_val > 0:
                            dist_status = "counted"
                            counted_km = round(final_km_val, 3)
                            tx.set(daily_stat_ref, {
                                "driver_id": uid,
                                "date": day_key,
                                "distance_km": fb_firestore.Increment(counted_km),
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            }, merge=True)
                            # lifetime_distance_km counts only from deployment onward. Do NOT backfill.
                            tx.update(user_ref, {
                                "lifetime_distance_km": fb_firestore.Increment(counted_km),
                            })
                        else:
                            dist_status = "zero"
                            counted_km = 0.0
                    else:  # STATUS_UNDER_REVIEW
                        dist_status = "under_review"
                        counted_km = 0.0
                        prov_km = round(float(rec.provisional_km), 3)
                        review_ref = db.collection("distanceReviews").document(clean_ride_id)
                        tx.set(review_ref, {
                            "rideId": clean_ride_id,
                            "driverId": uid,
                            "dayKey": day_key,
                            "dailyStatsDocId": daily_doc_id,
                            "status": "PENDING",
                            "provisional_km": prov_km,
                            "planned_km": round(float(ride.get("distance_km") or 0.0), 3),
                            "travelled_km": round(float(fare_adjustment.get("travelled_after_pickup_km", 0.0) if 'fare_adjustment' in locals() else 0.0), 3),
                            "reason_codes": rec.reason_codes,
                            "evidence": rec.evidence,
                            "created_at": fb_firestore.SERVER_TIMESTAMP,
                            "version": 1,
                        })
                        tx.set(daily_stat_ref, {
                            "driver_id": uid,
                            "date": day_key,
                            "under_review_km": fb_firestore.Increment(prov_km),
                            "under_review_count": fb_firestore.Increment(1),
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        }, merge=True)

                    updates["distance_status"] = dist_status
                    updates["counted_distance_km"] = counted_km
                    updates["distance_reconciliation"] = rec.to_dict()
                    result["distance_status"] = dist_status
                    result["counted_distance_km"] = counted_km
                    result["distance_reconciliation"] = rec.to_dict()

            tx.update(ride_ref, updates)

            parent_trip_id = pre_parent_trip_id
            if parent_trip_id:
                parent_ref = pre_parent_ref
                p_snap = pre_parent_snap
                if p_snap is not None and p_snap.exists:
                    p_data = p_snap.to_dict() or {}
                    child_ids = p_data.get("childRideIds") or []
                    stop_order = p_data.get("stopOrder") or []
                    updated_stops = []
                    for st in stop_order:
                        st_copy = dict(st)
                        if action in {"verify_pin", "start"} and st_copy.get("rideId") == clean_ride_id and st_copy.get("kind") == "pickup":
                            st_copy["status"] = "completed"
                        elif action == "complete" and st_copy.get("rideId") == clean_ride_id and st_copy.get("kind") == "drop":
                            st_copy["status"] = "completed"
                        elif action in {"cancel", "skip"} and st_copy.get("rideId") == clean_ride_id:
                            st_copy["status"] = "completed"
                        updated_stops.append(st_copy)

                    remote_onboard = int(p_data.get("remoteOnBoard") or 0)
                    if action in {"verify_pin", "start"}:
                        tx.update(parent_ref, {
                            "status": "active",
                            "stopOrder": updated_stops,
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        })
                    elif action in {"complete", "cancel", "skip"}:
                        active_children = [cid for cid in child_ids if cid != clean_ride_id]
                        new_seats = max(0, len(active_children) + remote_onboard)
                        if not active_children and remote_onboard == 0:
                            tx.update(parent_ref, {
                                "status": "completed",
                                "seatsUsed": 0,
                                "stopOrder": updated_stops,
                                "endedAt": fb_firestore.SERVER_TIMESTAMP,
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                        else:
                            new_anchor = active_children[0] if active_children else p_data.get("anchorRideId")
                            tx.update(parent_ref, {
                                "anchorRideId": new_anchor,
                                "childRideIds": active_children,
                                "seatsUsed": new_seats,
                                "stopOrder": updated_stops,
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })

            result.update(ride)
            if action == "complete":
                result.update(complete_updates)
            result["status"] = next_status
            if action in {"complete", "cancel"}:
                result["fare"] = fare_adjustment["final_fare"]
                result["fare_adjustment"] = fare_adjustment
            if action == "mark_paid":
                result["payment_status"] = "paid"
            if action in {"complete", "cancel", "mark_paid"}:
                tx.set(history_ref, _driver_history_update(clean_ride_id, {**ride, **result}, next_status), merge=True)
            if action == "complete":
                user_updates: dict[str, Any] = {
                    "lifetime_earnings": fb_firestore.Increment(float(final_fare_val)),
                    "total_completed_trips": fb_firestore.Increment(1),
                    "activeRideId": None,
                }
                tx.update(user_ref, user_updates)
            elif action in {"cancel", "skip"}:
                tx.update(user_ref, {"activeRideId": None})
            if ride.get("share_enabled"):
                share_ref = db.collection("tripShareView").document(clean_ride_id)
                if next_status in {"completed", "cancelled_by_driver", "no_show"}:
                    tx.delete(share_ref)
                else:
                    share_tx_updates: dict[str, Any] = {
                        "status": next_status,
                        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                    }
                    if action in {"verify_pin", "start"}:
                        share_tx_updates["routePolyline"] = ride.get("route_polyline") or None
                        share_tx_updates["routePolylineLeg"] = "destination"
                    tx.set(share_ref, share_tx_updates, merge=True)

        transition_transaction(transaction)
        if action in {"complete", "cancel", "skip"} and not result.get("requeued"):
            try:
                from ..core.wallet_service import reconcile_ride_subsidies_on_terminal
                term_fare_val = float(result.get("fare") or 0) if action in {"complete", "cancel"} else 0.0
                term_fare_paise = int(round(term_fare_val * 100)) if action != "skip" else 0
                reconcile_ride_subsidies_on_terminal(
                    db=db,
                    ride_id=clean_ride_id,
                    final_fare_paise=term_fare_paise,
                    terminal_status=str(result.get("status") or action),
                )
            except Exception as rec_err:
                logger.warning("Failed to reconcile ride subsidies on terminal transition %s: %s", clean_ride_id, rec_err)
                report_backend_failure(
                    service="rides",
                    operation="reconcile_ride_subsidies",
                    error=rec_err,
                    severity="HIGH",
                    resource_id=clean_ride_id,
                    recommended_action="Reconcile wallet/coupon subsidy state for this terminal ride.",
                )
        if action == "arrive":
            p_id = str(result.get("passenger_id") or result.get("passengerId") or "")
            d_name = str(profile.get("name") or "Driver")
            if p_id:
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Driver Arrived!",
                        f"Your driver {d_name} has arrived at your pickup location.",
                        {
                            "url": f"{APP_BASE_URL}/services?rideId={clean_ride_id}",
                            "type": "driver_arrived",
                            "rideId": clean_ride_id,
                        }
                    )
                except Exception:
                    pass
        if action == "cancel":
            p_id = str(result.get("passenger_id") or result.get("passengerId") or "")
            d_name = str(profile.get("name") or "Your driver")
            if result.get("requeued"):
                try:
                    if p_id:
                        DispatchPoolManager.sync_passenger_wpp(
                            db=db,
                            passenger_id=p_id,
                            pickup={
                                "lat": result.get("pickup_lat"),
                                "lng": result.get("pickup_lng"),
                                "name": result.get("pickup_name") or "Pickup",
                            },
                            drop={
                                "lat": result.get("drop_lat"),
                                "lng": result.get("drop_lng"),
                                "name": result.get("drop_name") or "Drop",
                            },
                            fare=float(result.get("fare") or 0.0),
                            vehicle_type=str(result.get("vehicle_type") or "auto"),
                            wants_share=(result.get("rideType") == "share"),
                            seats=1,
                            mode="auto",
                            ride_id=clean_ride_id,
                            banned=list(result.get("rejected_driver_ids") or []),
                        )
                    nudge_dispatch(db)
                except Exception:
                    pass
                if p_id:
                    try:
                        _send_passenger_push_and_inapp(
                            db,
                            p_id,
                            "Finding Another Driver",
                            f"{d_name} cancelled before pickup. We're searching for another nearby driver for you!",
                            {
                                "url": f"{APP_BASE_URL}/services?rideId={clean_ride_id}",
                                "type": "driver_cancelled_requeued",
                                "rideId": clean_ride_id,
                            }
                        )
                    except Exception:
                        pass
            elif p_id:
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Ride Cancelled by Driver",
                        f"{d_name} was unable to complete the pickup and cancelled the ride.",
                        {
                            "url": f"{APP_BASE_URL}/services",
                            "type": "driver_cancelled",
                            "rideId": clean_ride_id,
                        }
                    )
                except Exception:
                    pass
        if action in {"verify_pin", "start"}:
            p_id = str(result.get("passenger_id") or result.get("passengerId") or "")
            d_name = str(profile.get("name") or "Your driver")
            if p_id:
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Trip Started!",
                        f"Your trip with {d_name} has started. Have a safe journey!",
                        {
                            "url": f"{APP_BASE_URL}/services?rideId={clean_ride_id}",
                            "type": "trip_started",
                            "rideId": clean_ride_id,
                        },
                    )
                except Exception:
                    pass
        if action == "skip":
            p_id = str(result.get("passenger_id") or result.get("passengerId") or "")
            if p_id:
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Ride Cancelled",
                        "Your ride request was cancelled due to no-show at pickup.",
                        {
                            "url": f"{APP_BASE_URL}/services",
                            "type": "ride_no_show",
                            "rideId": clean_ride_id,
                        },
                    )
                except Exception:
                    pass
        if action == "verify_pin" and result.get("is_sensitive"):
            try:
                claim_and_send_sensitive_ride_alert(db, clean_ride_id)
            except Exception:
                pass
        if action == "complete":
            p_id = str(result.get("passenger_id") or result.get("passengerId") or "")
            final_fare_val = float(result.get("fare") or 0)
            if p_id:
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Trip Completed!",
                        f"You have arrived! Total fare: ₹{final_fare_val:g}. Safe travels!",
                        {
                            "url": f"{APP_BASE_URL}/services?rideId={clean_ride_id}",
                            "type": "trip_completed",
                            "rideId": clean_ride_id,
                            "fare": str(final_fare_val),
                        },
                    )
                except Exception:
                    pass
            daily_increments: dict[str, Any] = {
                "completed_rides": 1,
                "earnings": float(result.get("fare") or 0),
            }
            _bump_daily_stats(db, uid, daily_increments)
            try:
                from ..services.db import record_financial_ledger_entry
                final_fare_val = float(result.get("fare") or 0)
                final_paise = int(round(final_fare_val * 100))
                record_financial_ledger_entry(
                    db,
                    entry_id=f"ride_fare_{clean_ride_id}",
                    amount_paise=final_paise,
                    entry_type="ride_completed_fare",
                    from_user_id=result.get("passenger_id"),
                    to_user_id=uid,
                    ride_id=clean_ride_id,
                    details={"status": "completed", "fare": final_fare_val},
                )
            except Exception:
                pass

        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                clean_ride_id,
                action=f"transition_{action}",
                actor_id=uid,
                actor_role="driver",
                details={"next_status": result.get("status"), "fare": result.get("fare")},
            )
        except Exception:
            pass

        parent_trip_id = result.get("parentTripId") or (result.get("sharedInfo") or {}).get("parentTripId")
        if parent_trip_id and action in {"arrive", "verify_pin", "start", "arrived", "complete", "cancel", "skip"}:
            try:
                from .share import finalize_trip_if_done
                if action in {"complete", "cancel", "skip"}:
                    finalize_trip_if_done(parent_trip_id, db)
                p_doc = db.collection("shareTrips").document(parent_trip_id).get()
                if p_doc.exists:
                    p_info = p_doc.to_dict() or {}
                    c_ids = list(p_info.get("childRideIds") or [])
                    active_child_rides = []
                    for cid in c_ids:
                        cr_doc = db.collection("rides").document(cid).get()
                        if cr_doc.exists:
                            cr_data = cr_doc.to_dict() or {}
                            if cr_data.get("status") in {"accepted", "arrived", "started", "en_route"}:
                                cr_data["ride_id"] = cid
                                active_child_rides.append(cr_data)
                    driver_loc = profile.get("driverLocation") or {}
                    d_pos = (float(driver_loc.get("lat") or 0.0), float(driver_loc.get("lng") or 0.0))
                    full_stops, shared_info_map = recompute_shared_info_and_stops(d_pos, p_info, active_child_rides)
                    db.collection("shareTrips").document(parent_trip_id).update({
                        "stopOrder": full_stops,
                        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                    })
                    for acr in active_child_rides:
                        cid = acr["ride_id"]
                        if cid in shared_info_map:
                            db.collection("rides").document(cid).update({
                                "sharedInfo": shared_info_map[cid],
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                            if cid == clean_ride_id:
                                result["sharedInfo"] = shared_info_map[cid]
            except Exception:
                pass


        if action in {"complete", "cancel", "skip"}:
            open_share_trips = _open_share_trip_driver_ids(db, uid)
            from ..services.db import driver_has_other_active_rides, update_driver_presence_synchronized
            has_other_rides = driver_has_other_active_rides(db, uid, exclude_ride_id=clean_ride_id)
            if not open_share_trips and not has_other_rides:
                try:
                    availability_status = "offline"
                    if str(profile.get("desiredAvailability") or "").strip().lower() != "offline" and str(profile.get("driverAvailability") or "").strip().lower() != "offline":
                        from ..core.fee_engine import get_driver_fee_summary
                        fee_sum = get_driver_fee_summary(db, uid)
                        if (fee_sum.get("restriction") or {}).get("is_restricted"):
                            availability_status = "offline"
                        else:
                            availability_status = "searching"
                    update_driver_presence_synchronized(
                        db,
                        uid,
                        availability=availability_status,
                        desired_availability="offline" if availability_status == "offline" else profile.get("desiredAvailability"),
                        profile_data={**profile, "uid": uid},
                    )
                    if availability_status == "searching":
                        driver_eff_loc = profile.get("driverLocation") or profile.get("location")
                        try:
                            DispatchPoolManager.sync_driver_dap(
                                db=db,
                                driver_id=uid,
                                loc=driver_eff_loc,
                                availability=availability_status,
                                vehicle_type=_driver_type(profile),
                            )
                        except Exception:
                            pass
                        try:
                            check_and_notify_pending_passengers(db, uid, driver_eff_loc, _driver_type(profile))
                        except Exception as notify_err:
                            logger.warning("Error notifying pending passengers on driver trip completion: %s", notify_err)
                        _dispatch_with_fallback(db, uid, profile, driver_eff_loc)
                except Exception:
                    pass
            elif open_share_trips:
                try:
                    for trip_id in open_share_trips:
                        t_snap = db.collection("shareTrips").document(trip_id).get()
                        if t_snap.exists:
                            t_val = t_snap.to_dict() or {}
                            s_used = int(t_val.get("seatsUsed") or 0)
                            m_seats = int(t_val.get("maxSeats") or SHARE_MAX_SEATS)
                            s_free = max(0, m_seats - s_used)
                            DispatchPoolManager.sync_driver_dap(
                                db=db,
                                driver_id=uid,
                                loc=profile.get("driverLocation") or profile.get("location"),
                                availability="searching" if s_free > 0 else "busy",
                                vehicle_type=_driver_type(profile),
                                seats_free=s_free,
                                route=t_val.get("stopOrder") or [],
                            )
                            if s_free > 0:
                                _dispatch_with_fallback(db, uid, profile, profile.get("driverLocation") or profile.get("location"))
                            break
                except Exception:
                    pass
        return {"ok": True, "rideId": clean_ride_id, "status": result.get("status"), "ride": _safe_ride_dict(result)}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        raise ApiError("Could not update this ride.", 503)


@router.post("/{ride_id}/dispatch")
def expand_passenger_dispatch(
    ride_id: str,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Expand a passenger's pending driver search without client Firestore writes."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_role(profile, "passenger", "Only passengers can expand this search.")
        ride_ref = db.collection("rides").document(clean_ride_id)
        snapshot = ride_ref.get()
        if not snapshot.exists:
            raise ApiError("Ride not found.", 404)
        ride = snapshot.to_dict() or {}
        if ride.get("passenger_id") != uid:
            raise ApiError("Only the passenger can expand this search.", 403)
        if ride.get("status") != "pending" or ride.get("driver_id"):
            raise ApiError("Only pending unassigned rides can expand their search.", 409)

        excluded = set(ride.get("notified_driver_ids") or []) | set(ride.get("rejected_driver_ids") or [])
        p_lat = float(ride.get("pickup_lat") or 0.0)
        p_lng = float(ride.get("pickup_lng") or 0.0)
        all_candidates = _available_drivers(
            db,
            p_lat,
            p_lng,
            str(ride.get("vehicle_type") or ""),
        )
        batch_size = int(ride.get("dispatch_batch_size") or DISPATCH_BATCH_SIZE)
        next_batch = [item["uid"] for item in all_candidates if item["uid"] not in excluded][:batch_size]

        # Retry search resilience: If no new unnotified drivers exist, but active drivers are currently online and searching,
        # fallback to re-dispatching active candidates (excluding explicitly rejected drivers first, then all active candidates)
        if not next_batch and all_candidates:
            rejected = set(ride.get("rejected_driver_ids") or [])
            next_batch = [item["uid"] for item in all_candidates if item["uid"] not in rejected][:batch_size]
            if not next_batch:
                next_batch = [item["uid"] for item in all_candidates][:batch_size]

        notified = list(dict.fromkeys([*(ride.get("notified_driver_ids") or []), *next_batch]))
        eligible = list(dict.fromkeys([*(ride.get("eligible_driver_ids") or []), *next_batch]))
        updates = {
            "eligible_driver_ids": eligible,
            "notified_driver_ids": notified,
            "dispatch_round": int(ride.get("dispatch_round") or 0) + (1 if next_batch else 0),
            "last_dispatch_at": fb_firestore.SERVER_TIMESTAMP,
            "search_status": "searching_nearby_drivers" if next_batch else "no_more_available_drivers",
            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
        }
        if ride.get("dispatch_mode") == "priority_share":
            updates["dispatch_mode"] = "auto_share"
            updates["current_offer_driver_id"] = None
        ride_ref.update(updates)

        for d_id in next_batch:
            try:
                _send_driver_push_notification(
                    db,
                    d_id,
                    "New Ride Request",
                    f"Ride: {ride.get('pickup_name')} -> {ride.get('drop_name')} (₹{ride.get('fare')})",
                    {
                        "type": "NEW_PASSENGER_AVAILABLE",
                        "rideId": clean_ride_id,
                        "rideType": str(ride.get("rideType") or "normal"),
                        "fare": str(ride.get("fare") or 0),
                        "url": f"{APP_BASE_URL}/driver-service?rideId={clean_ride_id}&from=push",
                    },
                )
            except Exception:
                pass

        return {"ok": True, "rideId": clean_ride_id, "driverIds": next_batch, "searchStatus": updates["search_status"]}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not expand the driver search.", 503)


@router.post("/driver-availability")
def update_driver_availability(
    body: DriverAvailabilityBody,
    background_tasks: BackgroundTasks = None,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Update driver availability and presence with server-owned identity fields."""
    uid = str(user.get("uid") or "").strip()
    status = body.status.strip().lower()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if status not in {"offline", "searching", "busy"}:
        raise ApiError("Invalid driver availability status.", 400)
    if (body.lat is None) != (body.lng is None):
        raise ApiError("Both driver coordinates are required together.", 400)
    if body.lat is not None:
        lat = _coordinate(body.lat, -90, 90)
        lng = _coordinate(body.lng, -180, 180)
    else:
        lat = lng = None

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can update driver availability.")
        from ..services.db import driver_has_other_active_rides, update_driver_presence_synchronized

        if status == "offline":
            open_share_trips = _open_share_trip_driver_ids(db, uid)
            if open_share_trips:
                raise ApiError("Cannot go offline while a shared trip is active.", 400)
            has_other_rides = driver_has_other_active_rides(db, uid)
            if has_other_rides:
                raise ApiError("Cannot go offline while an active ride is in progress.", 400)
        else:
            try:
                from ..core.fee_engine import check_driver_fee_restriction_fast
                from ..core.service_day import paise_to_rupees_float
                is_restricted, ov_paise, res_reason = check_driver_fee_restriction_fast(db, uid)
            except Exception as fee_err:
                logger.warning("Fee restriction check skipped during availability update: %s", fee_err)
                is_restricted, ov_paise, res_reason = False, 0, ""
            if is_restricted:
                raise ApiError(
                    res_reason or "Your account is restricted due to overdue platform fees. Please pay now to go online.",
                    403,
                    details={
                        "restricted": True,
                        "reason": "fee_restricted",
                        "overdue_paise": ov_paise,
                        "overdue_inr": paise_to_rupees_float(ov_paise),
                        "action": "pay_now",
                    },
                )

        try:
            _accumulate_online_seconds(db, uid, profile.get("lastSeenAt"), status != "offline")
        except Exception:
            pass

        update_driver_presence_synchronized(
            db,
            uid,
            availability=status,
            desired_availability="online" if status != "offline" else "offline",
            profile_data={**profile, "uid": uid},
            location={"lat": lat, "lng": lng} if lat is not None else None,
        )

        raw_eff_loc = {"lat": lat, "lng": lng} if lat is not None else (profile.get("driverLocation") or profile.get("location"))
        eff_lat = _coord_or_none(raw_eff_loc.get("lat")) if isinstance(raw_eff_loc, dict) else None
        eff_lng = _coord_or_none(raw_eff_loc.get("lng")) if isinstance(raw_eff_loc, dict) else None
        eff_loc = {"lat": eff_lat, "lng": eff_lng} if (eff_lat is not None and eff_lng is not None) else None

        try:
            DispatchPoolManager.sync_driver_dap(
                db=db,
                driver_id=uid,
                loc=eff_loc,
                availability=status,
                vehicle_type=_driver_type(profile),
                is_approved=True,
            )
        except Exception:
            pass

        if status == "searching":
            import threading

            def _post_online_dispatch(db_inst, driver_uid, driver_prof, driver_loc):
                try:
                    check_and_notify_pending_passengers(db_inst, driver_uid, driver_loc, _driver_type(driver_prof))
                except Exception as notify_err:
                    logger.warning("Error notifying pending passengers on driver online: %s", notify_err)
                try:
                    nudge_dispatch(db_inst)
                except Exception as disp_err:
                    logger.warning("Error nudging dispatch on driver online: %s", disp_err)

            try:
                threading.Thread(
                    target=_post_online_dispatch,
                    args=(db, uid, profile, eff_loc),
                    daemon=True,
                ).start()
            except Exception:
                pass
        return {"ok": True, "status": status}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        logger.exception("Could not update driver availability: %s", error)
        raise ApiError("Could not update driver availability.", 503)


@router.post("/driver-location")
@router.post("/location-update")
def update_driver_location(
    body: DriverLocationBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Write authenticated driver telemetry and, when assigned, ride location."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    lat = _coordinate(body.lat, -90, 90)
    lng = _coordinate(body.lng, -180, 180)
    if body.driverHeading is None and body.heading is not None:
        body.driverHeading = body.heading
    if body.driverSpeed is None and body.speed is not None:
        body.driverSpeed = body.speed
    if body.driverAccuracy is None and body.accuracy is not None:
        body.driverAccuracy = body.accuracy

    if body.driverAccuracy is not None and (not math.isfinite(body.driverAccuracy) or body.driverAccuracy < 0):
        raise ApiError("Invalid GPS accuracy.", 400)
    if body.driverSpeed is not None and (not math.isfinite(body.driverSpeed) or body.driverSpeed < 0 or body.driverSpeed > 55.0):
        raise ApiError("Invalid GPS speed.", 400)
    if body.driverHeading is not None and not math.isfinite(body.driverHeading):
        raise ApiError("Invalid GPS heading.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile_ref = db.collection("users").document(uid)
        profile = profile_ref.get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can update GPS location.")
        ride_id = str(body.rideId or "").strip()[:160]
        # Derive availability using the driver's persisted desiredAvailability
        # so intentionally-offline drivers remain offline and active rides
        # correctly mark the driver as busy.
        availability, persisted_desired = _availability_for_location_update(profile, ride_id, db=db, uid=uid)
        _accumulate_online_seconds(db, uid, profile.get("lastLocationAt") or profile.get("lastSeenAt"), availability != "offline")
        incoming_client_ts: Optional[int] = None
        if body.clientTimestampMs is not None and body.clientTimestampMs > 0:
            incoming_client_ts = int(body.clientTimestampMs)
        elif body.timestamp is not None and math.isfinite(body.timestamp) and body.timestamp > 0:
            incoming_client_ts = int(body.timestamp * 1000) if body.timestamp < 1e11 else int(body.timestamp)

        if ride_id:
            # Validate ride ownership and status when a ride_id is supplied.
            ride_ref = db.collection("rides").document(ride_id)
            ride = ride_ref.get().to_dict()
            if not ride:
                raise ApiError("Ride not found.", 404)
            if ride.get("driver_id") != uid:
                raise ApiError("Only the assigned driver can update this ride location.", 403)
            if ride.get("status") not in ACTIVE_PASSENGER_STATUSES:
                raise ApiError("This ride is no longer active.", 409)

            # Reject stale / out-of-order updates by client timestamp so older delayed packets
            # never overwrite newer coordinates or cause the passenger marker to jump backward.
            if incoming_client_ts is not None:
                prev_client_ts = ride.get("lastClientTimestampMs")
                if prev_client_ts is not None and incoming_client_ts < int(prev_client_ts):
                    return {
                        "ok": True,
                        "status": availability,
                        "availability": availability,
                        "staleSkipped": True,
                    }

            # Validate physical movement plausibility against previous coordinate timestamp
            prev_loc = ride.get("driverLocation") or profile.get("driverLocation")
            prev_updated = ride.get("driverLocationUpdatedAt") or ride.get("updatedAt") or profile.get("lastLocationAt")
            if prev_loc and isinstance(prev_loc, dict):
                p_lat = _coord_or_none(prev_loc.get("lat"))
                p_lng = _coord_or_none(prev_loc.get("lng"))
                prev_sec = _timestamp_seconds(prev_updated)
                if p_lat is not None and p_lng is not None and prev_sec is not None:
                    delta_sec = datetime.now(timezone.utc).timestamp() - prev_sec
                    if 1.0 <= delta_sec <= 300.0:
                        jump_dist_m = _haversine_km(p_lat, p_lng, lat, lng) * 1000.0
                        if (jump_dist_m / delta_sec) > 55.0:
                            raise ApiError("Invalid GPS speed.", 400)
        elif incoming_client_ts is not None:
            prev_prof_ts = profile.get("lastClientTimestampMs")
            if prev_prof_ts is not None and incoming_client_ts < int(prev_prof_ts):
                return {
                    "ok": True,
                    "status": availability,
                    "availability": availability,
                    "staleSkipped": True,
                }

        location = {"lat": lat, "lng": lng}
        telemetry = {key: value for key, value in {
            "driverHeading": body.driverHeading,
            "driverSpeed": body.driverSpeed,
            "driverAccuracy": body.driverAccuracy,
        }.items() if value is not None}
        if incoming_client_ts is not None:
            telemetry["lastClientTimestampMs"] = incoming_client_ts
        now = datetime.now(timezone.utc)
        is_connected = availability != "offline"

        if availability == "offline" and not ride_id:
            batch = db.batch()
            batch.set(profile_ref, {
                "driverLocation": location,
                **telemetry,
                "driverAvailability": "offline",
                "desiredAvailability": "offline",
                "isConnected": False,
                "lastLocationAt": now,
                "updatedAt": now,
            }, merge=True)
            batch.set(db.collection("driverPresence").document(uid), {
                "driverAvailability": "offline",
                "desiredAvailability": "offline",
                "isConnected": False,
                "updatedAt": now,
            }, merge=True)
            batch.set(db.collection("driverMapPresence").document(uid), {
                "uid": uid,
                "name": str(profile.get("name") or "Driver")[:80],
                "driverAvailability": "offline",
                "desiredAvailability": "offline",
                "verificationStatus": profile.get("verificationStatus"),
                "vehicle_model": profile.get("vehicle_model") or profile.get("vehicleModel") or "",
                "vehicle_type": _driver_type(profile),
                "driverLocation": _coarse_location(location),
                "isConnected": False,
                "lastLocationAt": now,
                "updatedAt": now,
            }, merge=True)
            batch.commit()
            try:
                DispatchPoolManager.remove_driver_dap(db, uid, reason="offline")
            except Exception:
                pass
            return {"ok": True, "status": "offline", "availability": "offline"}

        presence_update = {
            "driverLocation": location,
            **telemetry,
            "driverAvailability": availability,
            "desiredAvailability": persisted_desired,
            "isConnected": is_connected,
            "notificationEligibleUntil": now + timedelta(hours=DRIVER_NOTIFICATION_ELIGIBLE_HOURS),
            "lastSeenAt": now,
            "lastAppSeenAt": now,
            "lastLocationAt": now,
            "updatedAt": now,
        }

        # Atomically batch telemetry writes to minimize network roundtrips and ensure lockstep consistency
        batch = db.batch()
        batch.set(profile_ref, {
            "driverLocation": location,
            **telemetry,
            "notificationEligibleUntil": now + timedelta(hours=DRIVER_NOTIFICATION_ELIGIBLE_HOURS),
            "lastSeenAt": now,
            "lastLocationAt": now,
        }, merge=True)
        batch.set(db.collection("driverPresence").document(uid), presence_update, merge=True)
        batch.set(db.collection("driverMapPresence").document(uid), {
            "uid": uid,
            "name": str(profile.get("name") or "Driver")[:80],
            "driverAvailability": availability,
            "desiredAvailability": persisted_desired,
            "verificationStatus": profile.get("verificationStatus"),
            "vehicle_model": profile.get("vehicle_model") or profile.get("vehicleModel") or "",
            "vehicle_type": _driver_type(profile),
            "driverLocation": _coarse_location(location),
            "isConnected": is_connected,
            "lastSeenAt": now,
            "lastLocationAt": now,
            "updatedAt": now,
        }, merge=True)

        if ride_id:
            is_dest_leg = bool(ride and (ride.get("status") in {"started", "en_route"} or bool(ride.get("pinVerifiedAt"))))
            current_leg = "destination" if is_dest_leg else "pickup"
            ride_updates: dict[str, Any] = {
                "driverLocation": location,
                **telemetry,
                "driverLocationUpdatedAt": now,
                "updatedAt": now,
            }
            if body.routePolyline and str(body.routePolyline).strip():
                poly_clean = str(body.routePolyline).strip()[:25000]
                req_leg = str(body.routePolylineLeg or "").strip().lower()
                if not req_leg or req_leg == current_leg:
                    ride_updates["routePolyline"] = poly_clean
                    ride_updates["routePolylineLeg"] = current_leg
                    # Preserve original pickup->drop `route_polyline` for post-trip fare calculation;
                    # only backfill `route_polyline` if on destination leg and it was missing.
                    if is_dest_leg and not ride.get("route_polyline"):
                        ride_updates["route_polyline"] = poly_clean

            if is_dest_leg:
                planned_km = max(0.0, _finite_float(ride.get("distance_km")))
                accuracy = _finite_float(body.driverAccuracy, 0.0)
                # Track telemetry sample count, max gap, and coverage for distance reconciliation
                prev_samples = int(ride.get("breadcrumb_count") or ride.get("n_samples") or 0)
                new_samples = prev_samples + 1
                ride_updates["breadcrumb_count"] = new_samples
                ride_updates["n_samples"] = new_samples

                prev_dest_ts = _timestamp_seconds(
                    ride.get("driverLocationUpdatedAt") or ride.get("pinVerifiedAt") or ride.get("startedAt")
                )
                now_sec = now.timestamp()
                gap_s = max(0.0, now_sec - prev_dest_ts) if prev_dest_ts is not None else 0.0
                prior_max_gap_s = _finite_float(ride.get("max_gap_s"), 0.0)
                max_gap_s = round(max(prior_max_gap_s, gap_s), 1)
                ride_updates["max_gap_s"] = max_gap_s

                prior_tracked_s = _finite_float(ride.get("tracked_seconds"), 0.0)
                if 0.0 < gap_s <= 90.0:
                    prior_tracked_s += gap_s
                ride_updates["tracked_seconds"] = round(prior_tracked_s, 1)
                start_ts = _timestamp_seconds(ride.get("pinVerifiedAt") or ride.get("startedAt"))
                total_trip_s = max(0.0, now_sec - start_ts) if start_ts is not None else 0.0
                if total_trip_s > 5.0 and max_gap_s > 0.0:
                    cov_val = min(1.0, max(0.0, prior_tracked_s / total_trip_s))
                else:
                    cov_val = 1.0
                ride_updates["coverage"] = round(cov_val, 3)

                # Only accumulate travel if GPS accuracy is reasonable (<= 250m or unspecified)
                if planned_km > 0 and (accuracy <= 250 or body.driverAccuracy is None):
                    # Always prefer the full pickup->drop `route_polyline` (anchored at pickup) for cumulative travel distance
                    poly_candidate = ride.get("route_polyline") or (body.routePolyline and str(body.routePolyline).strip()) or ride.get("routePolyline") or ""
                    route_points = decode_polyline(str(poly_candidate))
                    road_travelled_km = road_distance_along_route_km(route_points, location)
                    pickup_obj = ride.get("pickup") if isinstance(ride.get("pickup"), dict) else {}
                    p_lat_v = _coord_or_none(ride.get("pickup_lat") or ride.get("pickupLat") or pickup_obj.get("lat"))
                    p_lng_v = _coord_or_none(ride.get("pickup_lng") or ride.get("pickupLng") or pickup_obj.get("lng"))
                    drop_obj = ride.get("drop") if isinstance(ride.get("drop"), dict) else {}
                    d_lat_v = _coord_or_none(ride.get("drop_lat") or ride.get("dropLat") or drop_obj.get("lat"))
                    d_lng_v = _coord_or_none(ride.get("drop_lng") or ride.get("dropLng") or drop_obj.get("lng"))

                    if road_travelled_km is not None:
                        pickup_to_curr_km = road_travelled_km
                    elif p_lat_v is not None and p_lng_v is not None:
                        pickup_to_curr_km = _haversine_km(p_lat_v, p_lng_v, location["lat"], location["lng"])
                    else:
                        pickup_to_curr_km = 0.0

                    prior_max_travelled = _finite_float(ride.get("max_travelled_km") or ride.get("travelled_after_pickup_km") or 0.0)
                    prior_max_ratio = _finite_float(ride.get("max_progress_ratio") or ride.get("progress_ratio") or 0.0)
                    prior_max_extra = _finite_float(ride.get("max_extra_dropoff_km") or ride.get("extra_dropoff_distance_km") or 0.0)

                    # Check if vehicle has passed the destination point (with accuracy & step-jump guard)
                    is_past_drop = False
                    distance_to_drop_km = 0.0
                    if d_lat_v is not None and d_lng_v is not None:
                        distance_to_drop_km = _haversine_km(location["lat"], location["lng"], d_lat_v, d_lng_v)
                        ride_updates["distance_to_drop_km"] = round(distance_to_drop_km, 3)

                        # Guard against single noisy GPS spike falsely latching post-destination travel
                        prev_ride_loc = ride.get("driverLocation") if isinstance(ride.get("driverLocation"), dict) else None
                        prev_r_lat = _coord_or_none(prev_ride_loc.get("lat")) if prev_ride_loc else None
                        prev_r_lng = _coord_or_none(prev_ride_loc.get("lng")) if prev_ride_loc else None
                        step_from_prev_km = (
                            _haversine_km(prev_r_lat, prev_r_lng, location["lat"], location["lng"])
                            if prev_r_lat is not None and prev_r_lng is not None
                            else 0.0
                        )
                        is_high_accuracy = (body.driverAccuracy is None or accuracy <= 100.0)
                        is_plausible_step = (prev_r_lat is None or step_from_prev_km <= 0.35)

                        if is_high_accuracy and is_plausible_step and distance_to_drop_km > FREE_DROPOFF_EXTRA_KM:
                            has_reached_end_zone = (
                                (road_travelled_km is not None and road_travelled_km >= planned_km * FULL_FARE_PROGRESS_RATIO)
                                or prior_max_ratio >= FULL_FARE_PROGRESS_RATIO
                                or bool(ride.get("destinationPassed"))
                            )
                            if route_points and len(route_points) >= 2:
                                if has_reached_end_zone:
                                    p_last = route_points[-1]
                                    p_prev = route_points[-2]
                                    for pt in reversed(route_points[:-1]):
                                        if pt[0] != p_last[0] or pt[1] != p_last[1]:
                                            p_prev = pt
                                            break
                                    d_lat = p_last[0] - p_prev[0]
                                    d_lng = (p_last[1] - p_prev[1]) * (math.cos(math.radians(p_last[0])) or 1.0)
                                    pt_lat = location["lat"] - p_last[0]
                                    pt_lng = (location["lng"] - p_last[1]) * (math.cos(math.radians(p_last[0])) or 1.0)
                                    forward_dot = (pt_lat * d_lat) + (pt_lng * d_lng)
                                    if forward_dot >= 0:
                                        is_past_drop = True
                            elif p_lat_v is not None and p_lng_v is not None and has_reached_end_zone:
                                dist_pickup_curr = _haversine_km(p_lat_v, p_lng_v, location["lat"], location["lng"])
                                dist_pickup_drop = _haversine_km(p_lat_v, p_lng_v, d_lat_v, d_lng_v)
                                d_lat = d_lat_v - p_lat_v
                                d_lng = (d_lng_v - p_lng_v) * (math.cos(math.radians(p_lat_v)) or 1.0)
                                pt_lat = location["lat"] - d_lat_v
                                pt_lng = (location["lng"] - d_lng_v) * (math.cos(math.radians(d_lat_v)) or 1.0)
                                forward_dot = (pt_lat * d_lat) + (pt_lng * d_lng)
                                if forward_dot >= 0 or dist_pickup_curr > dist_pickup_drop:
                                    is_past_drop = True

                    if is_past_drop:
                        extra_dropoff_km = max(prior_max_extra, distance_to_drop_km)
                        curr_travelled_km = planned_km + extra_dropoff_km
                        curr_ratio = 1.0
                        ride_updates["destinationPassed"] = True
                        ride_updates["extra_dropoff_distance_km"] = round(distance_to_drop_km, 3)
                        ride_updates["max_extra_dropoff_km"] = round(extra_dropoff_km, 3)
                    else:
                        curr_travelled_km = max(0.0, min(pickup_to_curr_km, planned_km))
                        curr_ratio = max(0.0, min(1.0, pickup_to_curr_km / planned_km))

                    max_travelled_km = max(prior_max_travelled, curr_travelled_km)
                    max_progress_ratio = max(prior_max_ratio, curr_ratio)

                    ride_updates["max_travelled_km"] = round(max_travelled_km, 3)
                    ride_updates["travelled_after_pickup_km"] = round(max_travelled_km, 3)
                    ride_updates["max_progress_ratio"] = round(max_progress_ratio, 4)
                    ride_updates["progress_ratio"] = round(max_progress_ratio, 4)

            batch.set(db.collection("rides").document(ride_id), ride_updates, merge=True)
            if ride and ride.get("share_enabled"):
                share_view_payload: dict[str, Any] = {
                    "driverLocation": location,
                    "driverLocationUpdatedAt": now,
                    "status": ride.get("status"),
                    "updatedAt": now,
                    **telemetry,
                }
                if "routePolyline" in ride_updates:
                    share_view_payload["routePolyline"] = ride_updates["routePolyline"]
                    share_view_payload["routePolylineLeg"] = current_leg
                elif ride.get("routePolyline") and (not ride.get("routePolylineLeg") or ride.get("routePolylineLeg") == current_leg):
                    share_view_payload["routePolyline"] = ride.get("routePolyline")
                    share_view_payload["routePolylineLeg"] = current_leg
                elif is_dest_leg and ride.get("route_polyline"):
                    share_view_payload["routePolyline"] = ride.get("route_polyline")
                    share_view_payload["routePolylineLeg"] = "destination"
                if is_dest_leg and (ride.get("route_polyline") or ride_updates.get("route_polyline")):
                    share_view_payload["route_polyline"] = ride.get("route_polyline") or ride_updates.get("route_polyline")
                if ride.get("sharedInfo"):
                    share_view_payload["sharedInfo"] = ride.get("sharedInfo")
                batch.set(db.collection("tripShareView").document(ride_id), share_view_payload, merge=True)

        try:
            batch.commit()
        except Exception:
            # Fallback to individual sets if batch write encounters non-transient error
            profile_ref.set({"driverLocation": location, **telemetry, "lastSeenAt": now, "lastLocationAt": now}, merge=True)
            db.collection("driverPresence").document(uid).set(presence_update, merge=True)

        if availability == "searching" and not ride_id:
            try:
                DispatchPoolManager.sync_driver_dap(
                    db=db,
                    driver_id=uid,
                    loc=location,
                    availability=availability,
                    vehicle_type=_driver_type(profile),
                    is_approved=True,
                )
            except Exception:
                pass
            try:
                check_and_notify_pending_passengers(db, uid, location, _driver_type(profile))
            except Exception as notify_err:
                logger.warning("Error notifying pending passengers on driver location: %s", notify_err)
            _dispatch_with_fallback(db, uid, profile, location)
        elif ride_id:
            try:
                open_share_trips = _open_share_trip_driver_ids(db, uid)
                if open_share_trips:
                    for trip_id in open_share_trips:
                        t_snap = db.collection("shareTrips").document(trip_id).get()
                        if t_snap.exists:
                            t_val = t_snap.to_dict() or {}
                            s_used = int(t_val.get("seatsUsed") or 0)
                            m_seats = int(t_val.get("maxSeats") or SHARE_MAX_SEATS)
                            s_free = max(0, m_seats - s_used)
                            if s_free > 0:
                                DispatchPoolManager.sync_driver_dap(
                                    db=db,
                                    driver_id=uid,
                                    loc=location,
                                    availability="searching",
                                    vehicle_type=_driver_type(profile),
                                    seats_free=s_free,
                                    route=t_val.get("stopOrder") or [],
                                )
                                _dispatch_with_fallback(db, uid, profile, location)
                            break
            except Exception:
                pass
        elif availability == "offline":
            try:
                DispatchPoolManager.remove_driver_dap(db, uid, reason="offline")
            except Exception:
                pass
        remaining_km: Optional[float] = None
        eta_mins: Optional[int] = None

        if ride_id and ride:
            ride_status = str(ride.get("status") or "")
            pickup_obj = ride.get("pickup") if isinstance(ride.get("pickup"), dict) else {}
            drop_obj = ride.get("drop") if isinstance(ride.get("drop"), dict) else {}
            drop_lat = _coord_or_none(ride.get("drop_lat") or ride.get("dropLat") or ride.get("destination_lat") or ride.get("destinationLat") or drop_obj.get("lat"))
            drop_lng = _coord_or_none(ride.get("drop_lng") or ride.get("dropLng") or ride.get("destination_lng") or drop_obj.get("destinationLng") or drop_obj.get("lng"))
            pickup_lat = _coord_or_none(ride.get("pickup_lat") or ride.get("pickupLat") or pickup_obj.get("lat"))
            pickup_lng = _coord_or_none(ride.get("pickup_lng") or ride.get("pickupLng") or pickup_obj.get("lng"))

            if ride_status in {"started", "en_route"} or bool(ride.get("pinVerifiedAt")):
                planned_km = max(0.0, _finite_float(ride.get("distance_km") or ride.get("distanceKm")))
                traveled = ride_updates.get("max_travelled_km") if "ride_updates" in locals() else None
                if traveled is not None and planned_km > 0:
                    remaining_km = max(0.0, planned_km - float(traveled))
                elif drop_lat is not None and drop_lng is not None:
                    remaining_km = _haversine_km(lat, lng, drop_lat, drop_lng)
                elif planned_km > 0:
                    remaining_km = planned_km
            elif ride_status in {"accepted", "arrived"}:
                if ride_status == "arrived":
                    remaining_km = 0.0
                elif pickup_lat is not None and pickup_lng is not None:
                    remaining_km = _haversine_km(lat, lng, pickup_lat, pickup_lng)
                elif (ride.get("distance_km") or ride.get("distanceKm")) is not None:
                    remaining_km = max(0.0, _finite_float(ride.get("distance_km") or ride.get("distanceKm")))
            else:
                if drop_lat is not None and drop_lng is not None:
                    remaining_km = _haversine_km(lat, lng, drop_lat, drop_lng)
                elif (ride.get("distance_km") or ride.get("distanceKm")) is not None:
                    remaining_km = max(0.0, _finite_float(ride.get("distance_km") or ride.get("distanceKm")))

            if remaining_km is not None:
                remaining_km = round(float(remaining_km), 1)
                if remaining_km <= 0.05:
                    eta_mins = 0
                else:
                    speed_mps = body.driverSpeed
                    if speed_mps is not None and speed_mps > 2.0:
                        speed_kmh = speed_mps * 3.6
                        eta_mins = min(1440, max(1, round((remaining_km / speed_kmh) * 60)))
                    else:
                        planned_dist = _finite_float(ride.get("distance_km") or ride.get("distanceKm"))
                        planned_dur = _finite_float(ride.get("duration_minutes") or ride.get("durationMinutes"))
                        if planned_dist > 0.5 and planned_dur > 0:
                            eta_mins = min(1440, max(1, round(planned_dur * (remaining_km / planned_dist))))
                        else:
                            eta_mins = min(1440, max(1, round((remaining_km / 25.0) * 60)))

        return {
            "ok": True,
            "rideId": ride_id or None,
            "status": availability,
            "remaining_km": remaining_km,
            "eta_mins": eta_mins,
        }
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not update driver GPS location.", 503)


def _merge_token_details(existing_details: Any, new_token: str, user_agent: Optional[str]) -> list[dict[str, Any]]:
    clean_tok = str(new_token or "").strip()
    filtered = [
        d for d in (existing_details or [])
        if isinstance(d, dict) and str(d.get("token") or "").strip() and str(d.get("token") or "").strip() != clean_tok
    ]
    if clean_tok:
        filtered.append({
            "token": clean_tok,
            "userAgent": user_agent or "",
            "updatedAt": datetime.now(timezone.utc),
        })
    return filtered[-5:]


def _merge_push_tokens(existing_tokens: Any, new_token: str) -> list[str]:
    clean_tok = str(new_token or "").strip()
    filtered = [
        t.strip() for t in (existing_tokens or [])
        if isinstance(t, str) and t.strip() and t.strip() != clean_tok
    ]
    if clean_tok:
        filtered.append(clean_tok)
    return filtered[-5:]


@router.post("/driver-push-token")
def save_driver_push_token(
    body: DriverPushTokenBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Store a push token only for the authenticated driver's own account."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if body.permission != "granted":
        raise ApiError("Push permission is not granted.", 400)
    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can register driver push tokens.")
        notification_eligible_until = (
            datetime.now(timezone.utc) + timedelta(hours=DRIVER_NOTIFICATION_ELIGIBLE_HOURS)
            if str(profile.get("desiredAvailability") or profile.get("driverAvailability") or "").strip().lower() != "offline"
            else datetime.fromtimestamp(0, timezone.utc)
        )
        merged_tokens = _merge_push_tokens(profile.get("pushTokens"), body.token)
        merged_details = _merge_token_details(profile.get("pushTokenDetails"), body.token, body.userAgent)
        update = {
            "fcmToken": body.token,
            "pushTokens": merged_tokens if isinstance(profile.get("pushTokens"), list) else fb_firestore.ArrayUnion([body.token]),
            "pushTokenDetails": merged_details,
            "notificationPermission": "granted",
            "notificationEligibleUntil": notification_eligible_until,
            "lastAppSeenAt": fb_firestore.SERVER_TIMESTAMP,
            "pushUpdatedAt": fb_firestore.SERVER_TIMESTAMP,
        }
        db.collection("users").document(uid).set(update, merge=True)
        db.collection("driverPresence").document(uid).set(update, merge=True)
        return {"ok": True}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not register driver push token.", 503)


@router.post("/passenger-push-token")
@router.post("/push-token")
def save_passenger_push_token(
    body: DriverPushTokenBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Store a push token for the authenticated user's account (passenger or driver)."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if body.permission != "granted":
        raise ApiError("Push permission is not granted.", 400)
    try:
        db = fb_firestore.client(get_admin_app())
        u_snap = db.collection("users").document(uid).get()
        profile = (u_snap.to_dict() or {}) if getattr(u_snap, "exists", False) else {}
        is_driver_account = str(profile.get("role") or "").strip().lower() == "driver"
        is_approved_driver = is_driver_account and str(profile.get("verificationStatus") or "").strip().lower() == "approved"

        merged_tokens = _merge_push_tokens(profile.get("pushTokens"), body.token)
        merged_details = _merge_token_details(profile.get("pushTokenDetails"), body.token, body.userAgent)
        update: dict[str, Any] = {
            "fcmToken": body.token,
            "pushTokens": merged_tokens if isinstance(profile.get("pushTokens"), list) else fb_firestore.ArrayUnion([body.token]),
            "pushTokenDetails": merged_details,
            "notificationPermission": "granted",
            "lastAppSeenAt": fb_firestore.SERVER_TIMESTAMP,
            "pushUpdatedAt": fb_firestore.SERVER_TIMESTAMP,
        }
        db.collection("users").document(uid).set(update, merge=True)

        driver_presence_ref = db.collection("driverPresence").document(uid)
        if is_approved_driver:
            driver_presence_ref.set({
                "fcmToken": body.token,
                "pushTokens": merged_tokens if isinstance(profile.get("pushTokens"), list) else fb_firestore.ArrayUnion([body.token]),
                "pushTokenDetails": merged_details,
                "notificationPermission": "granted",
                "lastAppSeenAt": fb_firestore.SERVER_TIMESTAMP,
                "pushUpdatedAt": fb_firestore.SERVER_TIMESTAMP,
            }, merge=True)
        elif not is_driver_account and driver_presence_ref.get().exists:
            # Ensure driver presence does NOT dispatch ride requests to this token when active user is a passenger
            driver_presence_ref.set({
                "driverAvailability": "offline",
                "desiredAvailability": "offline",
                "notificationEligibleUntil": datetime.fromtimestamp(0, timezone.utc),
                "pushTokens": fb_firestore.ArrayRemove([body.token]),
                "fcmToken": None,
                "updatedAt": datetime.now(timezone.utc),
            }, merge=True)
        return {"ok": True}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not register passenger push token.", 503)


@router.post("/device/unregister")
def unregister_device_token(
    body: UnregisterPushTokenBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Unlink this specific device's push token upon logout without clearing other devices."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    clean_token = body.token.strip()
    if not clean_token:
        return {"ok": True}
    try:
        db = fb_firestore.client(get_admin_app())
        u_ref = db.collection("users").document(uid)
        u_snap = u_ref.get()
        if u_snap.exists:
            u_data = u_snap.to_dict() or {}
            update_data: dict[str, Any] = {
                "pushTokens": fb_firestore.ArrayRemove([clean_token]),
            }
            if isinstance(u_data.get("pushTokenDetails"), list):
                update_data["pushTokenDetails"] = [
                    d for d in u_data["pushTokenDetails"]
                    if isinstance(d, dict) and str(d.get("token") or "").strip() != clean_token
                ]
            if u_data.get("fcmToken") == clean_token:
                remaining = [t for t in (u_data.get("pushTokens") or []) if t != clean_token]
                update_data["fcmToken"] = remaining[-1] if remaining else None
            u_ref.set(update_data, merge=True)

        dp_ref = db.collection("driverPresence").document(uid)
        dp_snap = dp_ref.get()
        if dp_snap.exists:
            dp_data = dp_snap.to_dict() or {}
            dp_update: dict[str, Any] = {
                "pushTokens": fb_firestore.ArrayRemove([clean_token]),
            }
            if isinstance(dp_data.get("pushTokenDetails"), list):
                dp_update["pushTokenDetails"] = [
                    d for d in dp_data["pushTokenDetails"]
                    if isinstance(d, dict) and str(d.get("token") or "").strip() != clean_token
                ]
            if dp_data.get("fcmToken") == clean_token:
                remaining = [t for t in (dp_data.get("pushTokens") or []) if t != clean_token]
                dp_update["fcmToken"] = remaining[-1] if remaining else None
            dp_ref.set(dp_update, merge=True)

        return {"ok": True}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)}


class AckNotificationsBody(BaseModel):
    notificationIds: Optional[list[str]] = None
    broadcastIds: Optional[list[str]] = None
    markRead: bool = True


@router.get("/notifications/pending")
def get_pending_user_notifications(
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Fetch undelivered/unread notifications for the authenticated user (supports online & offline-to-online scheduled delivery)."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is required.", 401)
    try:
        db = fb_firestore.client(get_admin_app())
        items: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        try:
            snaps = db.collection("userNotifications").where("userId", "==", uid).limit(40).get()
            for snap in snaps:
                data = snap.to_dict() or {}
                if data.get("delivered") is True or data.get("read") is True:
                    continue
                created_raw = data.get("createdAt")
                if hasattr(created_raw, "isoformat"):
                    created_str = created_raw.isoformat()
                else:
                    created_str = str(created_raw or "")
                nid = snap.id
                seen_ids.add(nid)
                items.append({
                    "id": nid,
                    "broadcastId": data.get("broadcastId") or "",
                    "title": data.get("title") or "LiphtUp Notification",
                    "body": data.get("body") or "",
                    "category": data.get("category") or "announcement",
                    "deepLink": data.get("deepLink") or "/",
                    "channelId": data.get("channelId") or "general",
                    "createdAt": created_str,
                })
        except Exception:
            pass

        # Also surface unread fallback notifications stored in users/{uid}/inAppNotifications
        try:
            inapp_snaps = (
                db.collection("users")
                .document(uid)
                .collection("inAppNotifications")
                .where("read", "==", False)
                .limit(25)
                .get()
            )
            for snap in inapp_snaps:
                data = snap.to_dict() or {}
                if data.get("delivered") is True or data.get("read") is True:
                    continue
                nid = snap.id
                if nid in seen_ids:
                    continue
                seen_ids.add(nid)
                created_raw = data.get("createdAt")
                created_str = created_raw.isoformat() if hasattr(created_raw, "isoformat") else str(created_raw or "")
                items.append({
                    "id": nid,
                    "source": "in_app",
                    "broadcastId": data.get("broadcastId") or "",
                    "title": data.get("title") or "LiphtUp Notification",
                    "body": data.get("body") or "",
                    "category": data.get("type") or "general",
                    "deepLink": data.get("url") or "/",
                    "channelId": data.get("channelId") or "default",
                    "createdAt": created_str,
                })
        except Exception:
            pass

        items.sort(key=lambda x: str(x.get("createdAt") or ""))
        return {"ok": True, "notifications": items[:15]}
    except Exception as exc:  # noqa: BLE001
        return {"ok": True, "notifications": [], "warning": str(exc)}


@router.post("/notifications/ack")
def acknowledge_user_notifications(
    body: AckNotificationsBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Acknowledge receipt/display of notifications on Web or App and update broadcast delivery counters."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is required.", 401)

    notif_ids = [str(x).strip() for x in (body.notificationIds or []) if str(x).strip()][:30]
    bcast_ids = [str(x).strip() for x in (body.broadcastIds or []) if str(x).strip()][:30]
    for b_id in bcast_ids:
        composite = f"{b_id}_{uid}"
        if composite not in notif_ids:
            notif_ids.append(composite)

    if not notif_ids and not bcast_ids:
        return {"ok": True, "acknowledged": 0}

    try:
        db = fb_firestore.client(get_admin_app())
        now_iso = datetime.now(timezone.utc).isoformat()
        acked_count = 0
        newly_delivered_broadcasts: set[str] = set()

        for nid in notif_ids:
            try:
                n_ref = db.collection("userNotifications").document(nid)
                n_snap = n_ref.get()
                if not n_snap.exists:
                    # Also check per-user fallback subcollection users/{uid}/inAppNotifications
                    inapp_ref = db.collection("users").document(uid).collection("inAppNotifications").document(nid)
                    inapp_snap = inapp_ref.get()
                    if inapp_snap.exists:
                        inapp_update: dict[str, Any] = {
                            "delivered": True,
                            "deliveredAt": now_iso,
                        }
                        if body.markRead:
                            inapp_update["read"] = True
                            inapp_update["readAt"] = now_iso
                        inapp_ref.set(inapp_update, merge=True)
                        acked_count += 1
                    continue
                n_data = n_snap.to_dict() or {}
                if str(n_data.get("userId") or "").strip() != uid:
                    continue
                was_delivered = bool(n_data.get("delivered"))
                was_push_sent = bool(n_data.get("pushSent"))
                b_id = str(n_data.get("broadcastId") or "").strip()

                update_fields: dict[str, Any] = {
                    "delivered": True,
                    "deliveredAt": now_iso,
                    "status": "delivered",
                }
                if body.markRead:
                    update_fields["read"] = True
                    update_fields["readAt"] = now_iso
                n_ref.set(update_fields, merge=True)
                acked_count += 1
                if b_id and (not was_delivered) and (not was_push_sent):
                    newly_delivered_broadcasts.add(b_id)
                elif b_id:
                    newly_delivered_broadcasts.add(b_id)
            except Exception:
                pass

        for b_id in newly_delivered_broadcasts:
            try:
                b_ref = db.collection("adminBroadcasts").document(b_id)
                b_snap = b_ref.get()
                if not b_snap.exists:
                    continue
                b_data = b_snap.to_dict() or {}
                recip_total = max(1, int(b_data.get("recipientCount") or 1))
                # Count how many userNotifications for this broadcast are now delivered or pushSent
                delivered_snaps = db.collection("userNotifications").where("broadcastId", "==", b_id).limit(500).get()
                delivered_users = sum(
                    1 for s in delivered_snaps
                    if bool((s.to_dict() or {}).get("delivered")) or bool((s.to_dict() or {}).get("pushSent"))
                )
                if delivered_users == 0:
                    delivered_users = min(recip_total, int(b_data.get("deliveredCount") or 0) + 1)
                new_sent = max(int(b_data.get("sentCount") or 0), delivered_users)
                new_queued = max(0, recip_total - delivered_users)
                b_ref.set({
                    "deliveredCount": delivered_users,
                    "sentCount": new_sent,
                    "queuedCount": new_queued,
                    "deliveryStatus": "delivered" if delivered_users >= recip_total else "partial_queued",
                    "lastDeliveredAt": now_iso,
                }, merge=True)
            except Exception:
                pass

        return {"ok": True, "acknowledged": acked_count}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)}




@router.post("/{ride_id}/cancel")
def cancel_passenger_ride(
    ride_id: str,
    body: Optional[PassengerRideCancelBody] = None,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Cancel an active passenger ride cleanly without blocking the user under any scenario."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    cancel_reason = str((body.reason if body else None) or "cancelled_by_passenger").strip()[:100]
    keep_pending = bool(
        (body and body.keepPendingRequest)
        or cancel_reason == "switched_to_pending_request"
    )

    try:
        db = fb_firestore.client(get_admin_app())
        ride_ref = db.collection("rides").document(clean_ride_id)
        ride_snap = ride_ref.get()

        if ride_snap.exists:
            ride = ride_snap.to_dict() or {}
            passenger_id = str(ride.get("passenger_id") or ride.get("passengerId") or "").strip()
            is_admin = bool(user.get("admin") or user.get("role") == "admin")
            if passenger_id and uid != passenger_id and not is_admin:
                raise ApiError("You can only cancel your own ride request.", 403)

            if ride.get("status") in {"completed", "cancelled", "cancelled_by_passenger", "cancelled_by_driver", "no_show"}:
                if not keep_pending:
                    _cancel_all_passenger_pending_requests(db, passenger_id or uid, reason=cancel_reason)
                return {"ok": True, "rideId": clean_ride_id, "status": ride.get("status")}

            driver_id = str(ride.get("driver_id") or ride.get("driverId") or "").strip()

            # Pre-compute distance reconciliation before transaction defensively
            onboard = bool(ride.get("pinVerifiedAt") or ride.get("status") in {"started", "en_route"})
            fare_adj = None
            if onboard:
                try:
                    fare_adj = _driver_fare_adjustment(ride, "cancel")
                    p_km = max(0.0, _finite_float(ride.get("distance_km")))
                    t_km = max(0.0, _finite_float(fare_adj.get("travelled_after_pickup_km")))
                    c0_km = max(0.0, _finite_float(fare_adj.get("charged_distance_km")))
                    extra_km = _finite_float(fare_adj.get("extra_dropoff_distance_km"))

                    pickup_time = ride.get("pinVerifiedAt") or ride.get("startedAt")
                    trip_d = None
                    if pickup_time:
                        p_sec = _timestamp_seconds(pickup_time)
                        if p_sec is not None:
                            trip_d = max(0.0, (datetime.now(timezone.utc).timestamp() - p_sec) / 60.0)

                    p_dur = _finite_float(ride.get("duration_minutes") or ride.get("durationMinutes"))
                    if p_dur <= 0:
                        p_dur = None

                    drop_dist_m = None
                    if fare_adj.get("distance_to_drop_km") is not None and (ride.get("drop_lat") or ride.get("dropLat")):
                        drop_dist_m = round(_finite_float(fare_adj.get("distance_to_drop_km")) * 1000.0, 1)

                    last_loc = ride.get("driverLocationUpdatedAt") or ride.get("lastLocationAt")
                    last_age = None
                    if last_loc:
                        l_sec = _timestamp_seconds(last_loc)
                        if l_sec is not None:
                            last_age = max(0.0, datetime.now(timezone.utc).timestamp() - l_sec)

                    rec_inputs = {
                        "P": p_km,
                        "T": t_km,
                        "C0": c0_km,
                        "extra_past_drop_km": extra_km,
                        "D": trip_d,
                        "PD": p_dur,
                        "n_samples": ride.get("breadcrumb_count") or ride.get("n_samples"),
                        "coverage": ride.get("coverage"),
                        "max_gap_s": ride.get("max_gap_s"),
                        "last_sample_age_s": last_age,
                        "final_dist_to_drop_m": drop_dist_m,
                        "terminated_by": "passenger_cancel",
                        "passenger_confirmed": ride.get("passenger_confirmed"),
                        "mock_location": ride.get("mock_location") or ride.get("is_mock"),
                    }
                    reconciliation = reconcile_ride_distance(rec_inputs)
                except Exception as exc:
                    reconciliation = ReconciliationResult(
                        status=STATUS_UNDER_REVIEW,
                        final_km=None,
                        provisional_km=c0_km if 'c0_km' in locals() else 0.0,
                        method="INTERNAL_ERROR",
                        reason_codes=["INTERNAL_ERROR"],
                        evidence={"error": str(exc)},
                    )
            else:
                reconciliation = ReconciliationResult(
                    status=STATUS_AUTO_RESOLVED,
                    final_km=0.0,
                    provisional_km=0.0,
                    method="CANCELLED_BEFORE_PICKUP",
                    reason_codes=["BEFORE_PICKUP"],
                    evidence={"onboard": False, "action": "passenger_cancel"},
                )

            transaction = db.transaction()
            tx_updates: dict[str, Any] = {}

            def cancel_transaction(tx):
                snap = ride_ref.get(transaction=tx)
                if not snap.exists:
                    return
                tx_ride = snap.to_dict() or {}
                if tx_ride.get("status") in {"completed", "cancelled", "cancelled_by_passenger", "cancelled_by_driver", "no_show"} or tx_ride.get("distance_status"):
                    tx_updates["status"] = tx_ride.get("status")
                    return

                updates: dict[str, Any] = {
                    "status": "cancelled_by_passenger",
                    "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                }
                if onboard and fare_adj:
                    updates["fare"] = fare_adj["final_fare"]
                    updates["fare_adjustment"] = fare_adj
                    updates["fareFinalizedAt"] = fb_firestore.SERVER_TIMESTAMP

                day_key = _kolkata_day_str()
                if driver_id and onboard:
                    daily_stat_ref, _ = _daily_stats_ref(db, driver_id, day=day_key)
                    daily_doc_id = f"{driver_id}_{day_key}"

                    if reconciliation.status in {STATUS_AUTO_ACCEPTED, STATUS_AUTO_RESOLVED}:
                        final_km_val = float(reconciliation.final_km or 0.0)
                        if final_km_val > 0:
                            dist_status = "counted"
                            counted_km = round(final_km_val, 3)
                            tx.set(daily_stat_ref, {
                                "driver_id": driver_id,
                                "date": day_key,
                                "distance_km": fb_firestore.Increment(counted_km),
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            }, merge=True)
                            # lifetime_distance_km counts only from deployment onward. Do NOT backfill.
                            user_drv_ref = db.collection("users").document(driver_id)
                            tx.set(user_drv_ref, {
                                "lifetime_distance_km": fb_firestore.Increment(counted_km),
                            }, merge=True)
                        else:
                            dist_status = "zero"
                            counted_km = 0.0
                    else:  # STATUS_UNDER_REVIEW
                        dist_status = "under_review"
                        counted_km = 0.0
                        prov_km = round(float(reconciliation.provisional_km), 3)
                        review_ref = db.collection("distanceReviews").document(clean_ride_id)
                        tx.set(review_ref, {
                            "rideId": clean_ride_id,
                            "driverId": driver_id,
                            "dayKey": day_key,
                            "dailyStatsDocId": daily_doc_id,
                            "status": "PENDING",
                            "provisional_km": prov_km,
                            "planned_km": round(float(tx_ride.get("distance_km") or 0.0), 3),
                            "travelled_km": round(float(fare_adj.get("travelled_after_pickup_km", 0.0) if fare_adj else 0.0), 3),
                            "reason_codes": reconciliation.reason_codes,
                            "evidence": reconciliation.evidence,
                            "created_at": fb_firestore.SERVER_TIMESTAMP,
                            "version": 1,
                        })
                        tx.set(daily_stat_ref, {
                            "driver_id": driver_id,
                            "date": day_key,
                            "under_review_km": fb_firestore.Increment(prov_km),
                            "under_review_count": fb_firestore.Increment(1),
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        }, merge=True)

                    updates["distance_status"] = dist_status
                    updates["counted_distance_km"] = counted_km
                    updates["distance_reconciliation"] = reconciliation.to_dict()
                else:
                    updates["distance_status"] = "zero"
                    updates["counted_distance_km"] = 0.0
                    updates["distance_reconciliation"] = reconciliation.to_dict()

                tx.update(ride_ref, updates)

                if onboard or tx_ride.get("pinVerifiedAt"):
                    history_ref = db.collection("tripHistory").document(clean_ride_id)
                    tx.set(history_ref, _history_update(clean_ride_id, {**tx_ride, **updates}), merge=True)

                tx_updates.update(updates)

            try:
                fb_firestore.transactional(cancel_transaction)(transaction)
            except AttributeError as ae:
                if "_rollback" in str(ae) or "commit" in str(ae):
                    cancel_transaction(transaction)
                else:
                    raise
            if tx_updates.get("status") and tx_updates.get("status") != "cancelled_by_passenger":
                if not keep_pending:
                    _cancel_all_passenger_pending_requests(db, passenger_id or uid, reason=cancel_reason)
                return {"ok": True, "rideId": clean_ride_id, "status": tx_updates.get("status")}

            updates = tx_updates
            try:
                from ..core.wallet_service import reconcile_ride_subsidies_on_terminal
                cancel_final_fare = float(updates.get("fare") or 0) if (onboard and fare_adj) else 0.0
                reconcile_ride_subsidies_on_terminal(
                    db=db,
                    ride_id=clean_ride_id,
                    final_fare_paise=int(round(cancel_final_fare * 100)),
                    terminal_status="cancelled_by_passenger",
                )
            except Exception as rec_err:
                logger.warning("Failed to reconcile ride subsidies on passenger cancel %s: %s", clean_ride_id, rec_err)

            if not keep_pending:
                pending_id = ride.get("pendingRequestId") or ride.get("pending_request_id")
                if pending_id:
                    try:
                        db.collection("pendingRideRequests").document(str(pending_id)).update({
                            "status": "cancelled",
                            "cancelReason": cancel_reason,
                            "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                            "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                        })
                    except Exception:
                        pass
                _cancel_all_passenger_pending_requests(db, passenger_id or uid, reason=cancel_reason)

            try:
                if not keep_pending:
                    DispatchPoolManager.remove_passenger_wpp(db, uid, reason=cancel_reason)
                DispatchPoolManager.remove_passenger_wpp(db, clean_ride_id, reason=cancel_reason)
            except Exception:
                pass

            parent_trip_id = ride.get("parentTripId")
            if parent_trip_id:
                try:
                    parent_ref = db.collection("shareTrips").document(parent_trip_id)
                    p_snap = parent_ref.get()
                    if p_snap.exists:
                        p_data = p_snap.to_dict() or {}
                        child_ids = p_data.get("childRideIds") or []
                        active_children = [cid for cid in child_ids if cid != clean_ride_id]
                        stop_order = [s for s in (p_data.get("stopOrder") or []) if s.get("rideId") != clean_ride_id]
                        if not active_children:
                            parent_ref.update({
                                "status": "cancelled",
                                "seatsUsed": 0,
                                "stopOrder": stop_order,
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                        else:
                            new_anchor = active_children[0]
                            parent_ref.update({
                                "anchorRideId": new_anchor,
                                "childRideIds": active_children,
                                "seatsUsed": max(0, len(active_children) + int(p_data.get("remoteOnBoard") or 0)),
                                "stopOrder": stop_order,
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                except Exception:
                    pass

            # Release driver presence back to searching if driver was assigned or offered and has no other active rides
            offered_driver_id = str(ride.get("current_offer_driver_id") or "").strip()
            target_driver_id = driver_id or offered_driver_id
            if target_driver_id:
                try:
                    open_share_trips = _open_share_trip_driver_ids(db, target_driver_id)
                    from ..services.db import driver_has_other_active_rides
                    has_other_rides = driver_has_other_active_rides(db, target_driver_id, exclude_ride_id=clean_ride_id)
                    if not open_share_trips and not has_other_rides:
                        drv_doc = db.collection("users").document(target_driver_id).get()
                        drv_profile = drv_doc.to_dict() or {} if drv_doc.exists else {}
                        avail_status = "offline"
                        if (
                            str(drv_profile.get("desiredAvailability") or "").strip().lower() != "offline"
                            and str(drv_profile.get("driverAvailability") or "").strip().lower() != "offline"
                        ):
                            avail_status = "searching"
                        from ..services.db import update_driver_presence_synchronized
                        update_driver_presence_synchronized(
                            db,
                            target_driver_id,
                            availability=avail_status,
                            desired_availability=drv_profile.get("desiredAvailability"),
                            profile_data={**drv_profile, "uid": target_driver_id},
                        )
                        if avail_status == "searching":
                            try:
                                DispatchPoolManager.sync_driver_dap(
                                    db=db,
                                    driver_id=target_driver_id,
                                    loc=drv_profile.get("driverLocation") or drv_profile.get("location"),
                                    availability=avail_status,
                                    vehicle_type=_driver_type(drv_profile),
                                )
                            except Exception:
                                pass
                            _dispatch_with_fallback(
                                db, target_driver_id, drv_profile, drv_profile.get("driverLocation") or drv_profile.get("location")
                            )
                    if offered_driver_id and not driver_id:
                        DispatchPoolManager.update_assignment_state(
                            db,
                            passenger_id=passenger_id or clean_ride_id,
                            driver_id=offered_driver_id,
                            new_state="cancelled",
                            event_type="passenger_cancelled_offer",
                            details={"ride_id": clean_ride_id},
                        )
                except Exception as exc:
                    report_backend_failure(
                        service="rides",
                        operation="cancel_passenger_ride_free_driver",
                        error=exc,
                        severity="MEDIUM",
                        actor_type="passenger",
                        actor_id=uid,
                        resource_id=driver_id,
                        context={"rideId": clean_ride_id},
                    )

            assigned_driver_id = str(ride.get("driver_id") or ride.get("driverId") or "").strip()
            is_accepted = bool(assigned_driver_id and ride.get("status") in {"accepted", "arrived", "started", "en_route"})
            cancelled_targets = {assigned_driver_id} if is_accepted else set()
            for t_driver_id in cancelled_targets:
                try:
                    _send_driver_push_notification(
                        db,
                        t_driver_id,
                        "Ride Cancelled by Passenger",
                        "The passenger has cancelled this accepted ride. You are now free to take new requests.",
                        {
                            "type": "RIDE_CANCELLED",
                            "rideId": clean_ride_id,
                            "wasAccepted": "true",
                            "showAlert": "true",
                        },
                    )
                except Exception:
                    pass

            try:
                if ride.get("share_enabled"):
                    db.collection("tripShareView").document(clean_ride_id).delete()
            except Exception:
                pass

            try:
                from ..services.db import record_ride_audit
                record_ride_audit(
                    db,
                    clean_ride_id,
                    action="cancelled_by_passenger",
                    actor_id=uid,
                    actor_role="admin" if is_admin else "passenger",
                    details={"driver_id": driver_id or None},
                )
            except Exception:
                pass

            return {"ok": True, "rideId": clean_ride_id, "status": "cancelled_by_passenger"}

        # Fallback check in pendingRideRequests
        pending_ref = db.collection("pendingRideRequests").document(clean_ride_id)
        pending_snap = pending_ref.get()
        if pending_snap.exists:
            p_data = pending_snap.to_dict() or {}
            p_user = str(p_data.get("passengerId") or p_data.get("passenger_id") or "").strip()
            is_admin = bool(user.get("admin") or user.get("role") == "admin")
            if p_user and uid != p_user and not is_admin:
                raise ApiError("You can only cancel your own pending request.", 403)

            pending_ref.update({
                "status": "cancelled",
                "cancelledAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            })
            try:
                _log_demand_event(db, "pending_cancelled", {"requestId": clean_ride_id, "passengerId": uid, "reason": "passenger_cancelled"})
            except Exception:
                pass
            return {"ok": True, "requestId": clean_ride_id, "status": "cancelled"}

    except ApiError:
        raise
    except Exception as exc:
        print(f"Cancel passenger ride exception handled: {exc}")

    return {"ok": True, "rideId": clean_ride_id, "status": "cancelled_by_passenger"}


@router.post("/{ride_id}/accept")
def accept_driver_ride(
    ride_id: str,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Assign a pending eligible ride to the authenticated driver atomically."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can accept rides.")
        driver_type = _driver_type(profile)
        if driver_type not in RIDE_SERVICES:
            raise ApiError("Your registered vehicle type is missing.", 403)

        try:
            from ..core.fee_engine import get_driver_fee_summary
            from ..core.service_day import paise_to_rupees_float
            fee_sum = get_driver_fee_summary(db, uid)
            res_info = fee_sum.get("restriction") or {}
            if res_info.get("is_restricted"):
                ov_paise = int(res_info.get("overdue_paise") or 0)
                raise ApiError(
                    res_info.get("reason") or "Cannot accept rides while account has overdue platform fees. Please pay now.",
                    403,
                    details={
                        "restricted": True,
                        "reason": "fee_restricted",
                        "overdue_paise": ov_paise,
                        "overdue_inr": paise_to_rupees_float(ov_paise),
                        "action": "pay_now",
                    },
                )
        except ApiError:
            raise
        except Exception as fee_err:
            logger.warning(f"Error checking fee restriction for driver {uid}: {fee_err}")

        active = (
            db.collection("rides")
            .where("driver_id", "==", uid)
            .where("status", "in", list(ACTIVE_PASSENGER_STATUSES - {"pending"}))
            .limit(1)
            .get()
        )
        if active:
            raise ApiError("You already have an active ride.", 409)

        ride_ref = db.collection("rides").document(clean_ride_id)
        user_ref = db.collection("users").document(uid)
        d_presence_ref = db.collection("driverPresence").document(uid)
        transaction = db.transaction()
        accepted_ride: dict[str, Any] = {}

        @fb_firestore.transactional
        def accept_transaction(tx):
            # ALL Firestore transaction reads MUST happen before any writes.
            snapshot = ride_ref.get(transaction=tx)
            if not snapshot.exists:
                raise ApiError("Ride request no longer exists.", 404)
            ride = snapshot.to_dict() or {}
            status = str(ride.get("status") or "").strip().lower()

            # Idempotent retry: if this same driver already accepted this ride, return success cleanly.
            if status == "accepted" and ride.get("driver_id") == uid:
                accepted_ride.update(ride)
                accepted_ride["idempotentRetry"] = True
                return

            if status in ("cancelled", "cancelled_by_passenger", "cancelled_by_driver"):
                raise ApiError("This ride request was cancelled by the passenger.", 409)
            if status != "pending" or ride.get("driver_id"):
                raise ApiError("This ride was already accepted by another driver.", 409)

            # Atomic per-driver activeRideId lock prevents one driver accepting two rides simultaneously
            user_snap = user_ref.get(transaction=tx) if hasattr(user_ref, "get") else None
            if user_snap and getattr(user_snap, "exists", False):
                existing_active_ride_id = str((user_snap.to_dict() or {}).get("activeRideId") or "").strip()
                if existing_active_ride_id and existing_active_ride_id != clean_ride_id:
                    existing_snap = db.collection("rides").document(existing_active_ride_id).get(transaction=tx)
                    if existing_snap and getattr(existing_snap, "exists", False):
                        existing_data = existing_snap.to_dict() or {}
                        if (
                            str(existing_data.get("driver_id") or "") == uid
                            and str(existing_data.get("status") or "").strip().lower() in {"accepted", "arrived", "started", "en_route"}
                        ):
                            raise ApiError("You already have an active ride.", 409)

            d_snap = d_presence_ref.get(transaction=tx) if hasattr(d_presence_ref, "get") else None
            if d_snap and getattr(d_snap, "exists", False):
                d_data = d_snap.to_dict() or {}
                if d_data.get("driverAvailability") == "busy":
                    raise ApiError("You already have an active ride in progress.", 409)

            # Enforce 5-minute expiration timer server-side
            now = datetime.now(timezone.utc)
            created_at = ride.get("createdAt")
            c_time = None
            if created_at:
                if isinstance(created_at, datetime):
                    c_time = created_at
                elif hasattr(created_at, "timestamp"):
                    c_time = datetime.fromtimestamp(created_at.timestamp(), tz=timezone.utc)
            elif ride.get("fare_requested_at"):
                try:
                    c_time = datetime.fromisoformat(str(ride["fare_requested_at"]).replace("Z", "+00:00"))
                except Exception:
                    c_time = None

            if c_time and (now - c_time).total_seconds() > 300:  # 5 minutes
                tx.update(ride_ref, {
                    "status": "timeout",
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP
                })
                raise ApiError("This ride request has expired.", 410)

            if ride.get("vehicle_type") != driver_type:
                raise ApiError("This ride requires a matching registered vehicle.", 403)
            is_share = (ride.get("rideType") == "share")
            if is_share and driver_type != "auto":
                raise ApiError("Shared rides are only supported for auto rickshaw drivers.", 403)
            if uid not in (ride.get("eligible_driver_ids") or []):
                raise ApiError("This ride request is no longer available for you.", 403)
            if uid in (ride.get("rejected_driver_ids") or []):
                raise ApiError("You have already declined this ride request.", 403)

            # The pickup verification PIN is assigned only now, at the moment
            # a driver actually accepts -- never at ride-request time.
            verification_pin = str(ride.get("verification_pin") or "").strip() or f"{secrets.randbelow(10000):04d}"

            accepted_ride.update(ride)
            accepted_ride.update({
                "status": "accepted",
                "driver_id": uid,
                "driver_name": str(profile.get("name") or "Driver")[:80],
                "driver_phone": str(profile.get("phone") or "")[:40],
                "driver_profile_photo": str(profile.get("profilePhotoUrl") or "")[:500000],
                "vehicle_model": str(profile.get("vehicle_model") or profile.get("vehicleModel") or "Registered Vehicle")[:100],
                "vehicle_number": str(profile.get("vehicle_number") or profile.get("vehicleNumber") or "Vehicle number pending")[:60],
                "vehicle_type": driver_type,
                "verification_pin": verification_pin,
                "routePolyline": None,
                "routePolylineLeg": "pickup",
            })

            parent_trip_id = None
            shared_info = None
            baseline_eta_iso = None
            if is_share:
                parent_trip_ref = db.collection("shareTrips").document()
                parent_trip_id = parent_trip_ref.id
                duration_min = float(ride.get("duration_minutes") or 10)
                baseline_eta = now + timedelta(minutes=duration_min)
                baseline_eta_iso = baseline_eta.isoformat()

                stop_order = [
                    {
                        "kind": "pickup",
                        "rideId": clean_ride_id,
                        "passengerName": str(ride.get("passenger_name") or "Passenger")[:80],
                        "name": str(ride.get("pickup_name") or "Pickup location")[:200],
                        "lat": ride.get("pickup_lat"),
                        "lng": ride.get("pickup_lng"),
                        "status": "pending",
                    },
                    {
                        "kind": "drop",
                        "rideId": clean_ride_id,
                        "passengerName": str(ride.get("passenger_name") or "Passenger")[:80],
                        "name": str(ride.get("drop_name") or "Destination")[:200],
                        "lat": ride.get("drop_lat"),
                        "lng": ride.get("drop_lng"),
                        "status": "pending",
                    },
                ]

                parent_trip_data = {
                    "tripId": parent_trip_id,
                    "driverId": uid,
                    "driverName": str(profile.get("name") or "Driver")[:80],
                    "driverPhone": str(profile.get("phone") or "")[:40],
                    "vehicleNumber": str(profile.get("vehicle_number") or profile.get("vehicleNumber") or "Vehicle number pending")[:60],
                    "vehicleModel": str(profile.get("vehicle_model") or profile.get("vehicleModel") or "Registered Auto")[:100],
                    "status": "to_pickup",
                    "seatsUsed": 1,
                    "maxSeats": SHARE_MAX_SEATS,
                    "anchorRideId": clean_ride_id,
                    "childRideIds": [clean_ride_id],
                    "passenger_ids": [str(ride.get("passenger_id") or ride.get("passengerId") or "")],
                    "passengerIds": [str(ride.get("passenger_id") or ride.get("passengerId") or "")],
                    "stopOrder": stop_order,
                    "createdAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                }
                tx.set(parent_trip_ref, parent_trip_data)

                shared_info = {
                    "parentTripId": parent_trip_id,
                    "seatOrder": 1,
                    "baselineEtaIso": baseline_eta_iso,
                    "seatsOccupied": 1,
                }
                accepted_ride.update({
                    "parentTripId": parent_trip_id,
                    "seatOrder": 1,
                    "baselineEtaIso": baseline_eta_iso,
                    "sharedInfo": shared_info,
                })

            update_data = {
                "status": "accepted",
                "driver_id": uid,
                "driver_name": accepted_ride["driver_name"],
                "driver_phone": accepted_ride["driver_phone"],
                "driver_profile_photo": accepted_ride["driver_profile_photo"],
                "vehicle_model": accepted_ride["vehicle_model"],
                "vehicle_number": accepted_ride["vehicle_number"],
                "vehicle_type": driver_type,
                "verification_pin": verification_pin,
                "routePolyline": None,
                "routePolylineLeg": "pickup",
                "acceptedAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            }
            latest_loc = profile.get("driverLocation") or profile.get("location")
            if not latest_loc and d_snap and getattr(d_snap, "exists", False):
                d_snap_dict = d_snap.to_dict() or {}
                latest_loc = d_snap_dict.get("driverLocation") or d_snap_dict.get("location")
            if latest_loc and isinstance(latest_loc, dict) and "lat" in latest_loc and "lng" in latest_loc:
                loc_val = {"lat": float(latest_loc["lat"]), "lng": float(latest_loc["lng"])}
                update_data["driverLocation"] = loc_val
                update_data["driverLocationUpdatedAt"] = fb_firestore.SERVER_TIMESTAMP
                accepted_ride["driverLocation"] = loc_val
            if is_share:
                update_data.update({
                    "parentTripId": parent_trip_id,
                    "seatOrder": 1,
                    "baselineEtaIso": baseline_eta_iso,
                    "sharedInfo": shared_info,
                })
            tx.update(ride_ref, update_data)
            tx.update(user_ref, {"activeRideId": clean_ride_id})

            # Synchronize pendingRideRequest status if this was an auto/scheduled dispatch
            pending_req_id = ride.get("pendingRequestId")
            if pending_req_id:
                pending_ref = db.collection("pendingRideRequests").document(str(pending_req_id))
                tx.update(pending_ref, {
                    "status": "matched",
                    "matchedDriverId": uid,
                    "matchedAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })

            from ..services.db import update_driver_presence_synchronized
            update_driver_presence_synchronized(
                db,
                uid,
                availability="busy",
                desired_availability="online",
                profile_data={**profile, "uid": uid},
                batch_or_tx=tx,
            )

        accept_transaction(transaction)

        try:
            p_id = str(accepted_ride.get("passenger_id") or accepted_ride.get("passengerId") or "")
            if p_id:
                DispatchPoolManager.remove_passenger_wpp(db, p_id, reason="accepted")
            DispatchPoolManager.remove_passenger_wpp(db, clean_ride_id, reason="accepted")
            DispatchPoolManager.update_assignment_state(
                db,
                p_id or clean_ride_id,
                uid,
                new_state="accepted",
                event_type="assignment_accepted",
                details={"ride_id": clean_ride_id},
            )
            if is_share and parent_trip_id:
                try:
                    p_doc = db.collection("shareTrips").document(parent_trip_id).get()
                    t_data = p_doc.to_dict() or {} if p_doc.exists else {}
                    seats_used = int(t_data.get("seatsUsed") or 1)
                    max_seats = int(t_data.get("maxSeats") or SHARE_MAX_SEATS)
                    free_seats = max(0, max_seats - seats_used)
                    if free_seats > 0:
                        DispatchPoolManager.sync_driver_dap(
                            db=db,
                            driver_id=uid,
                            loc=profile.get("driverLocation") or profile.get("location"),
                            availability="searching",
                            vehicle_type=driver_type,
                            seats_free=free_seats,
                            route=t_data.get("stopOrder") or [],
                        )
                    else:
                        DispatchPoolManager.sync_driver_dap(
                            db=db,
                            driver_id=uid,
                            loc=profile.get("driverLocation") or profile.get("location"),
                            availability="busy",
                            vehicle_type=driver_type,
                            seats_free=0,
                        )
                except Exception:
                    DispatchPoolManager.sync_driver_dap(
                        db=db,
                        driver_id=uid,
                        loc=profile.get("driverLocation") or profile.get("location"),
                        availability="busy",
                        vehicle_type=driver_type,
                        seats_free=0,
                    )
            else:
                DispatchPoolManager.sync_driver_dap(
                    db=db,
                    driver_id=uid,
                    loc=profile.get("driverLocation") or profile.get("location"),
                    availability="busy",
                    vehicle_type=driver_type,
                    seats_free=0,
                )
        except Exception:
            pass

        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                clean_ride_id,
                action="accepted",
                actor_id=uid,
                actor_role="driver",
                details={"driver_name": accepted_ride.get("driver_name"), "vehicle_type": driver_type},
            )
        except Exception:
            pass

        if p_id:
            try:
                driver_name = str(accepted_ride.get("driver_name") or "Your driver")
                veh_info = str(accepted_ride.get("vehicle_model") or accepted_ride.get("vehicle_type") or "vehicle")
                _send_passenger_push_and_inapp(
                    db,
                    passenger_id=p_id,
                    title="Driver on the way!",
                    body=f"{driver_name} ({veh_info}) accepted your ride and is heading to pickup.",
                    data_payload={
                        "type": "ride_accepted",
                        "rideId": clean_ride_id,
                        "driverId": uid,
                        "driverName": driver_name,
                        "url": f"{APP_BASE_URL}/services?rideId={clean_ride_id}&from=push",
                    },
                )
            except Exception:
                pass

        return {"ok": True, "rideId": clean_ride_id, "ride": _safe_ride_dict(accepted_ride)}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not accept this ride.", 503)


@router.post("/{ride_id}/reject")
def reject_driver_ride(
    ride_id: str,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Lets a driver explicitly decline a pending ride request they were
    notified about. The ride stays open for the remaining eligible drivers;
    this driver is recorded in rejected_driver_ids and the request stops
    showing in their incoming-requests queue (see driver.js / driver-service.js
    filtering on rejected_driver_ids). Declines also count toward the
    driver-dashboard acceptance-rate stat."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can decline rides.")
        ride_ref = db.collection("rides").document(clean_ride_id)
        @fb_firestore.transactional
        def reject_tx(tx):
            snap = ride_ref.get(transaction=tx)
            if not snap.exists:
                raise ApiError("Ride request no longer exists.", 404)
            curr = snap.to_dict() or {}
            if curr.get("status") != "pending" or curr.get("driver_id"):
                return {"already_handled": True, "status": curr.get("status") or "unavailable", "ride": curr}
            if uid not in (curr.get("eligible_driver_ids") or []):
                raise ApiError("This ride request is no longer available for you.", 403)

            eligible = list(curr.get("eligible_driver_ids") or [])
            rejected = list(dict.fromkeys([*(curr.get("rejected_driver_ids") or []), uid]))
            remaining = [d for d in eligible if d not in rejected]

            updates = {
                "rejected_driver_ids": rejected,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            }
            is_pool_managed = bool(
                curr.get("current_offer_driver_id")
                or curr.get("search_status") == "matched_offer_sent"
                or curr.get("pendingRequestId")
            )
            next_candidates: list[str] = []
            if not remaining:
                try:
                    p_lat = float(curr.get("pickup_lat") or 0.0)
                    p_lng = float(curr.get("pickup_lng") or 0.0)
                    veh = str(curr.get("vehicle_type") or "auto")
                    all_candidates = _available_drivers(db, p_lat, p_lng, veh)
                    notified_set = set(curr.get("notified_driver_ids") or [])
                    rejected_set = set(rejected)
                    next_candidates = [
                        c["uid"] for c in all_candidates
                        if c["uid"] not in rejected_set and c["uid"] not in notified_set
                    ][:DISPATCH_BATCH_SIZE]
                    if not next_candidates and all_candidates:
                        next_candidates = [
                            c["uid"] for c in all_candidates if c["uid"] not in rejected_set
                        ][:DISPATCH_BATCH_SIZE]
                except Exception:
                    next_candidates = []

                if next_candidates:
                    updates["eligible_driver_ids"] = next_candidates
                    updates["notified_driver_ids"] = list(dict.fromkeys([*(curr.get("notified_driver_ids") or []), *next_candidates]))
                    updates["current_offer_driver_id"] = next_candidates[0] if is_pool_managed else None
                    updates["offer_expires_at"] = (datetime.now(timezone.utc) + timedelta(seconds=15)).isoformat() if is_pool_managed else None
                    updates["search_status"] = "searching_nearby_drivers"
                    updates["status"] = "pending"
                elif is_pool_managed:
                    updates["current_offer_driver_id"] = None
                    updates["offer_expires_at"] = None
                    updates["search_status"] = "searching_nearby_drivers"
                else:
                    updates["status"] = "declined"
                    updates["search_status"] = "no_available_drivers"
            else:
                updates["eligible_driver_ids"] = remaining
                if is_pool_managed:
                    updates["current_offer_driver_id"] = remaining[0]
                    updates["offer_expires_at"] = (datetime.now(timezone.utc) + timedelta(seconds=15)).isoformat()
                    updates["search_status"] = "matched_offer_sent"
                    if remaining[0] not in (curr.get("notified_driver_ids") or []):
                        next_candidates = [remaining[0]]
                        updates["notified_driver_ids"] = list(dict.fromkeys([*(curr.get("notified_driver_ids") or []), remaining[0]]))
                else:
                    updates["search_status"] = "searching_nearby_drivers"

            tx.update(ride_ref, updates)
            return {"already_handled": False, "remaining": remaining, "next_candidates": next_candidates, "ride": curr}

        tx_res = reject_tx(db.transaction())
        if tx_res.get("already_handled"):
            return {"ok": True, "rideId": clean_ride_id, "status": tx_res.get("status")}

        remaining = tx_res.get("remaining") or []
        next_candidates = tx_res.get("next_candidates") or []
        ride = tx_res.get("ride") or {}

        for n_id in next_candidates:
            try:
                _send_driver_push_notification(
                    db,
                    n_id,
                    "New Ride Request",
                    f"Ride: {ride.get('pickup_name')} -> {ride.get('drop_name')} (₹{ride.get('fare')})",
                    {
                        "type": "NEW_PASSENGER_AVAILABLE",
                        "rideId": clean_ride_id,
                        "rideType": str(ride.get("rideType") or "normal"),
                        "fare": str(ride.get("fare") or 0),
                        "url": f"{APP_BASE_URL}/driver-service?rideId={clean_ride_id}&from=push",
                    },
                )
            except Exception:
                pass

        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                clean_ride_id,
                action="declined",
                actor_id=uid,
                actor_role="driver",
                details={"remaining_eligible_count": len(remaining)},
            )
        except Exception:
            pass

        # Rollback pendingRideRequest to "pending" so the next candidate driver can claim it
        pending_req_id = ride.get("pendingRequestId")
        if pending_req_id:
            pending_ref = db.collection("pendingRideRequests").document(str(pending_req_id))
            try:
                @fb_firestore.transactional
                def rollback_pending_tx(tx):
                    p_snap = pending_ref.get(transaction=tx)
                    if p_snap.exists:
                        p_data = p_snap.to_dict() or {}
                        if p_data.get("status") == "dispatching" and p_data.get("lockedByDriverId") == uid:
                            tx.update(pending_ref, {
                                "status": "pending",
                                "lockedByDriverId": None,
                                "dispatchLockedAt": None,
                                "rejected_driver_ids": fb_firestore.ArrayUnion([uid]),
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                rollback_pending_tx(db.transaction())

                # Cascading dispatch: immediately attempt to match next available driver
                searching_drivers = list(db.collection("driverPresence").where("driverAvailability", "==", "searching").limit(20).stream())
                for d_doc in searching_drivers:
                    if d_doc.id == uid:
                        continue
                    driver_uid = d_doc.id
                    d_data = d_doc.to_dict() or {}
                    d_profile = db.collection("users").document(driver_uid).get().to_dict() or {}
                    d_loc = d_data.get("driverLocation") or d_profile.get("driverLocation") or d_profile.get("location")
                    if driver_uid and d_loc:
                        matched = _match_pending_requests_for_driver(db, driver_uid, d_profile, d_loc)
                        if matched:
                            break
            except Exception as e:
                print(f"Pending rollback cascading dispatch error: {e}")

        try:
            DispatchPoolManager.sync_driver_dap(
                db=db,
                driver_id=uid,
                loc=profile.get("driverLocation") or profile.get("location"),
                availability="searching",
                vehicle_type=_driver_type(profile),
            )
            p_id = str(ride.get("passenger_id") or ride.get("passengerId") or "")
            if p_id:
                wpp_ref = db.collection("dispatchWPP").document(p_id)
                wpp_snap = wpp_ref.get()
                if wpp_snap.exists:
                    wpp_data = wpp_snap.to_dict() or {}
                    banned = list(wpp_data.get("banned") or [])
                    if uid not in banned:
                        banned.append(uid)
                    wpp_ref.update({"state": "WAITING", "banned": banned, "current_offer_driver_id": None})
            DispatchPoolManager.update_assignment_state(
                db,
                p_id or clean_ride_id,
                uid,
                new_state="declined",
                event_type="assignment_declined",
                details={"ride_id": clean_ride_id},
            )
            _dispatch_with_fallback(db)
        except Exception:
            pass

        _bump_daily_stats(db, uid, {"declined_count": 1})
        return {"ok": True, "rideId": clean_ride_id, "status": "declined"}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not decline this ride.", 503)


@router.get("/driver-dashboard")
def get_driver_dashboard(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    """Feature 1 (Driver Dashboard): today's earnings/completed rides/online
    hours plus queued-request and performance stats, all computed
    server-side from driverDailyStats (a small per-driver-per-day counter
    doc, see _bump_daily_stats) and the driver's own users/{uid} profile.
    No new composite Firestore index is required: driverDailyStats is read
    by direct document ID, and the pending-request scan below filters a
    small, already-indexed `status == "pending"` result set in Python
    rather than requiring an array-contains composite index."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        _require_approved_driver(profile, "Only approved drivers can view the driver dashboard.")

        daily_ref, day = _daily_stats_ref(db, uid)
        daily = daily_ref.get().to_dict() or {}

        current_trip = None
        active_docs = list(
            db.collection("rides")
            .where("driver_id", "==", uid)
            .where("status", "in", list(ACTIVE_PASSENGER_STATUSES - {"pending"}))
            .limit(1)
            .stream()
        )
        if active_docs:
            ride = active_docs[0].to_dict() or {}
            current_trip = {
                "rideId": active_docs[0].id,
                "status": ride.get("status"),
                "passengerName": ride.get("passenger_name"),
                "pickupName": ride.get("pickup_name"),
                "dropName": ride.get("drop_name"),
                "fare": ride.get("fare"),
            }

        pending_count = 0
        pending_preview: list[dict[str, Any]] = []
        for doc_snap in db.collection("rides").where("status", "==", "pending").limit(200).stream():
            ride = doc_snap.to_dict() or {}
            if uid not in (ride.get("eligible_driver_ids") or []):
                continue
            if uid in (ride.get("rejected_driver_ids") or []):
                continue
            pending_count += 1
            if len(pending_preview) < 5:
                pending_preview.append({
                    "rideId": doc_snap.id,
                    "pickupName": ride.get("pickup_name"),
                    "dropName": ride.get("drop_name"),
                    "fare": ride.get("fare"),
                    "vehicleType": ride.get("vehicle_type"),
                })

        from datetime import datetime as dt_cls, timedelta as td_cls

        try:
            today_date = dt_cls.strptime(day, "%Y-%m-%d").date()
        except Exception:
            today_date = dt_cls.now(timezone.utc).date()

        # Past 7 days up to today for "This Week's Summary"
        week_dates = [(today_date - td_cls(days=i)).strftime("%Y-%m-%d") for i in range(7)]
        week_dates.reverse()

        # Current calendar month: 1st of month to today
        month_dates = [dt_cls(today_date.year, today_date.month, d).strftime("%Y-%m-%d") for d in range(1, today_date.day + 1)]

        try:
            _, last_day_of_month = calendar.monthrange(today_date.year, today_date.month)
            month_end_date = dt_cls(today_date.year, today_date.month, last_day_of_month).date()
        except Exception:
            month_end_date = today_date

        def _format_date_range(d1, d2):
            try:
                if d1.year == d2.year:
                    if d1.month == d2.month:
                        return f"{d1.strftime('%d')} – {d2.strftime('%d %b %Y')}"
                    return f"{d1.strftime('%d %b')} – {d2.strftime('%d %b %Y')}"
                return f"{d1.strftime('%d %b %Y')} – {d2.strftime('%d %b %Y')}"
            except Exception:
                return f"{d1} – {d2}"

        week_start_date = today_date - td_cls(days=6)
        week_label = _format_date_range(week_start_date, today_date)
        month_label = _format_date_range(dt_cls(today_date.year, today_date.month, 1).date(), month_end_date)
        today_label = f"Today, {today_date.strftime('%d %b %Y')}"

        # Fetch daily stats for needed dates
        needed_dates = list(dict.fromkeys(week_dates + month_dates))
        stats_by_date = {}
        if hasattr(db, "get_all"):
            try:
                needed_refs = [db.collection("driverDailyStats").document(f"{uid}_{d_str}") for d_str in needed_dates]
                for snap in db.get_all(needed_refs):
                    try:
                        if getattr(snap, "exists", False):
                            s_data = snap.to_dict() or {}
                            d_key = s_data.get("date") or getattr(snap, "id", "").split("_")[-1]
                            if d_key:
                                stats_by_date[d_key] = s_data
                    except Exception:
                        pass
            except Exception:
                pass

        if not stats_by_date:
            daily = daily_ref.get().to_dict() or {}
            stats_by_date[day] = daily
        else:
            daily = stats_by_date.get(day) or daily_ref.get().to_dict() or {}

        completed_today = int(daily.get("completed_rides") or 0)
        declined_today = int(daily.get("declined_count") or 0)
        decided_today = completed_today + declined_today
        today_distance = float(daily.get("distance_km") or 0.0)
        today_earnings = float(daily.get("earnings") or 0.0)
        today_online_seconds = float(daily.get("online_seconds") or 0.0)
        today_under_review_km = float(daily.get("under_review_km") or 0.0)
        today_under_review_count = int(daily.get("under_review_count") or 0)

        # Weekly aggregates
        week_distance = sum(float(stats_by_date.get(d, {}).get("distance_km") or 0.0) for d in week_dates)
        week_earnings = sum(float(stats_by_date.get(d, {}).get("earnings") or 0.0) for d in week_dates)
        week_trips = sum(int(stats_by_date.get(d, {}).get("completed_rides") or 0) for d in week_dates)
        week_online_seconds = sum(float(stats_by_date.get(d, {}).get("online_seconds") or 0.0) for d in week_dates)

        # Monthly aggregates
        month_distance = sum(float(stats_by_date.get(d, {}).get("distance_km") or 0.0) for d in month_dates)
        month_earnings = sum(float(stats_by_date.get(d, {}).get("earnings") or 0.0) for d in month_dates)
        month_trips = sum(int(stats_by_date.get(d, {}).get("completed_rides") or 0) for d in month_dates)
        month_online_seconds = sum(float(stats_by_date.get(d, {}).get("online_seconds") or 0.0) for d in month_dates)

        # Lifetime aggregates
        lifetime_trips = max(int(profile.get("total_completed_trips") or 0), month_trips, week_trips, completed_today)
        lifetime_earnings = max(float(profile.get("lifetime_earnings") or 0.0), month_earnings, week_earnings, today_earnings)
        lifetime_distance = max(float(profile.get("lifetime_distance_km") or 0.0), month_distance, week_distance, today_distance)
        lifetime_online_seconds = max(float(profile.get("lifetime_online_seconds") or 0.0), month_online_seconds, week_online_seconds, today_online_seconds)

        return {
            "ok": True,
            "date": day,
            "todayLabel": today_label,
            "today": {
                "earnings": round(today_earnings, 2),
                "completedRides": completed_today,
                "declinedRides": declined_today,
                "distanceKm": round(today_distance, 2),
                "underReviewKm": round(today_under_review_km, 2),
                "underReviewCount": today_under_review_count,
                "onlineHours": round(today_online_seconds / 3600, 2),
                "onlineSeconds": round(today_online_seconds, 1),
                "acceptanceRate": round(completed_today / decided_today, 2) if decided_today else None,
            },
            "week": {
                "label": week_label,
                "startDate": week_dates[0],
                "endDate": week_dates[-1],
                "distanceKm": round(week_distance, 2),
                "earnings": round(week_earnings, 2),
                "completedRides": week_trips,
                "onlineSeconds": round(week_online_seconds, 1),
                "onlineHours": round(week_online_seconds / 3600, 2),
            },
            "month": {
                "label": month_label,
                "startDate": month_dates[0],
                "endDate": month_end_date.strftime("%Y-%m-%d"),
                "distanceKm": round(month_distance, 2),
                "earnings": round(month_earnings, 2),
                "completedRides": month_trips,
                "onlineSeconds": round(month_online_seconds, 1),
                "onlineHours": round(month_online_seconds / 3600, 2),
            },
            "lifetime": {
                "distanceKm": round(lifetime_distance, 2),
                "earnings": round(lifetime_earnings, 2),
                "completedRides": lifetime_trips,
                "onlineSeconds": round(lifetime_online_seconds, 1),
                "onlineHours": round(lifetime_online_seconds / 3600, 2),
            },
            "pendingTrips": {"count": pending_count, "preview": pending_preview},
            "currentTrip": current_trip,
            "performance": {
                "lifetimeEarnings": round(lifetime_earnings, 2),
                "lifetimeCompletedTrips": lifetime_trips,
                "lifetimeDistanceKm": round(lifetime_distance, 2),
                "averageFare": round(lifetime_earnings / lifetime_trips, 2) if lifetime_trips else 0,
            },
        }
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not load the driver dashboard.", 503)


def _trip_share_snapshot(ride: dict[str, Any]) -> dict[str, Any]:
    """Sanitized, contact-free snapshot mirrored to the public
    `tripShareView` collection -- see set_trip_share(). Deliberately
    excludes phone numbers and any field not needed to render a read-only
    live map for a trusted contact."""
    return {
        "status": ride.get("status"),
        "pickup_name": ride.get("pickup_name") or "",
        "drop_name": ride.get("drop_name") or "",
        "driver_name": ride.get("driver_name") or "",
        "vehicle_model": ride.get("vehicle_model") or "",
        "vehicle_number": ride.get("vehicle_number") or "",
        "vehicle_type": ride.get("vehicle_type") or "",
        "fare": ride.get("fare"),
        "driverLocation": ride.get("driverLocation"),
        "driverHeading": ride.get("driverHeading"),
        "driverSpeed": ride.get("driverSpeed"),
        "routePolyline": ride.get("routePolyline"),
        "routePolylineLeg": ride.get("routePolylineLeg"),
        "route_polyline": ride.get("route_polyline"),
        "pickup_lat": ride.get("pickup_lat"),
        "pickup_lng": ride.get("pickup_lng"),
        "drop_lat": ride.get("drop_lat"),
        "drop_lng": ride.get("drop_lng"),
        "rideType": ride.get("rideType"),
        "parentTripId": ride.get("parentTripId"),
        "sharedInfo": ride.get("sharedInfo"),
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
    }



@router.post("/{ride_id}/share")
def set_trip_share(
    ride_id: str,
    body: ShareTripBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Feature 3 (live trip sharing): turns sharing on/off for one ride.
    While enabled, a sanitized snapshot is mirrored to
    `tripShareView/{rideId}` (public read, server-only write -- see
    firestore.rules) so a passenger can send the plain link
    `/track?ride=<rideId>` to a trusted contact who never needs a LiphtUp
    account. The full `rides` document, with contact numbers and PIN,
    always stays private. The snapshot is kept in sync by
    update_driver_location() and transition_driver_ride() above, and is
    deleted the moment the trip ends or sharing is turned off."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        ride_ref = db.collection("rides").document(clean_ride_id)
        snapshot = ride_ref.get()
        if not snapshot.exists:
            raise ApiError("Ride not found.", 404)
        ride = snapshot.to_dict() or {}
        if ride.get("passenger_id") != uid:
            raise ApiError("Only the passenger can share this ride.", 403)

        share_ref = db.collection("tripShareView").document(clean_ride_id)
        if body.enable:
            if ride.get("status") not in ACTIVE_PASSENGER_STATUSES:
                raise ApiError("Only an active ride can be shared.", 409)
            ride_ref.set({"share_enabled": True, "updatedAt": fb_firestore.SERVER_TIMESTAMP}, merge=True)
            share_ref.set(_trip_share_snapshot(ride), merge=True)
        else:
            ride_ref.set({"share_enabled": False, "updatedAt": fb_firestore.SERVER_TIMESTAMP}, merge=True)
            share_ref.delete()
        return {"ok": True, "rideId": clean_ride_id, "enabled": body.enable}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not update trip sharing.", 503)


@router.post("/{ride_id}/sos")
def trigger_ride_sos(
    ride_id: str,
    body: SosBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Feature 3 (emergency SOS): records an SOS raised from an active ride
    by either participant. This never replaces calling local emergency
    services -- the app tells the rider to do that first -- it additionally
    raises a real-time alert the admin console's Safety section shows
    immediately (see firestore.rules `sosAlerts` + admin.py), and stores the
    reporter's last known location for follow-up."""
    uid = str(user.get("uid") or "").strip()
    clean_ride_id = str(ride_id or "").strip()[:160]
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    if not clean_ride_id:
        raise ApiError("Ride ID is required.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        ride_ref = db.collection("rides").document(clean_ride_id)
        snapshot = ride_ref.get()
        if not snapshot.exists:
            raise ApiError("Ride not found.", 404)
        ride = snapshot.to_dict() or {}

        p_uid = ride.get("passenger_id") or ride.get("passengerId")
        d_uid = ride.get("driver_id") or ride.get("driverId")
        parent_trip_id = ride.get("parentTripId")
        parent_trip: dict[str, Any] = {}
        if parent_trip_id and not d_uid:
            try:
                pt_snap = db.collection("shareTrips").document(str(parent_trip_id)).get()
                if pt_snap.exists:
                    parent_trip = pt_snap.to_dict() or {}
                    d_uid = parent_trip.get("driverId") or parent_trip.get("driver_id")
            except Exception:
                parent_trip = {}

        if uid == p_uid:
            role = "passenger"
            reporter_name = ride.get("passenger_name") or "Passenger"
            reporter_phone = ride.get("passenger_phone") or ""
        elif uid == d_uid:
            role = "driver"
            reporter_name = ride.get("driver_name") or parent_trip.get("driverName") or "Driver"
            reporter_phone = ride.get("driver_phone") or ""
        else:
            raise ApiError("Only ride participants can raise an SOS for this ride.", 403)

        location = None
        if body.lat is not None and body.lng is not None:
            location = {"lat": _coordinate(body.lat, -90, 90), "lng": _coordinate(body.lng, -180, 180)}

        drv_loc = ride.get("driverLocation") or parent_trip.get("driverLocation") or {}
        if not isinstance(drv_loc, dict):
            drv_loc = {}
        pax_loc = ride.get("passengerLocation") or {}
        if not isinstance(pax_loc, dict):
            pax_loc = {}

        driver_lat = drv_loc.get("lat") if drv_loc.get("lat") is not None else ride.get("driver_lat")
        driver_lng = drv_loc.get("lng") if drv_loc.get("lng") is not None else ride.get("driver_lng")
        passenger_lat = pax_loc.get("lat") if pax_loc.get("lat") is not None else ride.get("passenger_lat")
        passenger_lng = pax_loc.get("lng") if pax_loc.get("lng") is not None else ride.get("passenger_lng")

        if location:
            if role == "driver" and (driver_lat is None or driver_lng is None):
                driver_lat, driver_lng = location["lat"], location["lng"]
            elif role == "passenger" and (passenger_lat is None or passenger_lng is None):
                passenger_lat, passenger_lng = location["lat"], location["lng"]

        ride_status = str(ride.get("status") or "")
        pin_verified = bool(
            ride.get("pinVerifiedAt")
            or ride.get("startedAt")
            or ride_status.lower() in ("started", "en_route", "in_progress", "completed")
        )
        location_snapshot = {
            "incident_lat": location["lat"] if location else (driver_lat if driver_lat is not None else passenger_lat),
            "incident_lng": location["lng"] if location else (driver_lng if driver_lng is not None else passenger_lng),
            "driver_lat": driver_lat,
            "driver_lng": driver_lng,
            "passenger_lat": passenger_lat if passenger_lat is not None else ride.get("pickup_lat"),
            "passenger_lng": passenger_lng if passenger_lng is not None else ride.get("pickup_lng"),
            "pickup_lat": ride.get("pickup_lat"),
            "pickup_lng": ride.get("pickup_lng"),
            "drop_lat": ride.get("drop_lat"),
            "drop_lng": ride.get("drop_lng"),
            "ride_status": ride_status,
            "pin_verified": pin_verified,
            "captured_at": datetime.now(timezone.utc).isoformat(),
        }

        alert_ref = db.collection("sosAlerts").document()
        alert_ref.set({
            "ride_id": clean_ride_id,
            "parent_trip_id": parent_trip_id or None,
            "reporter_id": uid,
            "reporter_role": role,
            "reporter_name": str(reporter_name)[:80],
            "reporter_phone": str(reporter_phone)[:40],
            "passenger_id": p_uid or None,
            "passenger_name": ride.get("passenger_name") or "",
            "passenger_phone": ride.get("passenger_phone") or "",
            "driver_id": d_uid or None,
            "driver_name": ride.get("driver_name") or parent_trip.get("driverName") or "",
            "driver_phone": ride.get("driver_phone") or "",
            "vehicle_type": ride.get("vehicle_type") or ride.get("vehicleType") or "",
            "vehicle_number": ride.get("vehicle_number") or ride.get("vehicleNumber") or "",
            "ride_status": ride_status,
            "pin_verified": pin_verified,
            "location": location,
            "location_snapshot": location_snapshot,
            "note": body.note.strip(),
            "pickup_name": ride.get("pickup_name") or "",
            "drop_name": ride.get("drop_name") or "",
            "pickup_lat": ride.get("pickup_lat"),
            "pickup_lng": ride.get("pickup_lng"),
            "drop_lat": ride.get("drop_lat"),
            "drop_lng": ride.get("drop_lng"),
            "status": "open",
            "createdAt": fb_firestore.SERVER_TIMESTAMP,
        })
        ride_ref.set(
            {"sos_active": True, "sos_last_alert_id": alert_ref.id, "updatedAt": fb_firestore.SERVER_TIMESTAMP},
            merge=True,
        )
        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                clean_ride_id,
                action="sos_triggered",
                actor_id=uid,
                actor_role=role,
                details={"alertId": alert_ref.id},
            )
        except Exception:
            pass
        return {"ok": True, "alertId": alert_ref.id}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not send the SOS alert. Please call local emergency services directly.", 503)


@router.post("/safety-report")
def submit_safety_report(
    body: SafetyReportBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Feature 3 (suspicious activity reporting): lets a signed-in passenger
    or driver report a safety/behavior concern, optionally tied to a
    specific ride. Always server-written to `safetyReports` so a report can
    never be edited or deleted by the account it concerns; reviewed from the
    admin console's Safety section (see admin.py)."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)
    category = body.category.strip().lower()
    if category not in SAFETY_REPORT_CATEGORIES:
        raise ApiError("Choose a valid report category.", 400)

    try:
        db = fb_firestore.client(get_admin_app())
        profile = db.collection("users").document(uid).get().to_dict() or {}
        ride_id = body.rideId.strip()[:160]
        ride_snapshot: dict[str, Any] = {}
        if ride_id:
            ride_doc = db.collection("rides").document(ride_id).get()
            if not ride_doc.exists:
                raise ApiError("Ride not found.", 404)
            ride = ride_doc.to_dict() or {}
            p_uid = ride.get("passenger_id") or ride.get("passengerId")
            d_uid = ride.get("driver_id") or ride.get("driverId")
            parent_trip_id = ride.get("parentTripId")
            parent_trip: dict[str, Any] = {}
            if parent_trip_id and not d_uid:
                try:
                    pt_snap = db.collection("shareTrips").document(str(parent_trip_id)).get()
                    if pt_snap.exists:
                        parent_trip = pt_snap.to_dict() or {}
                        d_uid = parent_trip.get("driverId") or parent_trip.get("driver_id")
                except Exception:
                    parent_trip = {}
            if uid not in {p_uid, d_uid}:
                raise ApiError("You can only report a ride you were part of.", 403)
            drv_loc = ride.get("driverLocation") or parent_trip.get("driverLocation") or {}
            if not isinstance(drv_loc, dict):
                drv_loc = {}
            pax_loc = ride.get("passengerLocation") or {}
            if not isinstance(pax_loc, dict):
                pax_loc = {}
            driver_lat = drv_loc.get("lat") if drv_loc.get("lat") is not None else ride.get("driver_lat")
            driver_lng = drv_loc.get("lng") if drv_loc.get("lng") is not None else ride.get("driver_lng")
            passenger_lat = pax_loc.get("lat") if pax_loc.get("lat") is not None else ride.get("passenger_lat")
            passenger_lng = pax_loc.get("lng") if pax_loc.get("lng") is not None else ride.get("passenger_lng")
            ride_status = str(ride.get("status") or "")
            pin_verified = bool(
                ride.get("pinVerifiedAt")
                or ride.get("startedAt")
                or ride_status.lower() in ("started", "en_route", "in_progress", "completed")
            )
            ride_snapshot = {
                "parent_trip_id": parent_trip_id or None,
                "pickup_name": ride.get("pickup_name") or "",
                "drop_name": ride.get("drop_name") or "",
                "pickup_lat": ride.get("pickup_lat"),
                "pickup_lng": ride.get("pickup_lng"),
                "drop_lat": ride.get("drop_lat"),
                "drop_lng": ride.get("drop_lng"),
                "passenger_id": p_uid,
                "passenger_name": ride.get("passenger_name") or "",
                "passenger_phone": ride.get("passenger_phone") or "",
                "driver_id": d_uid,
                "driver_name": ride.get("driver_name") or parent_trip.get("driverName") or "",
                "driver_phone": ride.get("driver_phone") or "",
                "vehicle_type": ride.get("vehicle_type") or ride.get("vehicleType") or "",
                "vehicle_number": ride.get("vehicle_number") or ride.get("vehicleNumber") or "",
                "ride_status": ride_status,
                "pin_verified": pin_verified,
                "location_snapshot": {
                    "incident_lat": driver_lat if driver_lat is not None else (passenger_lat if passenger_lat is not None else ride.get("pickup_lat")),
                    "incident_lng": driver_lng if driver_lng is not None else (passenger_lng if passenger_lng is not None else ride.get("pickup_lng")),
                    "driver_lat": driver_lat,
                    "driver_lng": driver_lng,
                    "passenger_lat": passenger_lat if passenger_lat is not None else ride.get("pickup_lat"),
                    "passenger_lng": passenger_lng if passenger_lng is not None else ride.get("pickup_lng"),
                    "pickup_lat": ride.get("pickup_lat"),
                    "pickup_lng": ride.get("pickup_lng"),
                    "drop_lat": ride.get("drop_lat"),
                    "drop_lng": ride.get("drop_lng"),
                    "ride_status": ride_status,
                    "pin_verified": pin_verified,
                    "captured_at": datetime.now(timezone.utc).isoformat(),
                },
            }

        report_ref = db.collection("safetyReports").document()
        report_ref.set({
            "ride_id": ride_id or None,
            "reporter_id": uid,
            "reporter_role": profile.get("role") or "unknown",
            "reporter_name": str(profile.get("name") or "")[:80],
            "reporter_phone": str(profile.get("phone") or "")[:40],
            "category": category,
            "description": body.description.strip(),
            **ride_snapshot,
            "status": "open",
            "createdAt": fb_firestore.SERVER_TIMESTAMP,
        })
        return {"ok": True, "reportId": report_ref.id}
    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not submit this report.", 503)


# ===========================================================================
# Feature 3 & 4: Pending Ride Requests & Demand Matching
# ===========================================================================

def _collect_tokens(user_data: dict[str, Any]) -> list[str]:
    tokens: set[str] = set()
    if user_data.get("fcmToken") and isinstance(user_data["fcmToken"], str) and user_data["fcmToken"].strip():
        tokens.add(user_data["fcmToken"].strip())
    for token in user_data.get("pushTokens") or []:
        if isinstance(token, str) and token.strip():
            tokens.add(token.strip())
    for detail in user_data.get("pushTokenDetails") or []:
        token = (detail or {}).get("token") if isinstance(detail, dict) else None
        if isinstance(token, str) and token.strip():
            tokens.add(token.strip())
    return list(tokens)


def _log_demand_event(db, event_type: str, metadata: dict[str, Any]) -> None:
    """Server-side demand and search analytics logger (Feature 4.6)."""
    try:
        db.collection("rideDemandEvents").document().set({
            "eventType": str(event_type).strip().lower(),
            **metadata,
            "createdAt": fb_firestore.SERVER_TIMESTAMP,
        })
    except Exception as exc:  # noqa: BLE001
        print(f"Demand event logging skipped: {exc}")


def _send_passenger_push_and_inapp(db, passenger_id: str, title: str, body: str, data_payload: dict[str, Any]) -> None:
    """Send push notification to passenger if token exists, and record in-app notification document fallback."""
    try:
        from ..core.notifications import send_user_notification, CHANNEL_RIDE_REQUESTS
        url = data_payload.get("url") or f"{APP_BASE_URL}/services"
        event_type = data_payload.get("type") or "ride_update"
        tag = data_payload.get("tag") or (f"liphtup-ride-{data_payload.get('rideId', '')}" if data_payload.get('rideId') else f"liphtup-passenger-{passenger_id}")
        send_user_notification(
            db=db,
            user_id=passenger_id,
            event_type=event_type,
            title=title,
            body=body,
            url=url,
            channel_id=CHANNEL_RIDE_REQUESTS,
            tag=tag,
            extra_data=data_payload,
            fallback_inapp=True,
            is_driver=False,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"Passenger notification skipped: {exc}")


def _send_driver_push_notification(db, driver_id: str, title: str, body: str, data_payload: dict[str, Any]) -> None:
    """Send push notification to driver if tokens exist."""
    try:
        from ..core.notifications import send_user_notification, CHANNEL_RIDE_REQUESTS
        url = data_payload.get("url") or f"{APP_BASE_URL}/driver-service?rideId={data_payload.get('rideId', '')}&from=push"
        event_type = data_payload.get("type") or "ride_request"
        tag = data_payload.get("tag") or (f"liphtup-ride-{data_payload.get('rideId', '')}" if data_payload.get('rideId') else f"liphtup-driver-{driver_id}")
        send_user_notification(
            db=db,
            user_id=driver_id,
            event_type=event_type,
            title=title,
            body=body,
            url=url,
            channel_id=CHANNEL_RIDE_REQUESTS,
            tag=tag,
            extra_data=data_payload,
            fallback_inapp=True,
            is_driver=True,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"Driver notification skipped: {exc}")


def _match_pending_requests_for_driver(
    db,
    driver_id: str,
    driver_profile: dict[str, Any],
    driver_location: Optional[dict[str, float]],
) -> Optional[str]:
    """FIFO matching of pending requests against a newly available driver with atomic race-condition lock."""
    if not driver_location or "lat" not in driver_location or "lng" not in driver_location:
        return None

    driver_lat = float(driver_location["lat"])
    driver_lng = float(driver_location["lng"])
    driver_type = _driver_type(driver_profile)

    from ..services.db import driver_has_open_share_trips, driver_has_other_active_rides
    if driver_has_other_active_rides(db, driver_id) or driver_has_open_share_trips(db, driver_id):
        return None

    now = datetime.now(timezone.utc)

    # Clean up stale locks for requests locked > 45s without driver acceptance (ignored requests)
    try:
        stale_locks = list(
            db.collection("pendingRideRequests")
            .where("status", "==", "dispatching")
            .limit(10)
            .stream()
        )
        for sdoc in stale_locks:
            sdata = sdoc.to_dict() or {}
            locked_at = sdata.get("dispatchLockedAt")
            locked_driver = sdata.get("lockedByDriverId")
            if locked_at:
                locked_dt = _to_utc_datetime(locked_at)
                if locked_dt and (now - locked_dt) > timedelta(seconds=45):
                    orphan_ride_id = sdata.get("rideId")
                    if orphan_ride_id:
                        try:
                            db.collection("rides").document(str(orphan_ride_id)).update({
                                "status": "timeout",
                                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                            })
                        except Exception:
                            pass
                    sdoc.reference.update({
                        "status": "pending",
                        "lockedByDriverId": None,
                        "dispatchLockedAt": None,
                        "rejected_driver_ids": fb_firestore.ArrayUnion([locked_driver]) if locked_driver else [],
                        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                    })
    except Exception:
        pass

    pending_query = (
        db.collection("pendingRideRequests")
        .where("status", "==", "pending")
        .order_by("createdAt", direction=fb_firestore.Query.ASCENDING)
        .limit(20)
    )

    try:
        docs = list(pending_query.stream())
    except Exception:  # noqa: BLE001
        return None

    for doc in docs:
        data = doc.to_dict() or {}
        req_id = doc.id

        # Skip if driver previously declined this pending request
        if driver_id in (data.get("rejected_driver_ids") or []):
            continue

        # Check TTL expiry
        expires_at = data.get("expiresAt")
        if expires_at:
            exp_time = (
                expires_at
                if isinstance(expires_at, datetime)
                else (datetime.fromtimestamp(expires_at.timestamp(), tz=timezone.utc) if hasattr(expires_at, "timestamp") else None)
            )
            if exp_time and now > exp_time:
                doc.reference.update({"status": "expired", "updatedAt": fb_firestore.SERVER_TIMESTAMP})
                _log_demand_event(db, "pending_expired", {"requestId": req_id, "passengerId": data.get("passengerId")})
                continue

        # Check scheduled activation time (lead window: 15 minutes before activatesAt up to 2 hours after)
        activates_at = data.get("activatesAt")
        act_time = None
        if activates_at:
            act_time = _to_utc_datetime(activates_at)
            if act_time:
                if now < (act_time - timedelta(minutes=15)):
                    continue
                if now > (act_time + timedelta(hours=2)):
                    doc.reference.update({"status": "expired", "updatedAt": fb_firestore.SERVER_TIMESTAMP})
                    continue

        # Check vehicle type match
        req_vehicle = str(data.get("vehicleType") or "").strip().lower()
        req_is_share = str(data.get("rideType") or "").strip().lower() == "share" or req_vehicle == "share"
        if req_is_share:
            req_vehicle = "auto"
        if req_vehicle and req_vehicle != "any" and req_vehicle != driver_type:
            continue

        # Check radius match
        pickup = data.get("pickup") or {}
        p_lat = pickup.get("lat")
        p_lng = pickup.get("lng")
        if p_lat is None or p_lng is None:
            continue

        search_radius_meters = float(data.get("searchRadius") or 5000.0)
        search_radius_km = search_radius_meters / 1000.0
        distance_km = _haversine_km(driver_lat, driver_lng, float(p_lat), float(p_lng))

        if distance_km > search_radius_km:
            continue

        mode = str(data.get("mode") or "notify_only").strip().lower()
        passenger_id = str(data.get("passengerId") or data.get("passenger_id") or "").strip()
        # Support both "drop" (new) and "dropoff" (legacy) field names
        drop = data.get("drop") or data.get("dropoff") or {}
        d_lat = drop.get("lat") or p_lat
        d_lng = drop.get("lng") or p_lng

        if mode in {"notify_only", "notify"}:
            if data.get("lastNotifiedAt"):
                continue
            doc.reference.update({
                "lastNotifiedAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            })
            _log_demand_event(db, "pending_matched_notify", {
                "requestId": req_id,
                "passengerId": passenger_id,
                "driverId": driver_id,
                "distanceKm": distance_km,
            })
            _send_passenger_push_and_inapp(
                db,
                passenger_id,
                "Driver Available Nearby!",
                f"An approved driver is now available near {pickup.get('name', 'your location')}. Tap to search now!",
                {
                    "url": f"{APP_BASE_URL}/services?restorePending={req_id}",
                    "type": "pending_driver_available",
                    "requestId": req_id,
                }
            )
            continue

        if mode == "schedule":
            # Schedule mode: only search AFTER scheduled activation time
            if not act_time or now < act_time:
                continue
            if data.get("lastNotifiedAt"):
                continue

            doc.reference.update({
                "lastNotifiedAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            })
            _log_demand_event(db, "pending_matched_schedule", {
                "requestId": req_id,
                "passengerId": passenger_id,
                "driverId": driver_id,
                "distanceKm": distance_km,
            })
            _send_passenger_push_and_inapp(
                db,
                passenger_id,
                "Driver Available for Scheduled Ride!",
                f"A driver is now available for your scheduled pickup near {pickup.get('name', 'your location')}. Tap to confirm and search.",
                {
                    "url": f"{APP_BASE_URL}/services?restorePending={req_id}",
                    "type": "pending_driver_available",
                    "requestId": req_id,
                }
            )
            continue

        if mode == "auto":
            # Create standard live ride document targeting this driver
            ride_ref = db.collection("rides").document()
            pending_ref = db.collection("pendingRideRequests").document(req_id)
            claimed = False

            service = RIDE_SERVICES.get(driver_type, RIDE_SERVICES["bike"])
            fare_amount = float(data.get("fare") or 0)
            if req_is_share:
                fare_amount = float(calculate_share_fare(float(data.get("distanceKm") or 0) * 1000.0))
            ride_data = {
                "passenger_id": passenger_id,
                "passengerId": passenger_id,
                "passenger_name": str(data.get("passengerName") or "Passenger")[:80],
                "passenger_phone": str(data.get("passengerPhone") or "")[:40],
                "pickup_name": str(pickup.get("name") or "Pickup location")[:120],
                "drop_name": str(drop.get("name") or "Destination")[:120],
                "drop_full_address": str(drop.get("fullAddress") or "")[:240],
                "pickup_lat": float(p_lat),
                "pickup_lng": float(p_lng),
                "drop_lat": float(d_lat),
                "drop_lng": float(d_lng),
                "distance_km": round(float(data.get("distanceKm") or 0), 2),
                "duration_minutes": float(data.get("durationMinutes") or 0),
                "fare": fare_amount,
                "quoted_fare": fare_amount,
                "fare_original": fare_amount,
                "fare_base": fare_amount if req_is_share else service["base"],
                "fare_per_km": 0 if req_is_share else service["per_km"],
                "fare_min": fare_amount if req_is_share else service["min_fare"],
                "fare_is_night": False if req_is_share else service["is_night_fare"],
                "fare_requested_at": datetime.now(timezone.utc).isoformat(),
                "fare_currency": "INR",
                "vehicle_type": driver_type,
                "service_name": "Shared Ride" if req_is_share else service["name"],
                "passenger_capacity": SHARE_MAX_SEATS if req_is_share else service["capacity"],
                "rideType": "share" if req_is_share else "normal",
                "fareLocked": fare_amount if req_is_share else None,
                "dispatch_mode": "auto_share" if req_is_share else "normal",
                "status": "pending",
                "sourceMode": data.get("sourceMode") or ("schedule" if data.get("mode") == "schedule" else "auto"),
                "pendingRequestId": req_id,
                "driver_id": None,
                "driver_name": None,
                "driver_phone": None,
                "vehicle_model": None,
                "vehicle_number": None,
                "payment_methods": ["cash", "upi"],
                "payment_status": "pending",
                "verification_pin": None,
                "eligible_driver_ids": [driver_id],
                "notified_driver_ids": [driver_id],
                "rejected_driver_ids": [],
                "dispatch_batch_size": 1,
                "dispatch_timeout_ms": 300000,
                "dispatch_total_candidates": 1,
                "dispatch_round": 1,
                "search_status": "searching_nearby_drivers",
                "createdAt": fb_firestore.SERVER_TIMESTAMP,
            }

            @fb_firestore.transactional
            def claim_tx(tx):
                snap = pending_ref.get(transaction=tx)
                if not snap.exists:
                    return False
                curr = snap.to_dict() or {}
                if curr.get("status") != "pending" or curr.get("lockedByDriverId"):
                    return False
                if driver_id in (curr.get("rejected_driver_ids") or []):
                    return False
                
                update_fields = {
                    "status": "dispatching",
                    "rideId": ride_ref.id,
                    "lockedByDriverId": driver_id,
                    "dispatchLockedAt": fb_firestore.SERVER_TIMESTAMP,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                }
                if curr.get("mode") == "schedule":
                    update_fields["mode"] = "auto"
                    update_fields["sourceMode"] = "schedule"
                    
                tx.update(pending_ref, update_fields)
                tx.set(ride_ref, ride_data)
                return True

            try:
                claimed = claim_tx(db.transaction())
            except Exception as e:
                claimed = False

            if not claimed:
                continue  # Another worker claimed it; gracefully evaluate next candidate

            _log_demand_event(db, "pending_matched_auto", {
                "requestId": req_id,
                "rideId": ride_ref.id,
                "passengerId": passenger_id,
                "driverId": driver_id,
                "distanceKm": distance_km,
            })
            _send_passenger_push_and_inapp(
                db,
                passenger_id,
                "Driver Found!",
                f"We found a driver for your ride to {drop.get('name', 'Destination')}.",
                {"url": f"{APP_BASE_URL}/services", "type": "pending_matched_auto", "requestId": req_id, "rideId": ride_ref.id}
            )
            _send_driver_push_notification(
                db,
                driver_id,
                "New Ride Request!",
                f"Passenger: {data.get('passengerName', 'Rider')} - Pickup: {pickup.get('name', 'Pickup')}",
                {
                    "type": "NEW_PASSENGER_AVAILABLE",
                    "rideId": ride_ref.id,
                    "passengerName": str(data.get("passengerName") or "Rider"),
                    "pickupLocation": str(pickup.get("name") or "Pickup"),
                    "estimatedEarning": str(round(fare_amount)),
                    "url": f"{APP_BASE_URL}/driver-service?rideId={ride_ref.id}&from=push"
                }
            )
            return req_id

        elif mode == "notify_only":
            if data.get("lastNotifiedAt"):
                continue
            # Never dispatch to individual driver; only notify passenger
            doc.reference.update({
                "lastNotifiedAt": fb_firestore.SERVER_TIMESTAMP,
                "updatedAt": fb_firestore.SERVER_TIMESTAMP,
            })
            _log_demand_event(db, "pending_matched_notify", {
                "requestId": req_id,
                "passengerId": passenger_id,
                "driverId": driver_id,
                "distanceKm": distance_km,
            })
            _send_passenger_push_and_inapp(
                db,
                passenger_id,
                "Driver Available Nearby",
                f"A driver is now available near {pickup.get('name', 'your location')}. Tap to book your ride.",
                {
                    "url": f"{APP_BASE_URL}/services?restorePending={req_id}",
                    "type": "pending_driver_available",
                    "requestId": req_id,
                }
            )

    return None




def activate_due_scheduled_requests(db) -> int:
    """Evaluates due scheduled requests starting after their activatesAt time."""
    now = datetime.now(timezone.utc)
    try:
        docs = list(
            db.collection("pendingRideRequests")
            .where("status", "==", "pending")
            .where("mode", "==", "schedule")
            .limit(50)
            .stream()
        )
    except Exception:
        return 0

    evaluated_count = 0
    for doc in docs:
        data = doc.to_dict() or {}
        activates_at = data.get("activatesAt")
        if not activates_at:
            continue
        act_time = _to_utc_datetime(activates_at)
        if not act_time:
            continue

        # Send a one-time pre-activation reminder 15 minutes before the scheduled ride starts
        seconds_until = (act_time - now).total_seconds()
        if 0 < seconds_until <= 900 and not data.get("reminderSentAt"):
            p_id = str(data.get("passengerId") or "").strip()
            if p_id:
                mins_left = max(1, int(round(seconds_until / 60.0)))
                try:
                    _send_passenger_push_and_inapp(
                        db,
                        p_id,
                        "Scheduled Ride Starting Soon",
                        f"Your scheduled ride will start searching for drivers in about {mins_left} min. Keep the app ready!",
                        {
                            "url": f"{APP_BASE_URL}/services",
                            "type": "scheduled_ride_reminder",
                            "requestId": doc.id,
                            "tag": f"liphtup-sched-reminder-{doc.id}",
                        },
                    )
                    doc.reference.set(
                        {"reminderSentAt": fb_firestore.SERVER_TIMESTAMP},
                        merge=True,
                    )
                except Exception:
                    pass
            continue

        if now >= act_time:
            evaluated_count += 1
            try:
                p_pickup = data.get("pickup") or {}
                p_drop = data.get("drop") or {}
                DispatchPoolManager.sync_passenger_wpp(
                    db=db,
                    passenger_id=str(data.get("passengerId") or ""),
                    pickup=p_pickup,
                    drop=p_drop,
                    fare=float(data.get("fare") or 0.0),
                    vehicle_type=str(data.get("vehicleType") or "auto"),
                    wants_share=str(data.get("rideType") or "") == "share",
                    seats=1,
                    mode="auto",
                    pending_request_id=doc.id,
                )
            except Exception:
                pass
            # Check if 10 minutes pass after scheduled time with no driver match
            if now >= (act_time + timedelta(minutes=10)) and not data.get("scheduleTimedOut"):
                doc.reference.update({
                    "scheduleTimedOut": True,
                    "updatedAt": fb_firestore.SERVER_TIMESTAMP,
                })
                _send_passenger_push_and_inapp(
                    db,
                    str(data.get("passengerId") or ""),
                    "Scheduled Ride Update",
                    "No driver found within 10 minutes of your scheduled time. Tap to update scheduled time by 15 minutes or cancel.",
                    {"url": f"{APP_BASE_URL}/services", "type": "schedule_timeout_prompt", "requestId": doc.id}
                )

    if evaluated_count > 0:
        try:
            run_dispatch(db)
        except Exception as exc:
            print(f"Scheduled activation driver sweep error: {exc}")

    return evaluated_count


@router.post("/pending-request/{request_id}/reschedule-15min")
def reschedule_pending_request_15min(
    request_id: str,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Extends scheduled activatesAt time by 15 minutes for a pending scheduled ride request."""
    uid = str(user.get("uid") or "").strip()
    clean_id = request_id.strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    db = fb_firestore.client(get_admin_app())
    doc_ref = db.collection("pendingRideRequests").document(clean_id)
    doc_snap = doc_ref.get()
    if not doc_snap.exists:
        return {"ok": True, "status": "already_cancelled", "message": "Pending request not found."}

    data = doc_snap.to_dict() or {}
    if data.get("passengerId") != uid and data.get("passenger_id") != uid:
        raise ApiError("Only the passenger can update this scheduled request.", 403)

    now = datetime.now(timezone.utc)
    curr_activates = data.get("activatesAt")
    curr_dt = _to_utc_datetime(curr_activates) if curr_activates else now
    if not curr_dt or curr_dt < now:
        curr_dt = now

    new_activates_dt = curr_dt + timedelta(minutes=15)
    new_expires_dt = max(now + timedelta(seconds=PENDING_REQUEST_DEFAULT_TTL_SECONDS), new_activates_dt + timedelta(hours=2))

    doc_ref.update({
        "activatesAt": new_activates_dt,
        "expiresAt": new_expires_dt,
        "scheduleTimedOut": False,
        "lastNotifiedAt": None,
        "updatedAt": fb_firestore.SERVER_TIMESTAMP,
    })
    try:
        db.collection("dispatchScheduled").document(clean_id).update({
            "activatesAt": new_activates_dt,
            "expiresAt": new_expires_dt,
            "scheduleTimedOut": False,
            "released_to_wpp": False,
            "status": "pending",
            "updated_at": now.timestamp(),
        })
    except Exception:
        pass

    _log_demand_event(db, "pending_rescheduled_15min", {"requestId": clean_id, "passengerId": uid})
    return {
        "ok": True,
        "requestId": clean_id,
        "status": "pending",
        "newActivatesAt": new_activates_dt.isoformat(),
    }


@router.post("/scheduled/activate-due")
def activate_scheduled_due_endpoint(
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Background trigger to activate scheduled requests due within 10 minutes and run sweeper."""
    db = fb_firestore.client(get_admin_app())
    count = activate_due_scheduled_requests(db)
    try:
        from ..dispatch.sweeper import run_dispatch_sweeper
        run_dispatch_sweeper(db)
    except Exception as exc:
        print(f"Scheduled activate-due sweeper pass skipped: {exc}")
    return {"ok": True, "activatedCount": count}


@router.get("/cron/activate-scheduled")
@router.get("/scheduled/activate-due-cron")
def cron_activate_scheduled(request: Request) -> dict[str, Any]:
    """Cron endpoint called periodically (e.g. Vercel Cron) to promote scheduled rides and run sweeper."""
    cron_secret = os.getenv("CRON_SECRET", "").strip()
    auth_header = request.headers.get("authorization") or request.headers.get("Authorization") or ""
    x_cron_header = request.headers.get("x-cron-secret") or request.headers.get("X-Cron-Secret") or ""
    
    if cron_secret:
        valid_auth = (auth_header == f"Bearer {cron_secret}") or (x_cron_header == cron_secret)
        if not valid_auth:
            raise ApiError("Unauthorized cron request.", 401)
            
    db = fb_firestore.client(get_admin_app())
    count = activate_due_scheduled_requests(db)
    
    # Trigger matching for active searching drivers against promoted schedule requests
    if count > 0:
        try:
            searching_drivers = list(db.collection("driverPresence").where("driverAvailability", "==", "searching").limit(20).stream())
            for doc in searching_drivers:
                d_data = doc.to_dict() or {}
                driver_uid = doc.id
                d_profile = db.collection("users").document(driver_uid).get().to_dict() or {}
                d_loc = d_data.get("driverLocation") or d_profile.get("driverLocation")
                if driver_uid and d_loc:
                    _dispatch_with_fallback(db, driver_uid, d_profile, d_loc)
        except Exception as exc:
            print(f"Cron matching sweep skipped: {exc}")

    try:
        from ..dispatch.sweeper import run_dispatch_sweeper
        run_dispatch_sweeper(db)
    except Exception as exc:
        print(f"Cron sweeper pass skipped: {exc}")

    return {"ok": True, "activatedCount": count}


@router.get("/driver/nearby-demand")
def get_driver_nearby_demand(
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Return non-PII two-tier aggregate demand counts (Waiting Now & Scheduled Soon) for online drivers."""
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authenticated user identity is missing.", 401)

    db = fb_firestore.client(get_admin_app())
    profile = db.collection("users").document(uid).get().to_dict() or {}
    _require_approved_driver(profile, "Only approved drivers can view demand.")

    driver_loc = profile.get("driverLocation") or profile.get("location")
    if not driver_loc or "lat" not in driver_loc or "lng" not in driver_loc:
        return {
            "ok": True,
            "waitingCount": 0,
            "scheduledSoonCount": 0,
            "scheduledWindowLabel": "",
            "roughArea": ""
        }

    d_lat = float(driver_loc["lat"])
    d_lng = float(driver_loc["lng"])
    driver_type = _driver_type(profile)

    now = datetime.now(timezone.utc)
    next_hour = now + timedelta(hours=1)

    # Perform activation sweep on due scheduled requests
    activate_due_scheduled_requests(db)

    pending_docs = list(
        db.collection("pendingRideRequests")
        .where("status", "==", "pending")
        .limit(50)
        .stream()
    )

    waiting_count = 0
    scheduled_soon_count = 0
    rough_area = ""
    for doc in pending_docs:
        data = doc.to_dict() or {}
        mode = str(data.get("mode") or "notify_only").strip().lower()
        expires_at = data.get("expiresAt")
        if expires_at:
            exp_time = (
                expires_at
                if isinstance(expires_at, datetime)
                else (datetime.fromtimestamp(expires_at.timestamp(), tz=timezone.utc) if hasattr(expires_at, "timestamp") else None)
            )
            if exp_time and now > exp_time:
                continue

        pickup = data.get("pickup") or {}
        p_lat = pickup.get("lat")
        p_lng = pickup.get("lng")
        if p_lat is None or p_lng is None:
            continue

        req_vehicle = str(data.get("vehicleType") or "").strip().lower()
        if req_vehicle and req_vehicle != "any" and req_vehicle != driver_type:
            continue

        dist_km = _haversine_km(d_lat, d_lng, float(p_lat), float(p_lng))
        if dist_km <= 10.0:
            if mode == "schedule":
                activates_at = data.get("activatesAt")
                act_time = None
                if activates_at:
                    if isinstance(activates_at, datetime):
                        act_time = activates_at
                    else:
                        try:
                            act_time = datetime.fromisoformat(str(activates_at).replace("Z", "+00:00"))
                        except Exception:
                            act_time = None
                if act_time and now <= act_time <= next_hour:
                    scheduled_soon_count += 1
            else:
                waiting_count += 1
                if not rough_area:
                    rough_area = str(pickup.get("name") or "your area")

    # Build human-friendly scheduled time window label
    window_start = now.strftime("%I:%M %p").lstrip("0")
    window_end = next_hour.strftime("%I:%M %p").lstrip("0")
    scheduled_window_label = f"between {window_start} – {window_end}"

    return {
        "ok": True,
        "waitingCount": waiting_count,
        "scheduledSoonCount": scheduled_soon_count,
        "scheduledWindowLabel": scheduled_window_label,
        "roughArea": rough_area
    }


@router.post("/log-demand-event")
def log_client_demand_event(
    body: DemandEventBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Client event logger for search timeout, radius expansion, etc. (Feature 4.6)."""
    uid = str(user.get("uid") or "").strip()
    db = fb_firestore.client(get_admin_app())
    _log_demand_event(db, body.eventType, {
        "userId": uid or "anonymous",
        "pickupLat": body.pickupLat,
        "pickupLng": body.pickupLng,
        "vehicleType": body.vehicleType,
        "metadata": body.metadata or {},
    })
    return {"ok": True}


# ---------------------------------------------------------------------------
# Ride Feedback (Feature: Passenger Feedback System)
# ---------------------------------------------------------------------------

VALID_EXPERIENCES = {"poor", "decent", "good", "loved"}
MAX_FEEDBACK_REASONS = 3
MAX_REASON_LENGTH = 80

VALID_REASONS: dict[str, set[str]] = {
    "poor": {
        "driver_was_late", "driver_misbehaved", "driver_was_rude",
        "unsafe_driving", "vehicle_issue", "bad_app_experience",
        "app_glitches", "payment_issue", "booking_problem", "other",
    },
    "decent": {
        "driver_was_late", "long_waiting_time", "vehicle_could_be_better",
        "app_experience_could_improve", "booking_was_confusing",
        "payment_issue", "route_destination_issue", "other",
    },
    "good": {
        "friendly_driver", "smooth_ride", "quick_pickup", "easy_booking",
        "good_vehicle", "good_app_experience", "fair_price", "easy_payment",
    },
    "loved": {
        "excellent_driver", "very_smooth_ride", "quick_pickup",
        "great_vehicle", "easy_booking", "great_app_experience",
        "fair_price", "would_ride_again",
    },
}


class RideFeedbackBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    experience: str = Field(..., description="One of: poor, decent, good, loved")
    reasons: list[str] = Field(default_factory=list, description="Up to 3 secondary reason keys")


@router.post("/{ride_id}/feedback")
def submit_ride_feedback(
    ride_id: str,
    body: RideFeedbackBody,
    user: dict[str, Any] = Depends(current_user),
) -> dict[str, Any]:
    """Submit ride-level passenger feedback for a completed ride.

    Feedback is stored as a nested ``feedback`` object on the ride document
    (``rides/{rideId}.feedback``).  This is NOT a driver rating — no driver
    profile is modified.

    Rules:
    - Ride must be in status ``completed``.
    - Caller must be the ride's ``passenger_id``.
    - Exactly one ``experience`` value must be supplied.
    - Up to ``MAX_FEEDBACK_REASONS`` secondary ``reasons`` may be supplied.
    - Reasons must be valid keys for the chosen experience level.
    - A ride can only receive one feedback record — re-submission returns 409.
    """
    uid = str(user.get("uid") or "").strip()
    if not uid:
        raise ApiError("Authentication is required.", 401)

    experience = str(body.experience or "").strip().lower()
    if experience not in VALID_EXPERIENCES:
        raise ApiError(
            f"experience must be one of: {', '.join(sorted(VALID_EXPERIENCES))}.", 400
        )

    # Validate reasons
    reasons: list[str] = []
    seen: set[str] = set()
    valid_for_exp = VALID_REASONS[experience]
    for r in (body.reasons or []):
        key = str(r or "").strip().lower()[:MAX_REASON_LENGTH]
        if not key:
            continue
        if key not in valid_for_exp:
            raise ApiError(f"reason '{key}' is not valid for experience '{experience}'.", 400)
        if key in seen:
            continue
        seen.add(key)
        reasons.append(key)
        if len(reasons) >= MAX_FEEDBACK_REASONS:
            break

    clean_ride_id = str(ride_id or "").strip()
    if not clean_ride_id:
        raise ApiError("ride_id is required.", 400)

    db = fb_firestore.client(get_admin_app())
    ride_ref = db.collection("rides").document(clean_ride_id)

    try:
        snapshot = ride_ref.get()
        if not snapshot.exists:
            raise ApiError("Ride not found.", 404)

        ride = snapshot.to_dict() or {}

        # Authorisation: caller must be the passenger
        passenger_uid = str(ride.get("passenger_id") or ride.get("passengerId") or "")
        if passenger_uid != uid:
            raise ApiError("You are not authorised to submit feedback for this ride.", 403)

        # State guard: ride must be completed
        if ride.get("status") != "completed":
            raise ApiError("Feedback can only be submitted for completed rides.", 409)

        # Duplicate prevention
        existing_feedback = ride.get("feedback") or {}
        if existing_feedback.get("submitted") is True:
            raise ApiError("Feedback has already been submitted for this ride.", 409)

        # Store feedback as nested field on the ride document
        feedback_payload: dict[str, Any] = {
            "submitted": True,
            "submittedAt": fb_firestore.SERVER_TIMESTAMP,
            "experience": experience,
            "reasons": reasons,
            "passengerId": uid,
            "driverId": str(ride.get("driver_id") or ride.get("driverId") or ""),
            "rideId": clean_ride_id,
        }

        ride_ref.update({"feedback": feedback_payload})

        try:
            from ..services.db import record_ride_audit
            record_ride_audit(
                db,
                clean_ride_id,
                action="feedback_submitted",
                actor_id=uid,
                actor_role="passenger",
                details={"experience": experience, "reasons": reasons},
            )
        except Exception:
            pass

        return {"ok": True, "rideId": clean_ride_id}

    except ApiError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ApiError("Could not submit feedback. Please try again.", 503)


v1_driver_router = APIRouter(prefix="/v1/driver", tags=["v1_driver"])
v1_driver_router.add_api_route("/location-update", update_driver_location, methods=["POST"])

