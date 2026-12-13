from __future__ import annotations

import json
import struct

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.e2ee import HANDSHAKE_TIMEOUT_SECONDS
from tests.conftest import register_device, request_session


JPEG_BYTES = b"\xff\xd8\x00\xfe\xff\xd9"


def binary_frame(session_id: str, **overrides) -> bytes:
    header = json.dumps(
        {
            "type": "screen_frame",
            "sessionId": session_id,
            "frameId": 1,
            "timestamp": 1,
            "width": 100,
            "height": 200,
            "format": "jpeg",
            "quality": 60,
            **overrides,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    return struct.pack("<I", len(header)) + header + JPEG_BYTES


def test_device_websocket_marks_device_online_and_offline(
    client: TestClient,
    auth_headers: dict[str, str],
):
    device = register_device(client, auth_headers)

    with client.websocket_connect(
        f"/device/ws?device_id={device['device_id']}",
        headers={"Authorization": "Bearer " + device["device_token"]},
    ) as device_ws:
        accepted = device_ws.receive_json()
        assert accepted["type"] == "device_registered"
        assert accepted["status"] == "online"

        devices = client.get("/api/devices", headers=auth_headers).json()["devices"]
        assert devices[0]["status"] == "online"

        device_ws.send_json({"type": "heartbeat"})
        assert device_ws.receive_json()["type"] == "heartbeat_ack"

    devices = client.get("/api/devices", headers=auth_headers).json()["devices"]
    assert devices[0]["status"] == "offline"


@pytest.mark.parametrize(
    "end", ["console", "device", "local_stop", "timeout", "console_lost", "device_lost"]
)
def test_session_status_is_pushed_to_watching_consoles(client, auth_headers, end):
    paired = register_device(client, auth_headers)
    device_id = paired["device_id"]

    def expect_change(ws, status):
        event = ws.receive_json()
        assert event["type"] == "device_changed"
        assert event["device"]["id"] == device_id
        assert event["device"]["status"] == status

    with (
        client.websocket_connect(
            "/device/ws?device_id=" + device_id,
            headers={"Authorization": "Bearer " + paired["device_token"]},
        ) as device,
        client.websocket_connect("/console/ws", headers=auth_headers) as console,
        client.websocket_connect("/console/ws", headers=auth_headers) as observer,
        client.websocket_connect("/console/ws", headers=auth_headers) as legacy,
    ):
        assert device.receive_json()["type"] == "device_registered"
        assert legacy.receive_json()["type"] == "console_registered"
        for ws in (console, observer):
            assert ws.receive_json()["type"] == "console_registered"
            ws.send_json({"type": "device_list_request", "watch": True})
            assert ws.receive_json()["devices"][0]["status"] == "online"

        request_session(console, device_id)
        sid = device.receive_json()["sessionId"]
        assert console.receive_json()["type"] == "session_started"
        for ws in (console, observer):
            expect_change(ws, "in_session")

        if end == "device_lost":
            device.close()
        elif end == "console_lost":
            console.close()
        elif end == "local_stop":
            device.send_json({"type": "device_local_stop", "reason": "local_paused"})
        elif end == "timeout":
            route = client.app.state.ws_manager.get_route(sid)
            route.created_at -= HANDSHAKE_TIMEOUT_SECONDS + 1
        else:
            peer = console if end == "console" else device
            peer.send_json({"type": "session_end", "sessionId": sid})

        status = "offline" if end == "device_lost" else "online"
        if end != "console_lost":
            assert console.receive_json()["type"] == "session_end"
            expect_change(console, status)
        expect_change(observer, status)
        # No duplicate disconnect event, no unsolicited events for older consoles.
        for ws in (observer, legacy):
            ws.send_json({"type": "heartbeat"})
            assert ws.receive_json()["type"] == "heartbeat_ack"


@pytest.mark.parametrize("token_source", ["bootstrap", "login", "refresh"])
def test_password_gate_opens_signaling_but_never_relays_plaintext_controls(
    client: TestClient,
    auth_headers: dict[str, str],
    owner_token: str,
    token_source: str,
):
    if token_source != "bootstrap":
        tokens = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": "Quercia!Viola7Sentiero",
            },
        ).json()
        if token_source == "refresh":
            tokens = client.post(
                "/api/auth/refresh", json={"refresh_token": tokens["refresh_token"]}
            ).json()
        owner_token = tokens["access_token"]
    device = register_device(client, auth_headers)

    with client.websocket_connect(
        f"/device/ws?device_id={device['device_id']}",
        headers={"Authorization": "Bearer " + device["device_token"]},
    ) as device_ws:
        assert device_ws.receive_json()["type"] == "device_registered"

        with client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", f"bearer.{owner_token}"]
        ) as console_ws:
            assert console_ws.receive_json()["type"] == "console_registered"

            request_session(console_ws, device["device_id"], "password-device")

            start_for_device = device_ws.receive_json()
            assert start_for_device["type"] == "session_start"
            session_id = start_for_device["sessionId"]

            started_for_console = console_ws.receive_json()
            assert started_for_console["type"] == "session_started"
            assert started_for_console["sessionId"] == session_id

            console_ws.send_json(
                {
                    "type": "input_tap",
                    "sessionId": session_id,
                    "x": 10,
                    "y": 20,
                    "screenWidth": 100,
                    "screenHeight": 200,
                }
            )
            assert console_ws.receive_json()["code"] == "INVALID_MESSAGE"

            swipe = {
                "type": "input_swipe",
                "sessionId": session_id,
                "from": {"x": 10, "y": 180},
                "to": {"x": 10, "y": 20},
                "durationMs": 450,
            }
            console_ws.send_json(swipe)
            assert console_ws.receive_json()["code"] == "INVALID_MESSAGE"
            quick_settings = {
                "type": "input_global_action",
                "sessionId": session_id,
                "action": "QUICK_SETTINGS",
            }
            console_ws.send_json(quick_settings)
            assert console_ws.receive_json()["code"] == "INVALID_MESSAGE"

            # Acknowledgement must be next: no rejected command reached the agent.
            device_ws.send_json({"type": "heartbeat", "sessionId": session_id})
            assert device_ws.receive_json()["type"] == "heartbeat_ack"

            console_ws.send_json(
                {
                    "type": "session_end",
                    "sessionId": session_id,
                    "reason": "user_closed",
                }
            )
            ended_for_device = device_ws.receive_json()
            assert ended_for_device["type"] == "session_end"
            assert ended_for_device["reason"] == "user_closed"

            assert console_ws.receive_json()["type"] == "session_end"


