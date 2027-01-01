"""
FastAPI application entrypoint.
"""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

# Ensure project root and api package are on sys.path for Vercel Serverless
_API_DIR = Path(__file__).resolve().parent
_ROOT_DIR = _API_DIR.parent
if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))
if str(_API_DIR) not in sys.path:
    sys.path.insert(0, str(_API_DIR))

from fastapi import FastAPI, Header, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.base import BaseHTTPMiddleware

from .core.errors import ApiError
from .routers import (
    account,
    admin,
    admin_coupons,
    admin_wallet,
    auth,
    coupons,
    google,
    notify,
    otp,
    rides,
    share,
    wallet,
    dispatch,
    fees,
)
from .routers import driver_payments

app = FastAPI(title="LiphtUp API", docs_url=None, redoc_url=None, openapi_url=None)

# --- Aggressive CORS Middleware ---
class ForceCORSMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        # Handle OPTIONS preflight manually
        if request.method == "OPTIONS":
            response = JSONResponse(content={"ok": True}, status_code=200)
        else:
            try:
                response = await call_next(request)
            except ApiError as ae:
                response = JSONResponse(
                    status_code=ae.status_code,
                    content=ae.to_payload()
                )
            except Exception as e:
                import traceback
                traceback.print_exc()
                response = JSONResponse(
                    status_code=500,
                    content={"error": "Internal server error"}
                )

        # Inject CORS headers into EVERY response
        response.headers["Access-Control-Allow-Origin"] = "*"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, Accept, X-Requested-With"
        response.headers["Access-Control-Max-Age"] = "86400"
        response.headers["Access-Control-Expose-Headers"] = "*"
        return response

app.add_middleware(ForceCORSMiddleware)

# Redundant standard middleware as fallback
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.exception_handler(ApiError)
async def api_error_handler(_request: Request, exc: ApiError) -> JSONResponse:
    headers = {"Access-Control-Allow-Origin": "*"}
    retry_after = exc.extra.get("retryAfter")
    if retry_after is not None:
        headers["Retry-After"] = str(retry_after)
    return JSONResponse(status_code=exc.status_code, content=exc.to_payload(), headers=headers)

@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
    first = exc.errors()[0] if exc.errors() else {}
    field = ".".join(str(p) for p in first.get("loc", []) if p != "body")
    message = f"Invalid request: {field} - {first.get('msg')}" if field else "Invalid request."
    return JSONResponse(status_code=400, content={"error": message}, headers={"Access-Control-Allow-Origin": "*"})

@app.exception_handler(StarletteHTTPException)
async def http_error_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
    detail = exc.detail if isinstance(exc.detail, str) else "Request failed"
    headers = {"Access-Control-Allow-Origin": "*"}
    if exc.headers:
        headers.update(exc.headers)
    return JSONResponse(status_code=exc.status_code, content={"error": detail}, headers=headers)

@app.exception_handler(Exception)
async def unhandled_error_handler(_request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse(
        status_code=500,
        content={"error": "Internal server error"},
        headers={"Access-Control-Allow-Origin": "*"}
    )

app.include_router(google.router, prefix="/api")
app.include_router(google.router)
app.include_router(otp.router, prefix="/api")
app.include_router(otp.router)
app.include_router(account.router, prefix="/api")
app.include_router(account.router)
app.include_router(driver_payments.router, prefix="/api")
app.include_router(driver_payments.router)
app.include_router(driver_payments.admin_router, prefix="/api")
app.include_router(driver_payments.admin_router)
app.include_router(fees.router, prefix="/api")
app.include_router(fees.router)
app.include_router(fees.admin_router, prefix="/api")
app.include_router(fees.admin_router)
app.include_router(notify.router, prefix="/api")
app.include_router(notify.router)
app.include_router(auth.router, prefix="/api")
app.include_router(auth.router)
app.include_router(rides.router, prefix="/api")
app.include_router(rides.router)
app.include_router(rides.v1_driver_router, prefix="/api")
app.include_router(rides.v1_driver_router)
app.include_router(share.router, prefix="/api")
app.include_router(share.router)
app.include_router(wallet.router, prefix="/api")
app.include_router(wallet.router)
app.include_router(coupons.router, prefix="/api")
app.include_router(coupons.router)
app.include_router(admin_coupons.router, prefix="/api")
app.include_router(admin_coupons.router)
app.include_router(admin_wallet.router, prefix="/api")
app.include_router(admin_wallet.router)
app.include_router(admin.router, prefix="/api")
app.include_router(admin.router)
app.include_router(dispatch.router, prefix="/api")
app.include_router(dispatch.router)

# Continuous background thread for scheduled ride activation & matching sweep
import threading
import time

def _bg_scheduled_ride_sweeper():
    while True:
        try:
            from .core.firebase import get_admin_app
            import firebase_admin.firestore as fb_firestore
            from .routers.rides import activate_due_scheduled_requests
            from .dispatch.sweeper import run_dispatch_sweeper
            db = fb_firestore.client(get_admin_app())
            activate_due_scheduled_requests(db)
            run_dispatch_sweeper(db)
        except Exception as exc:
            try:
                from .core.failures import report_backend_failure
                report_backend_failure(
                    service="background_sweeper",
                    operation="scheduled_ride_activation_sweep",
                    error=exc,
                    severity="LOW",
                    recommended_action="Check Firestore index definitions and scheduled pending requests.",
                )
            except Exception:
                pass
        try:
            from .dispatch.config import SWEEPER_INTERVAL_SEC
            time.sleep(SWEEPER_INTERVAL_SEC)
        except Exception:
            time.sleep(10)

import os

if not os.getenv("VERCEL"):
    _sweeper_thread = threading.Thread(target=_bg_scheduled_ride_sweeper, daemon=True)
    _sweeper_thread.start()

@app.get("/api/notices/active")
@app.get("/notices/active")
def get_public_active_notice(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Public user-facing active notice endpoint.

    `/api/admin/notices/active` remains mounted as a backward-compatible alias
    for older APK versions.
    """
    return admin.get_active_notice_for_client(authorization=authorization)

@app.get("/api/health")
@app.get("/health")
async def health() -> dict[str, Any]:
    return {"ok": True, "version": "share-20261003-v1"}
