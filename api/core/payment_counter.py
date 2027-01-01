"""Internal counter for accepted driver fee payment collections.

Only incremented when a payment submission is accepted/verified by an admin
or when an admin records an offline/manual payment (which is immediately approved).
Pending submissions and rejected/declined payments are never counted.
"""
from __future__ import annotations

import logging
from typing import Any, Optional

from .service_day import get_ist_now

logger = logging.getLogger("payment_counter")

COLLECTION_PAYMENT_COLLECTIONS = "analyticsPaymentCollections"
COLLECTION_PAYMENT_ENTRIES = "analyticsPaymentCollectionEntries"
SUMMARY_DOC_ID = "_summary"


def _safe_int_paise(amount_paise: Optional[int] = None, amount_inr: Optional[float] = None) -> int:
    if amount_paise is not None:
        try:
            return max(0, int(amount_paise))
        except (TypeError, ValueError):
            return 0
    if amount_inr is not None:
        try:
            return max(0, int(round(float(amount_inr) * 100)))
        except (TypeError, ValueError):
            return 0
    return 0


def _read_int(data: dict[str, Any], key: str) -> int:
    try:
        return int(data.get(key) or 0)
    except (TypeError, ValueError):
        return 0


def record_accepted_payment(
    db: Any,
    *,
    event_key: str,
    amount_paise: Optional[int] = None,
    amount_inr: Optional[float] = None,
    source: str = "submission",
    driver_id: Optional[str] = None,
    reference_id: Optional[str] = None,
    date_key: Optional[str] = None,
) -> bool:
    """Increment the accepted payments collection internal counter once per event_key.

    Returns True if counted, False if skipped (zero amount, missing key, or already counted).
    """
    clean_key = str(event_key or "").strip().replace("/", "_")
    if not clean_key:
        return False

    paise = _safe_int_paise(amount_paise=amount_paise, amount_inr=amount_inr)
    if paise <= 0:
        return False

    now_ist = get_ist_now()
    day_key = (date_key or now_ist.strftime("%Y-%m-%d")).strip()
    now_iso = now_ist.isoformat()
    is_manual = str(source or "").strip().lower() == "manual"

    coll = db.collection(COLLECTION_PAYMENT_COLLECTIONS)
    day_ref = coll.document(day_key)
    summary_ref = coll.document(SUMMARY_DOC_ID)
    dedupe_ref = db.collection(COLLECTION_PAYMENT_ENTRIES).document(clean_key)

    try:
        existing_entry = dedupe_ref.get()
        if existing_entry is not None and getattr(existing_entry, "exists", False):
            return False

        entry_payload = {
            "eventKey": clean_key,
            "date": day_key,
            "amountPaise": paise,
            "amount": round(paise / 100.0, 2),
            "source": "manual" if is_manual else "submission",
            "driverId": driver_id,
            "referenceId": reference_id,
            "recordedAt": now_iso,
        }
        dedupe_ref.set(entry_payload)

        # Update daily bucket
        day_snap = day_ref.get()
        day_data = (day_snap.to_dict() or {}) if (day_snap is not None and getattr(day_snap, "exists", False)) else {}

        total_paise = _read_int(day_data, "totalPaise") + paise
        manual_paise = _read_int(day_data, "manualPaise") + (paise if is_manual else 0)
        submission_paise = _read_int(day_data, "submissionPaise") + (0 if is_manual else paise)
        accepted_count = _read_int(day_data, "acceptedCount") + 1
        manual_count = _read_int(day_data, "manualCount") + (1 if is_manual else 0)
        submission_count = _read_int(day_data, "submissionCount") + (0 if is_manual else 1)

        day_ref.set(
            {
                "date": day_key,
                "totalPaise": total_paise,
                "totalAmount": round(total_paise / 100.0, 2),
                "manualPaise": manual_paise,
                "manualAmount": round(manual_paise / 100.0, 2),
                "submissionPaise": submission_paise,
                "submissionAmount": round(submission_paise / 100.0, 2),
                "acceptedCount": accepted_count,
                "manualCount": manual_count,
                "submissionCount": submission_count,
                "updatedAt": now_iso,
            },
            merge=True,
        )

        # Update global summary
        sum_snap = summary_ref.get()
        sum_data = (sum_snap.to_dict() or {}) if (sum_snap is not None and getattr(sum_snap, "exists", False)) else {}

        s_total_paise = _read_int(sum_data, "totalCollectedPaise") + paise
        s_manual_paise = _read_int(sum_data, "manualCollectedPaise") + (paise if is_manual else 0)
        s_sub_paise = _read_int(sum_data, "submissionCollectedPaise") + (0 if is_manual else paise)
        s_count = _read_int(sum_data, "totalAcceptedCount") + 1
        s_manual_count = _read_int(sum_data, "manualCount") + (1 if is_manual else 0)
        s_sub_count = _read_int(sum_data, "submissionCount") + (0 if is_manual else 1)

        summary_ref.set(
            {
                "totalCollectedPaise": s_total_paise,
                "totalCollectedAmount": round(s_total_paise / 100.0, 2),
                "manualCollectedPaise": s_manual_paise,
                "manualCollectedAmount": round(s_manual_paise / 100.0, 2),
                "submissionCollectedPaise": s_sub_paise,
                "submissionCollectedAmount": round(s_sub_paise / 100.0, 2),
                "totalAcceptedCount": s_count,
                "manualCount": s_manual_count,
                "submissionCount": s_sub_count,
                "updatedAt": now_iso,
            },
            merge=True,
        )
        return True
    except Exception as exc:
        logger.warning("Failed to record accepted payment counter (%s): %s", clean_key, exc)
        return False


