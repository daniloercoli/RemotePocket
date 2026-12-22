from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import write_audit
from app.auth_service import AuthService
from app.authentication import authenticate_user
from app.device_auth import DeviceChallenges, verify_proof
from app.e2ee import LEASE_SECONDS, PROTOCOL, VIDEO_PROTOCOL
from app.models import Device, RemoteSession, User
from app.rate_limiting import enforce_limit
from app.routes.devices import publish_device, visible_devices
from app.security import generate_id, hash_secret
from app.timeutils import utc_now
from app.webrtc_config import ice_configuration
from app.websocket_limits import (
    WebSocketRateLimiter,
    allow_control,
    allow_upgrade,
    reject_connection,
)
from app.websocket_validation import parse_control

logger = logging.getLogger(__name__)
router = APIRouter(tags=["websocket"])
AUTH_RECHECK_SECONDS = 1


async def _expire_sessions(db, websocket, *, device_id=None, connection_id=None):
    for route in list(websocket.app.state.ws_manager.session_routes.values()):
        if (device_id is not None and route.device_id != device_id) or (
            connection_id is not None and route.console_connection_id != connection_id
        ):
            continue
        reason = route.expiry_reason()
        if reason:
            await _end_sessions(db, websocket, [route.session_id], reason)


def _authorized_route(db, websocket, session_id, *, device_id=None, connection_id=None):
    manager = websocket.app.state.ws_manager
    route = manager.get_route(session_id)
    if route is None or route.expiry_reason():
        return None
    if (device_id is not None and route.device_id != device_id) or (
        connection_id is not None and route.console_connection_id != connection_id
    ):
        return None
    session = db.get(RemoteSession, session_id, populate_existing=True)
    device = db.get(Device, route.device_id, populate_existing=True)
    agent_socket = manager.device_connections.get(route.device_id)
    console = manager.console_connections.get(route.console_connection_id)
    if (
        session is None
        or session.status != "in_session"
        or session.device_id != route.device_id
        or session.console_connection_id != route.console_connection_id
        or device is None
        or device.revoked_at is not None
        or agent_socket is None
        or getattr(agent_socket.state, "e2ee_protocol", None) != route.protocol
        or console is None
        or session.owner_id != console.owner_id
        or device.owner_id != console.owner_id
        or authenticate_user(
            db, _bearer_token(console.websocket) or "", websocket.app.state.settings
        )
        is None
    ):
        return None
    return route


async def _e2ee_control(db, websocket, message, *, device_id=None, connection_id=None):
    """Route public signaling; the endpoints alone decide whether a signature is trusted."""
    manager = websocket.app.state.ws_manager
    session_id = message["sessionId"]
    route = _authorized_route(
        db, websocket, session_id, device_id=device_id, connection_id=connection_id
    )
    if route is None:
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "sessionId": session_id,
                "code": "SESSION_NOT_AUTHORIZED",
            }
        )
        return
    if message["type"] == "heartbeat":
        now = time.monotonic()
        if device_id is not None:
            route.last_device_heartbeat = now
        else:
            route.last_console_heartbeat = now
        db.get(RemoteSession, session_id).last_heartbeat_at = utc_now()
        db.commit()
        await websocket.send_json(
            {
                "type": "heartbeat_ack",
                "source": "backend",
                "sessionId": session_id,
                "leaseSeconds": LEASE_SECONDS,
            }
        )
        return
    if message["type"] == "e2ee_signal":
        context = (message["browserKeyId"], message["nonce"], message["offerHash"])
        is_offer = device_id is None and message["kind"] == "offer"
        valid = message["deviceId"] == route.device_id and (
            (is_offer and route.offer_context is None)
            or (
                device_id is not None
                and message["kind"] == "answer"
                and route.offer_context == context
                and not route.answer_received
            )
        )
        if valid:
            if is_offer:
                route.offer_context = context
            else:
                route.answer_received = True
            db.rollback()
            delivered = (
                await manager.forward_to_device_by_session(session_id, message)
                if is_offer
                else await manager.forward_to_console_by_session(session_id, message)
            )
            if not delivered:
                await _end_sessions(
                    db, websocket, [session_id], "e2ee_peer_unavailable"
                )
            return
    elif message["type"] == "e2ee_ready" and route.answer_received:
        was_ready = route.ready
        if device_id is not None:
            route.device_ready = True
        else:
            route.console_ready = True
        db.rollback()
        if route.ready and not was_ready:
            ready = {"type": "e2ee_ready", "sessionId": session_id}
            await manager.send_to_device(route.device_id, ready)
            await manager.send_to_console(route.console_connection_id, ready)
        return
    db.rollback()
    await websocket.send_json(
        {"type": "session_error", "sessionId": session_id, "code": "INVALID_E2EE_STATE"}
    )


