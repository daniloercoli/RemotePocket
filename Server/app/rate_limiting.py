"""App-scoped limits storage shared by HTTP and WebSocket authentication paths."""

import hashlib
import hmac
import math
import time
from ipaddress import IPv6Address, IPv6Network
from typing import Annotated

from fastapi import Depends, HTTPException, Request, Response
from limits import RateLimitItemPerSecond

from app.dependencies import get_current_user
from app.models import User


def enforce_limit(app, scope, key, amount, seconds, *, request=None, check_only=False):
    if not app.state.settings.rate_limit_enabled:
        return {}
    item = RateLimitItemPerSecond(amount, seconds)
    limiter = app.state.rate_limiter
    try:
        if check_only:
            if limiter.test(item, scope, key):
                return {}
            accepted = False
        else:
            accepted = limiter.hit(item, scope, key)
        reset, remaining = limiter.get_window_stats(item, scope, key)
    except Exception as error:
        raise HTTPException(503, "Rate limit service unavailable") from error
    headers = {
        "X-RateLimit-Limit": str(amount),
        "X-RateLimit-Remaining": str(remaining),
        "X-RateLimit-Reset": str(math.ceil(reset)),
    }
    if not accepted:
        metrics = getattr(app.state, "metrics", None)
        if metrics is not None:
            metrics.record_rate_limit(scope)
        if request is not None:
            request.state.rate_limit_recorded = True
        headers["Retry-After"] = str(max(1, math.ceil(reset - time.time())))
        raise HTTPException(429, "Rate limit exceeded", headers=headers)
    return headers


def recipient_limit(request, email, scope, owner="", *, expose_headers=True):
    settings = request.app.state.settings
    key = hmac.new(
        settings.secret_key.encode(), email.encode(), hashlib.sha256
    ).hexdigest()
    if owner:
        enforce_limit(request.app, scope + "-owner", owner, 3, 3600, request=request)
    if owner or scope == "verification":
        enforce_limit(request.app, scope + "-interval", key, 1, 60, request=request)
    # The recipient budget must be shared across owners and issuance endpoints.
    headers = enforce_limit(request.app, scope, key, 3, 3600, request=request)
    if expose_headers:
        request.state.rate_limit_headers = headers


def registration_source(host: str) -> str:
    """Pool IPv6 privacy addresses within a /64 and normalize mapped IPv4."""
    try:
        address = IPv6Address(host)
    except ValueError:
        return host
    if address.ipv4_mapped:
        return str(address.ipv4_mapped)
    return str(IPv6Network((address, 64), strict=False))


def rate_limit(scope, amount, seconds, *, per_user=False, group_ipv6=False):
    def apply(request, response, key):
        settings = request.app.state.settings
        count = getattr(settings, amount) if isinstance(amount, str) else amount
        window = getattr(settings, seconds) if isinstance(seconds, str) else seconds
        headers = enforce_limit(request.app, scope, key, count, window, request=request)
        request.state.rate_limit_headers = headers
        response.headers.update(headers)

    if per_user:

        def dependency(
            request: Request,
            response: Response,
            user: Annotated[User, Depends(get_current_user)],
        ):
            apply(request, response, user.id)
    else:

        def dependency(request: Request, response: Response):
            host = request.client.host if request.client else "unknown"
            apply(request, response, registration_source(host) if group_ipv6 else host)

    return Depends(dependency)
