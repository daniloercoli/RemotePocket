"""The service authorizes sessions but never transports their plaintext contents."""

import base64
import hashlib
import json
import time

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from starlette.websockets import WebSocketDisconnect

from app.models import Device, RemoteSession
from app.timeutils import utc_now
from app.websocket_validation import parse_control
from tests.conftest import device_proof, register_device, request_session


def public_key():
    raw = (
        ec.generate_private_key(ec.SECP256R1())
        .public_key()
        .public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
    )
    return base64.urlsafe_b64encode(raw).decode().rstrip("="), hashlib.sha256(
        raw
    ).hexdigest()


def offer(session_id, device_id):
    key, fingerprint = public_key()
    sdp = "v=0\r\na=fingerprint:sha-256 public-dtls-fingerprint\r\n"
    return {
        "type": "e2ee_signal",
        "sessionId": session_id,
        "deviceId": device_id,
        "kind": "offer",
        "publicKey": key,
        "browserKeyId": fingerprint,
        "nonce": "ab" * 32,
        "offerHash": hashlib.sha256(sdp.encode()).hexdigest(),
        "sdp": sdp,
        # Only endpoints verify signatures; the service enforces canonical public
        # formats and routing without claiming to authenticate the peer for them.
        "signature": base64.urlsafe_b64encode(bytes(64)).decode().rstrip("="),
    }


def answer(request):
    key, _ = public_key()
    return request | {
        "kind": "answer",
        "publicKey": key,
        "sdp": "v=0\r\na=setup:active\r\n",
    }


@pytest.fixture
def authorized(client, auth_headers, owner_token):
    paired = register_device(client, auth_headers)
    with (
        client.websocket_connect(
            "/device/ws?device_id=" + paired["device_id"],
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
        ) as console,
    ):
        device.receive_json()
        console.receive_json()
        request_session(console, paired["device_id"])
        started = console.receive_json()
        start = device.receive_json()
        for message in (start, started):
            assert message["protocol"] == "rp-e2ee-v1"
            assert message["leaseSeconds"] == 15
            assert message["iceServers"] == []
            assert message["iceTransportPolicy"] == "all"
            assert message["e2eeState"] == "negotiating"
        yield device, console, paired, started["sessionId"]


@pytest.mark.parametrize(
    "kind",
    ["input_tap", "input_swipe", "input_global_action", "input_text", "screen_frame"],
)
def test_plaintext_content_has_no_websocket_control_schema(kind):
    for device in (False, True):
        with pytest.raises(ValueError):
            parse_control(
                json.dumps({"type": kind, "sessionId": "session"}), device=device
            )


def test_local_stop_ends_an_authorized_session_before_e2ee_is_ready(
    client, auth_headers, owner_token
):
    paired = register_device(client, auth_headers)
    with (
        client.websocket_connect(
            "/device/ws?device_id=" + paired["device_id"],
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
        ) as console,
    ):
        device.receive_json()
        console.receive_json()
        request_session(console, paired["device_id"])
        session_id = console.receive_json()["sessionId"]
        device.receive_json()
        device.send_json({"type": "device_local_stop", "reason": "local_paused"})
        assert device.receive_json() == {
            "type": "session_end",
            "sessionId": session_id,
            "reason": "local_paused",
        }
        assert console.receive_json()["reason"] == "local_paused"
        assert client.app.state.ws_manager.get_route(session_id) is None
        with client.app.state.SessionLocal() as db:
            assert db.get(RemoteSession, session_id).status == "ended"


def test_device_revocation_is_rechecked_without_waiting_for_more_device_messages(
    client, auth_headers, owner_token
):
    paired = register_device(client, auth_headers)
    with (
        client.websocket_connect(
            "/device/ws?device_id=" + paired["device_id"],
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
        ) as console,
    ):
        device.receive_json()
        console.receive_json()
        request_session(console, paired["device_id"])
        session_id = console.receive_json()["sessionId"]
        device.receive_json()
        # Simulate another authorized process committing revocation. No device input
        # follows: an independent DTLS connection must not prolong authorization.
        with client.app.state.SessionLocal.begin() as db:
            record = db.get(Device, paired["device_id"])
            record.revoked_at = utc_now()
            record.status = "revoked"
        with pytest.raises(WebSocketDisconnect) as error:
            device.receive_json()
        assert error.value.code == 4401
        assert console.receive_json()["sessionId"] == session_id
        assert client.app.state.ws_manager.get_route(session_id) is None