def _bearer_token(websocket: WebSocket) -> str | None:
    header = websocket.headers.get("authorization")
    if header and header.lower().startswith("bearer "):
        return header.split(" ", 1)[1]
    for protocol in websocket.scope.get("subprotocols", []):
        if protocol.startswith("bearer."):
            return protocol.removeprefix("bearer.")
    return None


def _db(websocket: WebSocket) -> Session:
    return websocket.app.state.SessionLocal()


async def _publish_session_device(websocket: WebSocket, device_id: str) -> None:
    # A peer can disconnect or start another session while notifications await I/O.
    # Read the latest committed state and release the connection before sending.
    with _db(websocket) as db:
        device = db.get(Device, device_id)
    if device is not None:
        await publish_device(websocket, device)


async def _end_sessions(
    db: Session,
    websocket: WebSocket,
    session_ids: list[str],
    reason: str,
    *,
    notify_device: bool = True,
    notify_console: bool = True,
) -> None:
    manager = websocket.app.state.ws_manager
    now = utc_now()
    notifications = []
    changed_devices = set()
    for session_id in session_ids:
        session = db.get(RemoteSession, session_id)
        if session is None or session.status != "in_session":
            continue
        session.status = "ended"
        session.ended_at = now
        session.end_reason = reason
        device = db.get(Device, session.device_id)
        if device and device.revoked_at is None:
            status = "online" if manager.is_device_online(device.id) else "offline"
            # Device disconnects already set and publish offline in _cleanup_device.
            if device.status != status:
                device.status = status
                changed_devices.add(device.id)
        write_audit(
            db,
            "session_closed",
            owner_id=session.owner_id,
            device_id=session.device_id,
            session_id=session.id,
            payload={"reason": reason},
        )
        notifications.append(
            (
                session.device_id,
                session.console_connection_id,
                {
                    "type": "session_end",
                    "sessionId": session.id,
                    "reason": reason,
                },
            )
        )
    # Persist the entire cleanup and release DB locks before a peer can block I/O.
    db.commit()
    for session_id in session_ids:
        if manager.get_route(session_id) is not None:
            manager.unbind_session(session_id)
    for device_id, connection_id, message in notifications:
        if notify_device:
            await manager.send_to_device(device_id, message)
        if notify_console:
            await manager.send_to_console(connection_id, message)
    for device_id in changed_devices:
        await _publish_session_device(websocket, device_id)


@router.websocket("/device/ws")
async def device_ws(websocket: WebSocket):
    origin = websocket.headers.get("origin")
    if origin and origin not in websocket.app.state.settings.allowed_origins_list:
        await websocket.close(code=4403)
        return
    if not await allow_upgrade(websocket):
        return
    # Release the DB connection even when authentication or cleanup fails.
    with _db(websocket) as db:
        await _serve_device(websocket, db)


