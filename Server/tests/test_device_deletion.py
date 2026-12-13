"""Owner-only device removal, including live consoles and retained history."""

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import text
from starlette.websockets import WebSocketDisconnect

from app.database import init_db
from app.models import Device, RemoteSession
from tests.conftest import register_device, request_session


def other_account(client):
    credentials = {"username": "alice", "password": "Violet!Harbor7Lantern"}
    assert client.post("/api/auth/register", json=credentials).status_code == 200
    return client.post("/api/auth/login", json=credentials).json()["access_token"]


def device_socket(client, paired):
    return client.websocket_connect(
        f"/device/ws?device_id={paired['device_id']}",
        headers={"Authorization": "Bearer " + paired["device_token"]},
    )


def console_socket(client, token):
    return client.websocket_connect(
        "/console/ws", subprotocols=["mydesk", "bearer." + token]
    )


def watch(console):
    console.send_json({"type": "device_list_request", "watch": True})
    message = console.receive_json()
    assert message["type"] == "device_list"
    return [device["id"] for device in message["devices"]]


@pytest.mark.parametrize("revoke_first", [False, True])
def test_delete_removes_credentials_and_allows_new_pairing(
    client, auth_headers, revoke_first
):
    paired = register_device(client, auth_headers)
    device_id = paired["device_id"]
    path = f"/api/devices/{device_id}"
    client.app.state.settings.encryption_key = Fernet.generate_key().decode()
    agent = {"Authorization": "Bearer " + paired["device_token"]}
    mode = {"connection_mode": "on_demand"}
    assert (
        client.put(path + "/agent-configuration", headers=agent, json=mode).status_code
        == 200
    )
    assert client.post(path + "/wake-message", headers=auth_headers).status_code == 200
    if revoke_first:
        assert client.post(path + "/revoke", headers=auth_headers).status_code == 200
        listed = client.get("/api/devices", headers=auth_headers).json()["devices"]
        assert listed[0]["revoked_at"]

    for _ in range(2):
        deleted = client.delete(path, headers=auth_headers)
        assert deleted.status_code == 200
        assert deleted.json() == {"device_id": device_id, "deleted": True}

    assert client.get("/api/devices", headers=auth_headers).json()["devices"] == []
    assert client.post(path + "/revoke", headers=auth_headers).status_code == 404
    assert (
        client.patch(path, headers=auth_headers, json={"name": "Old"}).status_code
        == 404
    )
    assert client.post(path + "/wake-message", headers=auth_headers).status_code == 404
    assert (
        client.put(path + "/agent-configuration", headers=agent, json=mode).status_code
        == 401
    )
    with pytest.raises(WebSocketDisconnect) as closed, device_socket(client, paired):
        pytest.fail("Deleted device reconnected")
    assert closed.value.code == 4401

    with client.app.state.SessionLocal() as db:
        device = db.get(Device, device_id)
        assert device.revoked_at and device.deleted_at
        assert device.name == "Dispositivo eliminato"
        assert not device.token_hash and not device.wake_key_encrypted
        assert not device.access_auth_salt and not device.access_auth_iterations
        assert not device.access_auth_stored_key and not device.access_auth_server_key
        assert device.last_seen_at is None and device.capabilities_json is None
    for event_type in ("device_revoked", "device_deleted"):
        events = client.get(
            "/api/activity",
            headers=auth_headers,
            params={"device_id": device_id, "event_type": event_type},
        ).json()["events"]
        assert len(events) == 1
        assert events[0]["device_id"] == device_id

    new = register_device(client, auth_headers)
    assert new["device_id"] != device_id
    listed = client.get("/api/devices", headers=auth_headers).json()["devices"]
    assert [item["id"] for item in listed] == [new["device_id"]]


def test_removal_confirmation_is_bound_to_the_deleted_pairing(client, auth_headers):
    a = register_device(client, auth_headers)
    b = register_device(client, auth_headers)
    path = "/api/devices/" + a["device_id"]
    check = path + "/removal-status"
    agent = {"Authorization": "Bearer " + a["device_token"]}
    another = {"Authorization": "Bearer " + b["device_token"]}
    assert client.post(check, headers=agent).status_code == 404
    assert client.post(path + "/revoke", headers=auth_headers).status_code == 200
    assert client.post(check, headers=agent).status_code == 404
    assert client.delete(path, headers=auth_headers).status_code == 200
    for wrong in ({}, auth_headers, another, {"Authorization": "Basic wrong"}):
        assert client.post(check, headers=wrong).status_code == 404
    for _ in range(2):
        reply = client.post(check, headers=agent)
        assert reply.status_code == 200
        assert reply.headers["Cache-Control"] == "no-store"
        assert reply.json() == {"status": "deleted", "device_id": a["device_id"]}
    with client.app.state.SessionLocal.begin() as db:
        device = db.get(Device, a["device_id"])
        assert device.removal_digest and not device.token_hash
        device.removal_digest = None  # Deleted before receipt support.
    assert client.post(check, headers=agent).status_code == 404