def test_signed_public_signaling_is_single_exchange_and_ready_requires_both_peers(
    authorized, client, caplog
):
    caplog.set_level("DEBUG")
    device, console, paired, session_id = authorized
    request = offer(session_id, paired["device_id"])
    route = client.app.state.ws_manager.get_route(session_id)
    console.send_json(request)
    assert device.receive_json() == request
    console.send_json(request)
    assert console.receive_json()["code"] == "INVALID_E2EE_STATE"
    response = answer(request)
    device.send_json(response | {"nonce": "cd" * 32})
    assert device.receive_json()["code"] == "INVALID_E2EE_STATE"
    device.send_json(response)
    assert console.receive_json() == response
    device.send_json(response)
    assert device.receive_json()["code"] == "INVALID_E2EE_STATE"
    device.send_json({"type": "e2ee_ready", "sessionId": session_id})
    device.send_json({"type": "heartbeat", "sessionId": session_id})
    ack = device.receive_json()
    assert ack["type"] == "heartbeat_ack" and ack["leaseSeconds"] == 15
    assert ack["sessionId"] == session_id
    assert not route.ready
    console.send_json({"type": "e2ee_ready", "sessionId": session_id})
    ready = {"type": "e2ee_ready", "sessionId": session_id}
    assert device.receive_json() == ready
    assert console.receive_json() == ready
    assert route.ready
    assert request["sdp"] not in caplog.text
    assert response["sdp"] not in caplog.text
    assert request["signature"] not in caplog.text


def test_signaling_is_bound_to_connection_device_and_direction(
    authorized, client, owner_token
):
    device, console, paired, session_id = authorized
    request = offer(session_id, paired["device_id"])
    device.send_json(request)
    assert device.receive_json()["code"] == "INVALID_E2EE_STATE"
    console.send_json(answer(request))
    assert console.receive_json()["code"] == "INVALID_E2EE_STATE"
    console.send_json(request | {"deviceId": "another_device"})
    assert console.receive_json()["code"] == "INVALID_E2EE_STATE"
    console.send_json({"type": "e2ee_ready", "sessionId": session_id})
    assert console.receive_json()["code"] == "INVALID_E2EE_STATE"
    with client.websocket_connect(
        "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
    ) as other:
        other.receive_json()
        other.send_json(request)
        assert other.receive_json()["code"] == "SESSION_NOT_AUTHORIZED"
        other.send_json({"type": "heartbeat", "sessionId": session_id})
        assert other.receive_json()["code"] == "SESSION_NOT_AUTHORIZED"
    console.send_json(request)
    assert device.receive_json() == request


@pytest.mark.parametrize("peer", ["console", "device"])
def test_pending_session_needs_fresh_authorization_from_both_peers(
    authorized, client, peer
):
    device, console, _, session_id = authorized
    route = client.app.state.ws_manager.get_route(session_id)
    setattr(route, "last_" + peer + "_heartbeat", time.monotonic() - 16)
    # Idle polling closes the independent data path, without requiring the stale
    # peer to send another message first.
    assert device.receive_json()["reason"] == "e2ee_authorization_expired"
    assert console.receive_json()["reason"] == "e2ee_authorization_expired"
    with client.app.state.SessionLocal() as db:
        assert db.get(RemoteSession, session_id).status == "ended"


def test_handshake_deadline_is_independent_of_fresh_leases(authorized, client):
    device, console, _, session_id = authorized
    route = client.app.state.ws_manager.get_route(session_id)
    route.created_at = time.monotonic() - 121
    route.last_console_heartbeat = route.last_device_heartbeat = time.monotonic()
    assert device.receive_json()["reason"] == "e2ee_handshake_timeout"
    assert console.receive_json()["reason"] == "e2ee_handshake_timeout"