async def _serve_device(websocket: WebSocket, db: Session):
    manager = websocket.app.state.ws_manager
    device_id = websocket.query_params.get("device_id")
    token = _bearer_token(websocket)
    wake_reported = False
    websocket.state.e2ee_protocol = None
    control_limiter = WebSocketRateLimiter(
        websocket.app.state.settings.rate_limit_ws_control_per_second
    )

    try:
        device = db.get(Device, device_id) if device_id else None
        if device is None or token is None or device.revoked_at is not None:
            logger.warning("Device connection rejected: invalid credentials")
            await websocket.close(code=4401)
            return
        if device.token_hash != hash_secret(token):
            logger.warning("Device connection rejected: invalid token")
            await websocket.close(code=4401)
            return

        if not await manager.connect_device(device.id, websocket):
            # A close before accept becomes HTTP 403 on the wire. Credentials are
            # valid here: convey the transient conflict without invalidating Android.
            await websocket.accept()
            await websocket.close(code=4409, reason="device_already_connected")
            return
        # Revocation may commit while the handshake is awaiting network I/O.
        db.refresh(device)
        if device.revoked_at is not None:
            await websocket.close(code=4401)
            return
        logger.info(f"Device WebSocket accepted: device_id={device_id}")

        device.status = "online"
        device.capabilities_json = {}
        device.last_seen_at = utc_now()
        write_audit(db, "device_online", owner_id=device.owner_id, device_id=device.id)
        db.commit()

        await websocket.send_json(
            {
                "type": "device_registered",
                "deviceId": device.id,
                "status": "online",
                "serverTime": utc_now().isoformat() + "Z",
            }
        )
        await publish_device(websocket, device)

        while True:
            db.rollback()
            try:
                incoming = await asyncio.wait_for(
                    websocket.receive(), timeout=AUTH_RECHECK_SECONDS
                )
            except TimeoutError:
                incoming = None
            if manager.device_connections.get(device_id) is not websocket:
                break
            if incoming is not None and incoming["type"] == "websocket.disconnect":
                raise WebSocketDisconnect(incoming.get("code", 1000))

            if incoming is not None and not await allow_control(
                websocket, "ws-device-control", device_id, control_limiter
            ):
                break
            # Screen contents belong exclusively to the authenticated DTLS channel.
            # Close legacy agents rather than offer a plaintext compatibility path.
            if incoming is not None and incoming.get("bytes") is not None:
                await websocket.close(code=4400, reason="e2ee_required")
                break
            device = db.get(Device, device_id, populate_existing=True)
            if device is None or device.revoked_at is not None:
                await websocket.close(code=4401)
                break
            await _expire_sessions(db, websocket, device_id=device_id)
            if incoming is None:
                continue
            device.last_seen_at = utc_now()
            try:
                message = parse_control(incoming.get("text", ""), device=True)
            except (TypeError, ValueError):
                await websocket.send_json(
                    {
                        "type": "error_event",
                        "code": "INVALID_MESSAGE",
                        "message": "Messaggio JSON non valido",
                    }
                )
                continue
            message_type = message.get("type")
            session_id = message.get("sessionId")
            if session_id:
                route = _authorized_route(
                    db, websocket, session_id, device_id=device.id
                )
                if route is None:
                    await websocket.send_json(
                        {"type": "session_error", "code": "SESSION_NOT_AUTHORIZED"}
                    )
                    continue

            if message_type == "device_local_stop":
                write_audit(
                    db,
                    "device_local_stop",
                    owner_id=device.owner_id,
                    device_id=device.id,
                    payload={"reason": message["reason"]},
                )
                db.commit()
                await _end_sessions(
                    db,
                    websocket,
                    [
                        route.session_id
                        for route in list(manager.session_routes.values())
                        if route.device_id == device.id
                    ],
                    message["reason"],
                )
            elif message_type == "device_hello":
                # Never change the negotiated profile of a live connection.
                if device.status == "in_session":
                    continue
                device.capabilities_json = message.get("capabilities") or {}
                websocket.state.e2ee_protocol = device.capabilities_json.get(
                    "e2eeProtocol"
                )
                if message.get("wake") and not wake_reported:
                    write_audit(
                        db,
                        "device_woken",
                        owner_id=device.owner_id,
                        device_id=device.id,
                        payload=message["wake"],
                    )
                    wake_reported = True
                db.commit()
                await publish_device(websocket, device)
                await websocket.send_json(
                    {
                        "type": "device_registered",
                        "deviceId": device.id,
                        "status": device.status,
                        "serverTime": utc_now().isoformat() + "Z",
                    }
                )
            elif message_type in {"e2ee_signal", "e2ee_ready"} or (
                message_type == "heartbeat" and session_id
            ):
                await _e2ee_control(db, websocket, message, device_id=device.id)
            elif message_type == "heartbeat":
                db.commit()
                await websocket.send_json(
                    {"type": "heartbeat_ack", "source": "backend"}
                )
            elif message_type == "session_error":
                await manager.forward_to_console_by_session(
                    message.get("sessionId"), message
                )
                if message["code"].startswith("E2EE_"):
                    await _end_sessions(
                        db, websocket, [message["sessionId"]], "e2ee_failed"
                    )
            elif message_type == "session_end":
                session = db.get(RemoteSession, message.get("sessionId"))
                if session and session.status == "in_session":
                    logger.info(
                        f"Session end requested by device: session_id={session.id}"
                    )
                    await _end_sessions(
                        db,
                        websocket,
                        [session.id],
                        message.get("reason") or "device_closed",
                        notify_device=False,
                    )
            else:
                await websocket.send_json(
                    {
                        "type": "error_event",
                        "code": "UNKNOWN_MESSAGE",
                        "message": message_type,
                    }
                )
    except WebSocketDisconnect:
        logger.info(f"Device WebSocket disconnected: device_id={device_id}")
    finally:
        connected = device_id and manager.device_connections.get(device_id) is websocket
        if connected:
            await _cleanup_device(db, websocket, device_id, manager)


