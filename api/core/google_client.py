"""
Shared Google Maps helpers. Direct port of `www/api/_google.js`.
"""
from __future__ import annotations

import asyncio
from typing import Any, Optional
from urllib.parse import urlparse

import httpx

from .config import get_env
from .errors import ApiError

_TIMEOUT = httpx.Timeout(12.0, connect=6.0)
_TRANSIENT_STATUS_CODES = {502, 503, 504}


def get_google_config() -> dict[str, str]:
    server_key = get_env("GOOGLE_MAPS_SERVER_KEY") or get_env("GOOGLE_MAPS_API_KEY") or get_env("GOOGLE_MAPS_BROWSER_KEY")
    browser_key = get_env("GOOGLE_MAPS_BROWSER_KEY") or get_env("GOOGLE_MAPS_API_KEY") or get_env("GOOGLE_MAPS_SERVER_KEY")
    return {
        "browserKey": browser_key,
        "serverKey": server_key,
    }


def require_server_key() -> str:
    server_key = get_google_config()["serverKey"]
    if not server_key:
        raise ApiError("Missing GOOGLE_MAPS_SERVER_KEY.", 500)
    return server_key


async def fetch_json(
    url: str,
    method: str = "GET",
    headers: Optional[dict[str, str]] = None,
    json_body: Optional[dict[str, Any]] = None,
    retries: int = 1,
) -> dict[str, Any]:
    """Fetch a Google response with 1 transient-timeout retry without exposing keys."""
    request_headers = {"Accept": "application/json", **(headers or {})}
    host = urlparse(url).netloc or "maps.googleapis.com"
    last_exc: Optional[Exception] = None

    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        for attempt in range(retries + 1):
            try:
                response = await client.request(
                    method, url, headers=request_headers, json=json_body
                )
            except (httpx.ConnectTimeout, httpx.ReadTimeout, httpx.ConnectError, httpx.PoolTimeout) as exc:
                last_exc = exc
                if attempt < retries:
                    await asyncio.sleep(0.4 * (attempt + 1))
                    continue
                detail = str(exc).strip() or f"{type(exc).__name__} reaching {host} after {retries + 1} attempts"
                raise httpx.TimeoutException(detail) from exc

            if response.status_code in _TRANSIENT_STATUS_CODES and attempt < retries:
                await asyncio.sleep(0.4 * (attempt + 1))
                continue

            try:
                data = response.json()
            except ValueError:
                data = {}

            if response.is_error:
                raise ApiError(f"Google provider request failed (HTTP {response.status_code}).", 502)

            return data

    if last_exc:
        raise last_exc
    raise ApiError("Google provider request failed.", 502)


def number_or_null(value: Any) -> Optional[float]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN check
        return None
    return number