def get_payment_collection_summary(db: Any) -> dict[str, Any]:
    """Read the cumulative accepted payment collection summary."""
    try:
        snap = db.collection(COLLECTION_PAYMENT_COLLECTIONS).document(SUMMARY_DOC_ID).get()
        data = (snap.to_dict() or {}) if (snap is not None and getattr(snap, "exists", False)) else {}
    except Exception:
        data = {}

    total_paise = _read_int(data, "totalCollectedPaise")
    manual_paise = _read_int(data, "manualCollectedPaise")
    sub_paise = _read_int(data, "submissionCollectedPaise")
    return {
        "totalCollectedPaise": total_paise,
        "totalCollectedAmount": round(total_paise / 100.0, 2),
        "manualCollectedPaise": manual_paise,
        "manualCollectedAmount": round(manual_paise / 100.0, 2),
        "submissionCollectedPaise": sub_paise,
        "submissionCollectedAmount": round(sub_paise / 100.0, 2),
        "totalAcceptedCount": _read_int(data, "totalAcceptedCount"),
        "manualCount": _read_int(data, "manualCount"),
        "submissionCount": _read_int(data, "submissionCount"),
    }


def get_daily_payment_collections(db: Any, date_keys: list[str]) -> dict[str, dict[str, Any]]:
    """Fetch daily accepted payment collection counters for the given YYYY-MM-DD keys."""
    result: dict[str, dict[str, Any]] = {}
    coll = db.collection(COLLECTION_PAYMENT_COLLECTIONS)
    for dk in date_keys:
        try:
            snap = coll.document(dk).get()
            data = (snap.to_dict() or {}) if (snap is not None and getattr(snap, "exists", False)) else {}
        except Exception:
            data = {}
        total_paise = _read_int(data, "totalPaise")
        manual_paise = _read_int(data, "manualPaise")
        sub_paise = _read_int(data, "submissionPaise")
        result[dk] = {
            "totalAmount": round(total_paise / 100.0, 2),
            "manualAmount": round(manual_paise / 100.0, 2),
            "submissionAmount": round(sub_paise / 100.0, 2),
            "acceptedCount": _read_int(data, "acceptedCount"),
            "manualCount": _read_int(data, "manualCount"),
            "submissionCount": _read_int(data, "submissionCount"),
        }
    return result