@pytest.mark.parametrize(
    "code, terminal", [("E2EE_FAILED", True), ("DIAGNOSTIC", False)]
)
def test_e2ee_error_terminates_the_authorized_session(
    authorized, client, code, terminal
):
    device, console, _, session_id = authorized
    error = {
        "type": "session_error",
        "sessionId": session_id,
        "code": code,
        "message": "",
    }
    device.send_json(error)
    assert console.receive_json() == error
    if terminal:
        assert device.receive_json()["reason"] == "e2ee_failed"
        assert console.receive_json()["reason"] == "e2ee_failed"
        assert client.app.state.ws_manager.get_route(session_id) is None
    else:
        device.send_json({"type": "heartbeat", "sessionId": session_id})
        assert device.receive_json()["type"] == "heartbeat_ack"
        assert client.app.state.ws_manager.get_route(session_id) is not None


@pytest.mark.parametrize(
    "agent,projection,browser,accepted",
    [
        ("rp-e2ee-v2", True, False, False),
        ("rp-e2ee-v1", False, True, False),
        ("rp-e2ee-v2", False, True, False),
        ("rp-e2ee-v2", True, True, True),
    ],
)
def test_projection_requires_explicit_agreement_and_android_ready(
    client, auth_headers, owner_token, agent, projection, browser, accepted
):
    paired = register_device(client, auth_headers, e2ee=False)
    device_id = paired["device_id"]
    with (
        client.websocket_connect(
            "/device/ws?device_id=" + device_id,
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
        ) as console,
    ):
        device.receive_json()
        console.receive_json()
        device.send_json(
            {
                "type": "device_hello",
                "capabilities": {"e2eeProtocol": agent, "mediaProjection": projection},
            }
        )
        assert device.receive_json()["type"] == "device_registered"
        console.send_json(
            {
                "type": "session_challenge_request",
                "deviceId": device_id,
                "clientNonce": "cd" * 32,
            }
        )
        proof = device_proof(console.receive_json())
        if browser:
            proof["videoProtocol"] = "rp-e2ee-v2"
        console.send_json(proof)
        result = console.receive_json()
        if not accepted:
            assert result["code"] == "SCREEN_MODE_MISMATCH"
            return
        assert result["protocol"] == device.receive_json()["protocol"] == "rp-e2ee-v2"
        session_id = result["sessionId"]
        request = offer(session_id, device_id)
        console.send_json(request)
        assert device.receive_json() == request
        response = answer(request)
        device.send_json(response)
        assert console.receive_json() == response
        ready = {"type": "e2ee_ready", "sessionId": session_id}
        console.send_json(ready)
        console.send_json({"type": "heartbeat", "sessionId": session_id})
        assert console.receive_json()["type"] == "heartbeat_ack"
        route = client.app.state.ws_manager.get_route(session_id)
        assert not route.ready
        device.send_json(ready)
        assert device.receive_json() == console.receive_json() == ready
        assert route.ready and route.protocol == "rp-e2ee-v2"


def test_persisted_capability_cannot_authorize_a_legacy_socket(
    client, auth_headers, owner_token
):
    paired = register_device(client, auth_headers, e2ee=False)
    with client.app.state.SessionLocal.begin() as db:
        db.get(Device, paired["device_id"]).capabilities_json = {
            "e2eeProtocol": "rp-e2ee-v1"
        }
    with (
        client.websocket_connect(
            "/device/ws?device_id=" + paired["device_id"],
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", "bearer." + owner_token]
        ) as console,
    ):
        device.receive_json()
        console.receive_json()
        request_session(console, paired["device_id"])
        assert console.receive_json()["code"] == "E2EE_REQUIRED"
        device.send_json(
            {"type": "device_hello", "capabilities": {"e2eeProtocol": "rp-e2ee-v1"}}
        )
        assert device.receive_json()["type"] == "device_registered"
        request_session(console, paired["device_id"])
        assert console.receive_json()["type"] == "session_started"
        assert device.receive_json()["type"] == "session_start"


@pytest.mark.parametrize(
    "change",
    [
        {"nonce": "AB" * 32},
        {"signature": "A" * 85 + "B"},
        {"publicKey": "A" * 122},
        {"browserKeyId": "0" * 64},
        {"offerHash": "0" * 64},
        {"sdp": "😀" * 9000},
        {"ciphertext": "unrecognized"},
        {"sessionId": "session\ninjected"},
    ],
)
def test_signaling_rejects_noncanonical_formats_and_unbound_context(change):
    request = offer("session", "device") | change
    with pytest.raises(ValueError):
        parse_control(json.dumps(request, ensure_ascii=False))
