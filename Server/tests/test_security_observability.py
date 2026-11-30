"""Security counters bound their labels and count each enforcement once."""

from contextlib import ExitStack
from datetime import timedelta

import pytest
from fastapi import HTTPException, WebSocket
from prometheus_client import generate_latest
from sqlalchemy import select
from starlette.websockets import WebSocketDisconnect

from app.account_service import AccountService
from app.auth_service import AuthenticationError
from app.metrics import Metrics
from app.models import MfaChallenge, User
from app.rate_limiting import rate_limit
from app.security import hash_secret
from app.timeutils import utc_now
from app.websocket_limits import allow_upgrade
from tests.conftest import device_proof, register_device


def value(metrics, name, **labels):
    return metrics.registry.get_sample_value(name, labels)


def test_security_metric_labels_are_bounded_and_contain_no_identity():
    metrics = Metrics()
    for sensitive in ("192.0.2.5", "private-owner", "private@example.com"):
        metrics.record_rate_limit(sensitive)
        metrics.record_login_protection(sensitive)
        metrics.record_security_notification(sensitive)
    metrics.record_login_protection("lock_ip")
    metrics.record_security_notification("queued")
    metrics.record_rate_limit("pair-device")
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="other") == 3
    assert (
        value(metrics, "mydesk_login_protection_events_total", event_type="other") == 3
    )
    assert value(metrics, "mydesk_security_notifications_total", outcome="other") == 3
    assert (
        value(metrics, "mydesk_login_protection_events_total", event_type="lock_ip")
        == 1
    )
    assert value(metrics, "mydesk_security_notifications_total", outcome="queued") == 1
    assert (
        value(metrics, "mydesk_rate_limit_rejections_total", scope="pair-device") == 1
    )
    exported = generate_latest(metrics.registry).decode()
    assert all(
        private not in exported
        for private in ("192.0.2.5", "private-owner", "private@example.com")
    )


def test_disabled_security_metrics_do_not_record_events():
    metrics = Metrics(enabled=False)
    metrics.record_rate_limit("login")
    metrics.record_login_protection("lock_username")
    metrics.record_security_notification("queued")
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="login") is None
    assert (
        value(
            metrics, "mydesk_login_protection_events_total", event_type="lock_username"
        )
        is None
    )
    assert (
        value(metrics, "mydesk_security_notifications_total", outcome="queued") is None
    )


def test_http_shared_429_is_counted_once_and_other_429_is_observed(client):
    client.app.state.settings.rate_limit_enabled = True

    @client.app.get("/test/security-budget", dependencies=[rate_limit("login", 1, 60)])
    def limited():
        return {"ok": True}

    @client.app.get("/test/custom-429")
    def custom():
        raise HTTPException(429, "Try later")

    assert client.get("/test/security-budget").status_code == 200
    assert client.get("/test/security-budget").status_code == 429
    metrics = client.app.state.metrics
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="login") == 1
    assert (
        value(metrics, "mydesk_rate_limit_rejections_total", scope="http-other") is None
    )
    assert client.get("/test/custom-429").status_code == 429
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="http-other") == 1


def test_endpoint_429_after_successful_budget_is_still_counted(client):
    client.app.state.settings.rate_limit_enabled = True

    @client.app.get("/test/security-retry", dependencies=[rate_limit("refresh", 3, 60)])
    def retry():
        raise HTTPException(429, "Application retry", headers={"Retry-After": "30"})

    response = client.get("/test/security-retry")
    assert response.status_code == 429
    assert response.headers["x-ratelimit-limit"] == "3"
    metrics = client.app.state.metrics
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="refresh") is None
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="http-other") == 1


