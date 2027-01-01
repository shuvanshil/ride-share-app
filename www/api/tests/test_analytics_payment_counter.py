"""Tests for accepted payment collection counter and enhanced admin analytics."""
from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import patch

from api.core.payment_counter import (
    get_daily_payment_collections,
    get_payment_collection_summary,
    record_accepted_payment,
)
from api.core.service_day import get_ist_now
from api.routers import admin
from api.tests.test_admin_live_and_pools import MockFirestoreClient


def test_payment_counter_dedupes_and_tracks_sources() -> None:
    db = MockFirestoreClient()
    today_key = get_ist_now().strftime("%Y-%m-%d")

    assert record_accepted_payment(
        db,
        event_key="batch_b1_f1",
        amount_paise=15000,
        source="submission",
        driver_id="drv_1",
        reference_id="b1",
        date_key=today_key,
    ) is True

    # Duplicate retry with same event_key must NOT double-count
    assert record_accepted_payment(
        db,
        event_key="batch_b1_f1",
        amount_paise=15000,
        source="submission",
        driver_id="drv_1",
        reference_id="b1",
        date_key=today_key,
    ) is False

    # Manual payment record counted separately
    assert record_accepted_payment(
        db,
        event_key="manual_m1",
        amount_inr=200.5,
        source="manual",
        driver_id="drv_2",
        reference_id="m1",
        date_key=today_key,
    ) is True

    # Zero amount skipped
    assert record_accepted_payment(
        db,
        event_key="zero_1",
        amount_inr=0,
        source="submission",
        date_key=today_key,
    ) is False

    summary = get_payment_collection_summary(db)
    assert summary["totalCollectedAmount"] == 350.5
    assert summary["submissionCollectedAmount"] == 150.0
    assert summary["manualCollectedAmount"] == 200.5
    assert summary["totalAcceptedCount"] == 2
    assert summary["submissionCount"] == 1
    assert summary["manualCount"] == 1

    daily = get_daily_payment_collections(db, [today_key])
    assert daily[today_key]["totalAmount"] == 350.5
    assert daily[today_key]["submissionAmount"] == 150.0
    assert daily[today_key]["manualAmount"] == 200.5


@patch("api.routers.admin._db")
def test_rides_daily_analytics_enhanced_fields(mock_db_fn) -> None:
    db = MockFirestoreClient()
    mock_db_fn.return_value = db

    now_utc = datetime.now(timezone.utc)
    today_ist_key = get_ist_now().strftime("%Y-%m-%d")

    # Seed accepted payment counter only (unverified/rejected payments must NOT be counted)
    record_accepted_payment(
        db,
        event_key="sub_ok_1",
        amount_inr=140.0,
        source="submission",
        driver_id="drv_1",
        date_key=today_ist_key,
    )
    record_accepted_payment(
        db,
        event_key="manual_ok_1",
        amount_inr=60.0,
        source="manual",
        driver_id="drv_2",
        date_key=today_ist_key,
    )
    # Pending and declined records in driverPayments must NOT be included
    db.collection("driverPayments").document("p_pending").set({
        "status": "submitted",
        "amount": 999.0,
        "driverId": "drv_1",
    })
    db.collection("driverPayments").document("p_declined").set({
        "status": "declined",
        "amount": 888.0,
        "driverId": "drv_2",
    })

    # Seed rides covering vehicle types (only auto & bike/scooty), coupon, wallet, cancel reasons
    db.collection("rides").document("r1").set({
        "id": "r1",
        "status": "completed",
        "fare": 120.0,
        "estimated_distance_km": 4.2,
        "vehicle_type": "auto",
        "rideType": "share",
        "couponApplied": {"code": "WELCOME20", "discountPaise": 2000},
        "walletPaidAmountPaise": 1500,
        "createdAt": now_utc,
    })
    db.collection("rides").document("r2").set({
        "id": "r2",
        "status": "cancelled_by_passenger",
        "cancellationReason": "switched_to_pending_request",
        "vehicle_type": "scooty",
        "rideType": "single",
        "createdAt": now_utc,
    })

    # Seed users for gender analytics
    db.collection("users").document("pax_1").set({"role": "passenger", "gender": "Male"})
    db.collection("users").document("pax_2").set({"role": "passenger", "gender": "Female"})
    db.collection("users").document("pax_3").set({"role": "passenger", "gender": "Others"})
    db.collection("users").document("drv_1").set({"role": "driver", "gender": "Male"})
    db.collection("users").document("drv_2").set({"role": "driver", "gender": "Female"})

    admin_user = {"uid": "admin_1", "email": "admin@liphtup.in", "admin": True, "adminRole": "admin"}
    res = admin.rides_daily_analytics(days=7, admin_user=admin_user)

    assert res["ok"] is True
    assert res["paymentsSummary"]["periodCollected"] == 200.0
    assert res["paymentsSummary"]["periodSubmissionCollected"] == 140.0
    assert res["paymentsSummary"]["periodManualCollected"] == 60.0
    assert res["paymentsSummary"]["allTimeCollected"] == 200.0
    assert res["summary"]["paymentsCollected"] == 200.0

    # Vehicle split has only auto & bike (no car)
    assert res["vehicleSplit"]["byVehicle"] == {"auto": 1, "bike": 1}
    assert "car" not in res["vehicleSplit"]["byVehicle"]

    # Human-readable cancellation reasons
    top_reasons = res["cancellationBreakdown"]["topReasons"]
    assert top_reasons[0]["reason"] == "Switched to Pending Request"
    assert top_reasons[0]["count"] == 1

    # Gender demographics
    assert res["genderAnalytics"]["passengers"] == {"male": 1, "female": 1, "others": 1, "total": 3}
    assert res["genderAnalytics"]["drivers"] == {"male": 1, "female": 1, "others": 0, "total": 2}

    # Coupon & wallet credit usage
    dw = res["discountsAndWallet"]
    assert dw["couponRidesCount"] == 1
    assert dw["couponDiscountTotal"] == 20.0
    assert dw["walletRidesCount"] == 1
    assert dw["walletCreditUsedTotal"] == 15.0
    assert dw["combinedDiscountTotal"] == 35.0
    assert dw["topCoupons"][0]["code"] == "WELCOME20"
