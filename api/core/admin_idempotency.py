"""Lightweight idempotency key helper for critical admin mutations.

Uses atomic Firestore document creation (`create()`) under the server-only
`adminIdempotencyKeys` collection so duplicate clicks or network retries
cannot execute the same financial or assignment mutation twice.
"""
from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from typing import Any, Optional

from google.api_core.exceptions import AlreadyExists

from .errors import ApiError

COLLECTION = "adminIdempotencyKeys"


def _doc_id(scope: str, key: str) -> str:
    safe_scope = "".join(ch for ch in str(scope or "op") if ch.isalnum() or ch in ("_", "-"))[:40] or "op"
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]
    return f"{safe_scope}_{digest}"


def claim_idempotency_key(
    db: Any,
    scope: str,
    key: Optional[str],
    admin_uid: str = "",
) -> Optional[dict[str, Any]]:
    """Atomically claim an idempotency key for `scope`.

    Returns:
        - `None` if no key was supplied (backward-compatible no-op).
        - `{"cached": True, "response": ...}` if this key already completed.
        - `{"cached": False, "ref": doc_ref}` if this call owns execution.
    Raises:
        - `ApiError(..., 409)` if an identical request is currently in progress.
    """
    raw_key = str(key or "").strip()
    if not raw_key:
        return None

    doc_ref = db.collection(COLLECTION).document(_doc_id(scope, raw_key))
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        doc_ref.create(
            {
                "scope": scope,
                "key": raw_key[:128],
                "status": "in_progress",
                "adminUid": str(admin_uid or ""),
                "createdAt": now_iso,
            }
        )
        return {"cached": False, "ref": doc_ref}
    except AlreadyExists:
        snap = doc_ref.get()
        data = (snap.to_dict() or {}) if snap.exists else {}
        if data.get("status") == "completed" and isinstance(data.get("response"), dict):
            return {"cached": True, "response": data["response"]}
        raise ApiError("This action is already being processed. Please wait a moment.", 409)
    except Exception:
        # Never block a legitimate admin operation if the idempotency store is unavailable.
        return None


def complete_idempotency_key(claim: Optional[dict[str, Any]], response_payload: dict[str, Any]) -> None:
    if not claim or claim.get("cached"):
        return
    ref = claim.get("ref")
    if ref is None:
        return
    try:
        ref.set(
            {
                "status": "completed",
                "response": response_payload,
                "completedAt": datetime.now(timezone.utc).isoformat(),
            },
            merge=True,
        )
    except Exception:
        pass


def release_idempotency_key(claim: Optional[dict[str, Any]]) -> None:
    if not claim or claim.get("cached"):
        return
    ref = claim.get("ref")
    if ref is None:
        return
    try:
        ref.delete()
    except Exception:
        pass