@pytest.mark.parametrize(
    "payload",
    [
        b"",
        b"invalid frame",
        binary_frame("session"),
    ],
)
def test_every_websocket_binary_payload_closes_legacy_agent(
    client, auth_headers, payload
):
    device = register_device(client, auth_headers)
    with client.websocket_connect(
        f"/device/ws?device_id={device['device_id']}",
        headers={"Authorization": "Bearer " + device["device_token"]},
    ) as device_ws:
        assert device_ws.receive_json()["type"] == "device_registered"
        device_ws.send_bytes(payload)
        with pytest.raises(WebSocketDisconnect) as error:
            device_ws.receive_json()
        assert error.value.code == 4400
        assert error.value.reason == "e2ee_required"


def test_plaintext_frame_rejection_does_not_end_another_devices_session(
    client, auth_headers, owner_token
):
    target = register_device(client, auth_headers)
    other = register_device(client, auth_headers, name="Other device")
    with (
        client.websocket_connect(
            f"/device/ws?device_id={target['device_id']}",
            headers={"Authorization": "Bearer " + target["device_token"]},
        ) as target_ws,
        client.websocket_connect(
            f"/device/ws?device_id={other['device_id']}",
            headers={"Authorization": "Bearer " + other["device_token"]},
        ) as other_ws,
        client.websocket_connect(
            "/console/ws", subprotocols=["mydesk", f"bearer.{owner_token}"]
        ) as console_ws,
    ):
        assert target_ws.receive_json()["type"] == "device_registered"
        assert other_ws.receive_json()["type"] == "device_registered"
        assert console_ws.receive_json()["type"] == "console_registered"
        request_session(console_ws, target["device_id"], "password-device")
        session_id = target_ws.receive_json()["sessionId"]
        assert console_ws.receive_json()["type"] == "session_started"
        other_ws.send_bytes(binary_frame(session_id, frameId=999))
        with pytest.raises(WebSocketDisconnect):
            other_ws.receive_json()

        target_ws.send_json({"type": "heartbeat", "sessionId": session_id})
        assert target_ws.receive_json()["type"] == "heartbeat_ack"
        console_ws.send_json({"type": "session_end", "sessionId": session_id})
        assert target_ws.receive_json()["type"] == "session_end"


def test_screen_frames_require_binary_messages(client, auth_headers):
    device = register_device(client, auth_headers)
    with client.websocket_connect(
        f"/device/ws?device_id={device['device_id']}",
        headers={"Authorization": "Bearer " + device["device_token"]},
    ) as device_ws:
        device_ws.receive_json()
        device_ws.send_json(
            {"type": "screen_frame", "sessionId": "session", "data": "base64"}
        )
        assert device_ws.receive_json()["code"] == "INVALID_MESSAGE"
