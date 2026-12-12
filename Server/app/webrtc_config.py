"""ICE configuration for an authorized session; never accepts client destinations."""

import base64
import hashlib
import hmac
import time

from app.e2ee import LEASE_SECONDS, PROTOCOL


def ice_configuration(settings, session_id: str, *, timestamp: int | None = None):
    servers = [server.model_dump(exclude_none=True) for server in settings.webrtc_ice_servers]
    if settings.webrtc_turn_urls:
        expires = (int(time.time()) if timestamp is None else timestamp) + settings.webrtc_turn_ttl_seconds
        username = f"{expires}:{session_id}"
        credential = base64.b64encode(
            hmac.digest(settings.webrtc_turn_secret.encode("utf-8"), username.encode("ascii"), hashlib.sha1)
        ).decode("ascii")
        servers.append({"urls": settings.webrtc_turn_urls, "username": username, "credential": credential})
    return {
        "protocol": PROTOCOL,
        "iceServers": servers,
        "iceTransportPolicy": settings.webrtc_ice_transport_policy,
        "leaseSeconds": LEASE_SECONDS,
    }