def test_removal_confirmation_limits_repeated_checks(client, auth_headers):
    paired = register_device(client, auth_headers)
    path = "/api/devices/" + paired["device_id"] + "/removal-status"
    client.app.state.settings.rate_limit_enabled = True
    for _ in range(30):
        assert client.post(path).status_code == 404
    blocked = client.post(path)
    assert blocked.status_code == 429 and int(blocked.headers["Retry-After"]) > 0


def test_only_owner_can_delete_device(client, auth_headers):
    paired = register_device(client, auth_headers)
    path = "/api/devices/" + paired["device_id"]
    other = {"Authorization": "Bearer " + other_account(client)}
    assert client.delete(path).status_code == 401
    assert client.delete(path, headers=other).status_code == 404
    assert (
        client.delete("/api/devices/missing", headers=auth_headers).status_code == 404
    )
    assert len(client.get("/api/devices", headers=auth_headers).json()["devices"]) == 1
    assert client.delete(path, headers=auth_headers).status_code == 200
    assert client.delete(path, headers=other).status_code == 404


def test_delete_ends_session_and_updates_only_owner_consoles(
    client, auth_headers, owner_token
):
    paired = register_device(client, auth_headers)
    device_id = paired["device_id"]
    other = other_account(client)
    with (
        device_socket(client, paired) as device,
        console_socket(client, owner_token) as console,
        console_socket(client, owner_token) as observer,
        console_socket(client, other) as unrelated,
    ):
        assert device.receive_json()["type"] == "device_registered"
        for connection in (console, observer, unrelated):
            assert connection.receive_json()["type"] == "console_registered"
        request_session(console, device_id)
        sid = device.receive_json()["sessionId"]
        assert console.receive_json()["type"] == "session_started"
        assert watch(console) == watch(observer) == [device_id]
        assert watch(unrelated) == []
        assert (
            client.delete(f"/api/devices/{device_id}", headers=auth_headers).status_code
            == 200
        )
        assert console.receive_json() == {
            "type": "session_end",
            "sessionId": sid,
            "reason": "device_deleted",
        }
        removed = {"type": "device_deleted", "deviceId": device_id}
        assert console.receive_json() == observer.receive_json() == removed
        assert watch(console) == watch(observer) == watch(unrelated) == []
        with pytest.raises(WebSocketDisconnect) as closed:
            device.receive_json()
        assert closed.value.code == 4003
        assert client.app.state.ws_manager.get_route(sid) is None
    with client.app.state.SessionLocal() as db:
        session = db.get(RemoteSession, sid)
        assert session.device_id == device_id and session.ended_at
        assert session.status == "ended" and session.end_reason == "device_deleted"
        assert db.get(Device, device_id).last_seen_at is None


def test_device_delete_rate_limit_is_per_owner(client, auth_headers):
    path = "/api/devices/" + register_device(client, auth_headers)["device_id"]
    other = {"Authorization": "Bearer " + other_account(client)}
    client.app.state.settings.rate_limit_enabled = True
    for _ in range(10):
        assert client.delete(path, headers=auth_headers).status_code == 200
    blocked = client.delete(path, headers=auth_headers)
    assert blocked.status_code == 429 and int(blocked.headers["Retry-After"]) > 0
    assert client.delete(path, headers=other).status_code == 404


def test_existing_device_survives_additive_upgrade(client, auth_headers):
    paired = register_device(client, auth_headers)
    engine = client.app.state.db_engine
    with engine.begin() as connection:
        connection.execute(text("ALTER TABLE devices DROP COLUMN removal_digest"))
        connection.execute(text("ALTER TABLE devices DROP COLUMN deleted_at"))
    init_db(engine)
    init_db(engine)
    listed = client.get("/api/devices", headers=auth_headers).json()["devices"]
    assert [item["id"] for item in listed] == [paired["device_id"]]
    assert (
        client.delete(
            "/api/devices/" + paired["device_id"], headers=auth_headers
        ).status_code
        == 200
    )