async def _cleanup_device(db, websocket, device_id, manager):
    ended_session_ids = manager.disconnect_device(device_id)
    if device_id:
        device = db.get(Device, device_id)
        if device and device.revoked_at is None:
            device.status = "offline"
            write_audit(
                db, "device_offline", owner_id=device.owner_id, device_id=device.id
            )
    await _end_sessions(
        db, websocket, ended_session_ids, "device_disconnected", notify_device=False
    )
    if device_id and device:
        await publish_device(websocket, device)


@router.websocket("/console/ws")
async def console_ws(websocket: WebSocket):
    origin = websocket.headers.get("origin")
    if origin and origin not in websocket.app.state.settings.allowed_origins_list:
        await websocket.close(code=4403)
        return
    if not await allow_upgrade(websocket):
        return
    # Cover authentication, handshake, registration and cleanup with one lifetime.
    with _db(websocket) as db:
        await _serve_console(websocket, db)


async def _serve_console(websocket: WebSocket, db: Session):
    manager = websocket.app.state.ws_manager
    challenges = DeviceChallenges(websocket.app.state.settings.max_remote_sessions)
    control_limiter = WebSocketRateLimiter(
        websocket.app.state.settings.rate_limit_ws_control_per_second
    )
    token = _bearer_token(websocket)
    user = authenticate_user(db, token or "", websocket.app.state.settings)

    if user is None:
        logger.warning("Console connection rejected: invalid token")
        await websocket.close(code=4401)
        return

    connection_id = generate_id("console")
    owner_id = user.id
    db.rollback()
    if not manager.reserve_console(connection_id, owner_id):
        await reject_connection(websocket, 4429, "console_connection_limit")
        return
    try:
        await websocket.accept(
            subprotocol="mydesk"
            if "mydesk" in websocket.scope.get("subprotocols", [])
            else None
        )
        logger.info(
            f"Console WebSocket accepted: connection_id={connection_id}, user_id={owner_id}"
        )
        await manager.connect_console(connection_id, owner_id, websocket)
        await websocket.send_json(
            {"type": "console_registered", "connectionId": connection_id}
        )
        while True:
            # End the read transaction so credential revocations are visible on
            # PostgreSQL as well as SQLite, including on idle connections.
            db.rollback()
            try:
                incoming = await asyncio.wait_for(
                    websocket.receive(), timeout=AUTH_RECHECK_SECONDS
                )
            except TimeoutError:
                incoming = None
            if incoming is not None:
                if incoming["type"] == "websocket.disconnect":
                    raise WebSocketDisconnect(incoming.get("code", 1000))
                if not await allow_control(
                    websocket, "ws-console-control", owner_id, control_limiter
                ):
                    break
            # Recheck once per accepted message or idle timeout, after the cheap
            # connection limit so a burst cannot trigger extra database work.
            user = authenticate_user(db, token or "", websocket.app.state.settings)
            if user is None:
                logger.warning(
                    f"Console authentication failed during session: connection_id={connection_id}"
                )
                await websocket.close(code=4401)
                break
            await _expire_sessions(db, websocket, connection_id=connection_id)
            if incoming is None:
                continue
            try:
                message = parse_control(incoming.get("text", ""))
            except (TypeError, ValueError):
                await websocket.send_json(
                    {"type": "error_event", "code": "INVALID_MESSAGE"}
                )
                continue
            message_type = message.get("type")

            if message_type in {"e2ee_signal", "e2ee_ready"} or (
                message_type == "heartbeat" and message.get("sessionId")
            ):
                await _e2ee_control(db, websocket, message, connection_id=connection_id)
            elif message_type == "heartbeat":
                await websocket.send_json(
                    {"type": "heartbeat_ack", "source": "backend"}
                )
            elif message_type == "device_list_request":
                manager.console_connections[connection_id].watch_devices = message.get(
                    "watch", False
                )
                try:
                    enforce_limit(websocket.app, "devices", user.id, 30, 60)
                except HTTPException as error:
                    db.rollback()
                    await websocket.send_json(
                        {
                            "type": "error_event",
                            "code": "RATE_LIMITED"
                            if error.status_code == 429
                            else "SERVICE_UNAVAILABLE",
                            "retryAfter": int(
                                (error.headers or {}).get("Retry-After", "1")
                            ),
                        }
                    )
                    continue
                await websocket.send_json(
                    {
                        "type": "device_list",
                        "devices": visible_devices(db, user.id),
                    }
                )
            elif message_type in {"session_challenge_request", "session_start_request"}:
                logger.debug(f"Session start request: connection_id={connection_id}")
                try:
                    enforce_limit(
                        websocket.app,
                        "session-challenge"
                        if message_type == "session_challenge_request"
                        else "session-start",
                        user.id,
                        5,
                        60,
                    )
                except HTTPException:
                    await websocket.send_json(
                        {
                            "type": "session_error",
                            "deviceId": message.get("deviceId"),
                            "code": "RATE_LIMITED",
                        }
                    )
                    continue
                if message_type == "session_challenge_request":
                    await _handle_session_challenge(
                        db, websocket, user, message, challenges
                    )
                else:
                    await _handle_session_start(
                        db, websocket, user, connection_id, message, challenges
                    )
            elif message_type == "session_end":
                session = db.get(RemoteSession, message.get("sessionId"))
                if (
                    session
                    and session.owner_id == user.id
                    and session.status == "in_session"
                    and session.console_connection_id == connection_id
                ):
                    logger.info(
                        f"Session end requested by console: session_id={session.id}"
                    )
                    await _end_sessions(
                        db,
                        websocket,
                        [session.id],
                        message.get("reason") or "user_closed",
                        notify_console=True,
                    )
            else:
                await websocket.send_json(
                    {
                        "type": "error_event",
                        "code": "UNKNOWN_MESSAGE",
                        "message": message_type,
                    }
                )
    except WebSocketDisconnect:
        logger.info(f"Console WebSocket disconnected: connection_id={connection_id}")
    finally:
        challenges.pending.clear()
        manager.release_console_reservation(connection_id)
        ended_session_ids = (
            manager.disconnect_console(connection_id)
            if connection_id in manager.console_connections
            else []
        )
        await _end_sessions(
            db,
            websocket,
            ended_session_ids,
            "console_disconnected",
            notify_console=False,
        )