def test_websocket_shared_and_local_limits_are_counted_once(client):
    settings = client.app.state.settings
    settings.rate_limit_enabled = True
    settings.rate_limit_ws_upgrade = 1

    @client.app.websocket("/test/security-upgrade")
    async def shared(socket: WebSocket):
        if await allow_upgrade(socket):
            await socket.accept()
            await socket.send_json({"ok": True})
            await socket.close()

    @client.app.websocket("/test/security-local")
    async def local(socket: WebSocket):
        await socket.accept()
        await socket.close(code=4429, reason="control_rate_limit")

    with client.websocket_connect("/test/security-upgrade") as socket:
        assert socket.receive_json() == {"ok": True}
    with client.websocket_connect("/test/security-upgrade") as socket:
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == 4429
    with client.websocket_connect("/test/security-local") as socket:
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == 4429
    metrics = client.app.state.metrics
    assert value(metrics, "mydesk_rate_limit_rejections_total", scope="ws-upgrade") == 1
    assert (
        value(metrics, "mydesk_rate_limit_rejections_total", scope="ws-local-control")
        == 1
    )
    assert (
        value(metrics, "mydesk_rate_limit_rejections_total", scope="ws-other") is None
    )


def test_device_password_proof_failures_are_counted(client, auth_headers, owner_token):
    paired = register_device(client, auth_headers)
    with ExitStack() as stack:
        peer = stack.enter_context(
            client.websocket_connect(
                "/device/ws?device_id=" + paired["device_id"],
                headers={"Authorization": "Bearer " + paired["device_token"]},
            )
        )
        console = stack.enter_context(
            client.websocket_connect(
                "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
            )
        )
        peer.receive_json()
        console.receive_json()
        console.send_json(
            {
                "type": "session_challenge_request",
                "deviceId": paired["device_id"],
                "clientNonce": "a" * 64,
            }
        )
        challenge = console.receive_json()
        console.send_json(device_proof(challenge, "incorrect-password"))
        assert console.receive_json()["code"] == "AUTH_FAILED"
        assert (
            value(
                client.app.state.metrics,
                "auth_failures_total",
                auth_type="device_password",
            )
            == 1
        )


def test_account_password_change_uses_the_shared_app_verification_gate(
    client, auth_headers
):
    gate = client.app.state.login_verification_gate
    with ExitStack() as slots:
        for _ in range(client.app.state.settings.login_max_concurrent_verifications):
            slots.enter_context(gate.acquire())
        response = client.post(
            "/api/auth/password-change",
            headers=auth_headers,
            json={
                "password": "Quercia!Viola7Sentiero",
                "new_password": "Violet!Harbor7Lantern",
            },
        )
    assert response.status_code == 503
    assert response.headers["retry-after"] == "1"
    assert (
        value(
            client.app.state.metrics,
            "mydesk_login_protection_events_total",
            event_type="saturated",
        )
        == 1
    )


def test_mfa_route_records_persistent_factor_lockout_metric(
    client, auth_headers, monkeypatch
):
    def reject_factor(self, user, code, recovery_code=None):
        raise AuthenticationError("Secondo fattore non valido o gia' utilizzato")

    monkeypatch.setattr(AccountService, "factor", reject_factor)
    challenge_token = "test-mfa-metrics-challenge"
    with client.app.state.SessionLocal.begin() as db:
        user = db.scalar(select(User).where(User.username == "admin"))
        user.totp_secret = "unused-because-factor-verifier-is-replaced"
        db.add(
            MfaChallenge(
                id="test-mfa-metrics-challenge-id",
                user_id=user.id,
                token_hash=hash_secret(challenge_token),
                expires_at=utc_now() + timedelta(minutes=5),
            )
        )
    for _ in range(client.app.state.settings.max_login_attempts):
        response = client.post(
            "/api/auth/mfa/verify",
            json={"challenge_token": challenge_token, "code": "000000"},
        )
        assert response.status_code == 401
    assert (
        value(
            client.app.state.metrics,
            "mydesk_login_protection_events_total",
            event_type="lock_username",
        )
        == 1
    )
    with client.app.state.SessionLocal() as db:
        user = db.scalar(select(User).where(User.username == "admin"))
        assert user.locked_until is not None
