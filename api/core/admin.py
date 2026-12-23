"""
Admin-boundary helpers: who counts as an administrator, and how admin
actions get written to the audit trail.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import Header
from firebase_admin import firestore as fb_firestore

from .auth import verify_firebase_token
from .errors import ApiError
from .firebase import get_admin_app

INVITATION_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"


def generate_invitation_code(length: int = 10) -> str:
    """Generate a cryptographically secure alphanumeric invitation code avoiding ambiguous chars."""
    return "".join(secrets.choice(INVITATION_CODE_ALPHABET) for _ in range(length))


def clean_invitation_code(code: str) -> str:
    """Normalize invitation code by removing hyphens/spaces and converting to uppercase."""
    return "".join(ch for ch in str(code or "").upper() if ch.isalnum())


def hash_invitation_code(code: str) -> str:
    """Compute HMAC-SHA256 digest of normalized invitation code."""
    cleaned = clean_invitation_code(code)
    secret = (
        os.environ.get("ADMIN_INVITATION_SECRET")
        or os.environ.get("ADMIN_BOOTSTRAP_SECRET")
        or "liphtup-invitation-secure-salt-2026"
    )
    return hmac.new(secret.encode("utf-8"), cleaned.encode("utf-8"), hashlib.sha256).hexdigest()



import base64
from cryptography.fernet import Fernet

def _get_encryption_key() -> bytes:
    raw_secret = (
        os.environ.get("ADMIN_INVITATION_SECRET")
        or os.environ.get("ADMIN_BOOTSTRAP_SECRET")
        or "liphtup-invitation-secure-salt-2026-v2"
    ).encode("utf-8")
    derived_32 = hashlib.sha256(raw_secret).digest()
    return base64.urlsafe_b64encode(derived_32)

def generate_invitation_token() -> str:
    """Generate at least 256 bits of cryptographic randomness for invitation token."""
    return secrets.token_urlsafe(32)

def hash_invitation_token(token: str) -> str:
    """Compute HMAC-SHA256 digest of invitation token for safe lookup."""
    raw_secret = (
        os.environ.get("ADMIN_INVITATION_SECRET")
        or os.environ.get("ADMIN_BOOTSTRAP_SECRET")
        or "liphtup-invitation-secure-salt-2026-v2"
    ).encode("utf-8")
    return hmac.new(raw_secret, str(token or "").strip().encode("utf-8"), hashlib.sha256).hexdigest()

def encrypt_invitation_token(token: str) -> str:
    """Encrypt invitation token so Super Admin can reconstruct link while active."""
    fernet = Fernet(_get_encryption_key())
    return fernet.encrypt(str(token).encode("utf-8")).decode("utf-8")

def decrypt_invitation_token(ciphertext: str) -> str:
    """Decrypt stored encrypted token."""
    fernet = Fernet(_get_encryption_key())
    return fernet.decrypt(str(ciphertext).encode("utf-8")).decode("utf-8")

def build_invitation_url(token: str) -> str:
    """Build canonical invitation link using production origin."""
    origin = (
        os.environ.get("PRODUCTION_ORIGIN")
        or os.environ.get("APP_URL")
        or "https://liphtup.in"
    ).rstrip("/")
    return f"{origin}/admin/invitation?token={token}"


def get_user_admin_role(uid: str, email: str = "") -> str:
    """Retrieves the administrative role for a given user from `adminRoles`.
    If no record exists yet for a user with the `admin: true` claim, they are
    automatically bootstrapped as `super_admin` (as all pre-existing admin
    accounts are Super Admins)."""
    try:
        db = fb_firestore.client(get_admin_app())
        ref = db.collection("adminRoles").document(uid)
        snap = ref.get()
        if snap.exists:
            data = snap.to_dict() or {}
            return data.get("role") or "admin"
        
        # Bootstrap pre-existing admin as super_admin
        role = "super_admin"
        ref.set({
            "uid": uid,
            "email": email,
            "role": role,
            "assignedBy": "system",
            "createdAt": fb_firestore.SERVER_TIMESTAMP,
            "updatedAt": fb_firestore.SERVER_TIMESTAMP
        }, merge=True)
        return role
    except ApiError:
        return "super_admin"
    except Exception:
        return "admin"


def require_admin(authorization: Optional[str] = Header(None)) -> dict[str, Any]:
    """FastAPI dependency: verifies the Firebase ID token AND the admin claim.
    Attaches the user's administrative role (super_admin, admin, or manager)."""
    decoded = verify_firebase_token(authorization)
    if decoded.get("admin") is not True:
        raise ApiError("Admin access required.", 403)
    
    uid = decoded.get("uid") or decoded.get("sub") or ""
    email = decoded.get("email") or ""
    role = get_user_admin_role(uid, email)
    decoded["adminRole"] = role
    return decoded


def require_super_admin(authorization: Optional[str] = Header(None)) -> dict[str, Any]:
    """Requires Super Admin role (access to Permissions & role changes)."""
    admin_user = require_admin(authorization)
    if admin_user.get("adminRole") != "super_admin":
        raise ApiError("Super Admin access required for permission management.", 403)
    return admin_user


def require_admin_or_super_admin(authorization: Optional[str] = Header(None)) -> dict[str, Any]:
    """Requires Admin or Super Admin role (blocks Manager from restricted sections)."""
    admin_user = require_admin(authorization)
    if admin_user.get("adminRole") not in {"super_admin", "admin"}:
        raise ApiError("This section is restricted to Admins and Super Admins.", 403)
    return admin_user


def write_audit_log(
    admin_user: dict[str, Any],
    action: str,
    target_type: str,
    target_id: str,
    before: Optional[dict[str, Any]] = None,
    after: Optional[dict[str, Any]] = None,
    notes: str = "",
) -> None:
    """Best-effort audit trail entry."""
    try:
        db = fb_firestore.client(get_admin_app())
        role = admin_user.get("adminRole") or "super_admin"
        db.collection("auditLogs").document().set(
            {
                "adminUid": admin_user.get("uid"),
                "adminEmail": admin_user.get("email") or "",
                "adminRole": role,
                "action": action[:80],
                "targetType": target_type[:40],
                "targetId": str(target_id)[:160],
                "before": _redact(before),
                "after": _redact(after),
                "notes": notes[:500],
                "createdAt": fb_firestore.SERVER_TIMESTAMP,
            }
        )
    except Exception:  # noqa: BLE001
        pass


def _redact(value: Optional[dict[str, Any]]) -> dict[str, Any]:
    """Keep the audit log free of secrets even if a caller passes a raw doc."""
    if not value:
        return {}
    drop = {"password", "pushTokens", "pushTokenDetails", "verification_pin"}
    return {k: v for k, v in value.items() if k not in drop}


def now_utc() -> datetime:
    return datetime.now(timezone.utc)