async def _handle_session_challenge(db, websocket, user, message, challenges):
    device_id = message["deviceId"]
    device = db.get(Device, device_id)
    if device is None or device.owner_id != user.id or device.revoked_at is not None:
        response = {
            "type": "session_error",
            "deviceId": device_id,
            "code": "DEVICE_NOT_FOUND",
        }
    elif not websocket.app.state.ws_manager.is_device_online(device_id):
        response = {
            "type": "session_error",
            "deviceId": device_id,
            "code": "DEVICE_OFFLINE",
        }
    else:
        challenge = challenges.issue(device, message["clientNonce"])
        response = (
            challenge.response()
            if challenge
            else {
                "type": "session_error",
                "deviceId": device_id,
                "code": "CHALLENGE_LIMIT",
            }
        )
    db.rollback()
    await websocket.send_json(response)


async def _handle_session_start(
    db: Session,
    websocket: WebSocket,
    user: User,
    connection_id: str,
    message: dict[str, Any],
    challenges: DeviceChallenges,
) -> None:
    logger.info(
        f"Handling session start: user_id={user.id}, connection_id={connection_id}"
    )
    manager = websocket.app.state.ws_manager
    device_id = message["deviceId"]
    challenge = challenges.consume(device_id, message["challengeId"])
    # Serialize quota checks and insertion across all connections for this owner.
    # Every branch releases the write lock before awaiting network I/O.
    AuthService(db, websocket.app.state.settings)._lock_user(user.id)
    if (
        authenticate_user(
            db, _bearer_token(websocket) or "", websocket.app.state.settings
        )
        is None
    ):
        db.rollback()
        await websocket.close(code=4401)
        return
    sessions = db.scalars(
        select(RemoteSession.id).where(
            RemoteSession.owner_id == user.id,
            RemoteSession.status == "in_session",
        )
    ).all()
    if len(sessions) >= websocket.app.state.settings.max_remote_sessions:
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device_id,
                "code": "SESSION_LIMIT",
                "message": "Limite sessioni raggiunto",
            }
        )
        return
    device = db.get(Device, device_id)

    if device is None or device.owner_id != user.id or device.revoked_at is not None:
        logger.warning(
            f"Session start rejected: device not found or not authorized, device_id={device_id}"
        )
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device_id,
                "code": "DEVICE_NOT_FOUND",
                "message": "Device non trovato",
            }
        )
        return
    if not manager.is_device_online(device.id):
        logger.warning(f"Session start rejected: device offline, device_id={device_id}")
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device_id,
                "code": "DEVICE_OFFLINE",
                "message": "Device offline",
            }
        )
        return
    agent_socket = manager.device_connections.get(device.id)
    protocol = (
        getattr(agent_socket.state, "e2ee_protocol", None) if agent_socket else None
    )
    if protocol not in (PROTOCOL, VIDEO_PROTOCOL):
        db.rollback()
        await websocket.send_json(
            {"type": "session_error", "deviceId": device.id, "code": "E2EE_REQUIRED"}
        )
        return
    if protocol != (message.get("videoProtocol") or PROTOCOL) or (
        protocol == VIDEO_PROTOCOL
        and (device.capabilities_json or {}).get("mediaProjection") is not True
    ):
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device.id,
                "code": "SCREEN_MODE_MISMATCH",
                "message": "Modalità schermo cambiata o non supportata. Aggiorna la console e riprova.",
            }
        )
        return
    server_proof = (
        verify_proof(
            device.access_auth_stored_key,
            device.access_auth_server_key,
            challenge.transcript,
            message["proof"],
        )
        if challenge
        else None
    )
    if server_proof is None:
        websocket.app.state.metrics.record_auth_failure("device_password")
        write_audit(
            db,
            "session_failed",
            owner_id=user.id,
            device_id=device.id,
            payload={"reason": "auth_failed"},
        )
        db.commit()
        logger.warning(
            f"Session start rejected: invalid device password, device_id={device_id}"
        )
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device.id,
                "code": "AUTH_FAILED",
                "message": "Password device non valida",
            }
        )
        return

    active_session = db.scalar(
        select(RemoteSession)
        .where(RemoteSession.device_id == device.id)
        .where(RemoteSession.status == "in_session")
    )
    if active_session is not None:
        logger.warning(
            f"Session start rejected: session already active, device_id={device_id}"
        )
        db.rollback()
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device_id,
                "code": "SESSION_ALREADY_ACTIVE",
                "message": "Device gia' in sessione",
            }
        )
        return

    session = RemoteSession(
        id=generate_id("sess"),
        device_id=device.id,
        owner_id=user.id,
        status="in_session",
        console_connection_id=connection_id,
        device_connection_id=device.id,
        last_heartbeat_at=utc_now(),
    )
    device.status = "in_session"
    db.add(session)
    write_audit(
        db,
        "session_opened",
        owner_id=user.id,
        device_id=device.id,
        session_id=session.id,
    )
    db.commit()

    manager.bind_session(session.id, device.id, connection_id, protocol=protocol)
    configuration = ice_configuration(websocket.app.state.settings, session.id)
    configuration["protocol"] = protocol
    delivered = await manager.send_to_device(
        device.id,
        {
            "type": "session_start",
            "sessionId": session.id,
            "deviceId": device.id,
            "requestedBy": "owner",
            "e2eeState": "negotiating",
            **configuration,
        },
    )
    if not delivered:
        await _end_sessions(
            db,
            websocket,
            [session.id],
            "device_unavailable",
            notify_device=False,
            notify_console=False,
        )
        await websocket.send_json(
            {
                "type": "session_error",
                "deviceId": device.id,
                "code": "DEVICE_OFFLINE",
                "message": "Device non raggiungibile",
            }
        )
        return
    logger.info(
        f"Session started successfully: session_id={session.id}, device_id={device.id}"
    )
    await websocket.send_json(
        {
            "type": "session_started",
            "sessionId": session.id,
            "deviceId": device.id,
            "status": "in_session",
            "serverProof": server_proof,
            "e2eeState": "negotiating",
            **configuration,
        }
    )
    await _publish_session_device(websocket, device.id)
