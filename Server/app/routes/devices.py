from __future__ import annotations

import hmac
import secrets
from datetime import UTC, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.account_service import decrypt, encrypt
from app.audit import write_audit
from app.auth_service import AuthService
from app.dependencies import get_current_user, get_db
from app.models import Device, RemoteSession, User
from app.rate_limiting import enforce_limit, rate_limit
from app.security import hash_secret
from app.timeutils import iso_utc, utc_now
from app.wake_protocol import WAKE_TTL_SECONDS, new_key, sign_message

router = APIRouter(prefix="/api/devices", tags=["devices"])


def serialize_device(device: Device) -> dict:
    return {
        "id": device.id,
        "name": device.name,
        "status": device.status,
        "capabilities": device.capabilities_json or {},
        "created_at": iso_utc(device.created_at),
        "last_seen_at": iso_utc(device.last_seen_at),
        "revoked_at": iso_utc(device.revoked_at),
        "connection_mode": device.connection_mode,
        "wake_configured": bool(device.wake_key_encrypted),
    }


def visible_devices(db: Session, owner_id: str) -> list[dict]:
    devices = db.scalars(
        select(Device)
        .where(Device.owner_id == owner_id, Device.deleted_at.is_(None))
        .order_by(Device.created_at)
    )
    return [serialize_device(device) for device in devices]


async def publish_device(request, device):
    manager = request.app.state.ws_manager
    if device.deleted_at is not None:
        message = {"type": "device_deleted", "deviceId": device.id}
    else:
        message = {"type": "device_changed", "device": serialize_device(device)}
    for connection in list(manager.console_connections.values()):
        if connection.owner_id == device.owner_id and connection.watch_devices:
            await manager.send_to_console(connection.connection_id, message)


class AgentConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_mode: Literal["persistent", "on_demand"]


def _removal_digest(request: Request, device_id: str, token_hash: str) -> str:
    # Separate from every login credential. Only the removal check uses this value.
    key = request.app.state.settings.secret_key.encode()
    message = f"rp-device-removal-v1:{device_id}:{token_hash}".encode()
    return hmac.digest(key, message, "sha256").hex()


@router.post(
    "/{device_id}/removal-status",
    dependencies=[rate_limit("device-removal-status", 30, 60)],
)
def confirm_device_removal(
    device_id: str,
    request: Request,
    response: Response,
    db: Annotated[Session, Depends(get_db)],
):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    device = db.get(Device, device_id)
    if (
        scheme.lower() != "bearer"
        or not token
        or device is None
        or device.deleted_at is None
        or not device.removal_digest
        or not secrets.compare_digest(
            device.removal_digest,
            _removal_digest(request, device_id, hash_secret(token)),
        )
    ):
        # Revoked, unknown and mismatched devices all give the same answer.
        raise HTTPException(
            404, "Rimozione non confermata", headers={"Cache-Control": "no-store"}
        )
    response.headers["Cache-Control"] = "no-store"
    return {"device_id": device_id, "status": "deleted"}


@router.put(
    "/{device_id}/agent-configuration",
    dependencies=[rate_limit("agent-config-ip", 30, 60)],
)
async def configure_agent(
    device_id: str,
    payload: AgentConfiguration,
    request: Request,
    response: Response,
    db: Annotated[Session, Depends(get_db)],
):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    device = db.get(Device, device_id)
    if (
        device is None
        or device.revoked_at is not None
        or scheme.lower() != "bearer"
        or not secrets.compare_digest(device.token_hash, hash_secret(token))
    ):
        raise HTTPException(401, "Token dispositivo non valido")
    enforce_limit(
        request.app, "agent-config-device", device.id, 10, 60, request=request
    )
    settings = request.app.state.settings
    if not settings.encryption_key:
        raise HTTPException(503, "Configurare MYDESK_ENCRYPTION_KEY per l’attivazione")
    # Lock before provisioning so a concurrent delete cannot restore a wake key.
    changed = db.execute(
        update(Device)
        .where(Device.id == device.id, Device.revoked_at.is_(None))
        .values(connection_mode=payload.connection_mode)
    )
    if changed.rowcount != 1:
        raise HTTPException(401, "Token dispositivo non valido")
    db.refresh(device)
    if device.wake_key_encrypted is None:
        device.wake_key_encrypted = encrypt(settings, new_key())
    key = decrypt(settings, device.wake_key_encrypted)
    write_audit(
        db,
        "agent_configured",
        owner_id=device.owner_id,
        device_id=device.id,
        payload={"connection_mode": device.connection_mode},
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    await publish_device(request, device)
    return {
        "connection_mode": device.connection_mode,
        "wake_key": key,
        "wake_protocol": "RPW1",
    }


@router.post(
    "/{device_id}/wake-message",
    dependencies=[rate_limit("wake-message", 10, 60, per_user=True)],
)
def create_wake_message(
    device_id: str,
    request: Request,
    response: Response,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    device = db.get(Device, device_id)
    if device is None or device.owner_id != user.id or device.revoked_at is not None:
        raise HTTPException(404, "Device non trovato")
    if not device.wake_key_encrypted:
        raise HTTPException(409, "Configurare l’attivazione nell’app Android")
    if not request.app.state.settings.encryption_key:
        raise HTTPException(503, "Cifratura attivazione non configurata")
    enforce_limit(request.app, "wake-message-device", device.id, 3, 60, request=request)
    expires = (utc_now() + timedelta(seconds=WAKE_TTL_SECONDS)).replace(microsecond=0)
    message = sign_message(
        device.id,
        int(expires.replace(tzinfo=UTC).timestamp()),
        decrypt(request.app.state.settings, device.wake_key_encrypted),
    )
    write_audit(db, "wake_message_created", owner_id=user.id, device_id=device.id)
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return {"message": message, "expires_at": iso_utc(expires)}


@router.get("", dependencies=[rate_limit("devices", 30, 60, per_user=True)])
def list_devices(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    return {"devices": visible_devices(db, user.id)}


@router.post(
    "/{device_id}/revoke",
    dependencies=[rate_limit("revoke-device", 10, 3600, per_user=True)],
)
async def revoke_device(
    device_id: str,
    request: Request,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    return await _retire_device(device_id, request, user, db, delete=False)


@router.delete(
    "/{device_id}",
    dependencies=[rate_limit("delete-device", 10, 3600, per_user=True)],
)
async def delete_device(
    device_id: str,
    request: Request,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    return await _retire_device(device_id, request, user, db, delete=True)


async def _retire_device(
    device_id: str, request: Request, user: User, db: Session, *, delete: bool
):
    # Use the same lock order as session start, including on SQLite.
    AuthService(db, request.app.state.settings)._lock_user(user.id)
    device = db.scalar(
        select(Device)
        .where(Device.id == device_id, Device.owner_id == user.id)
        .with_for_update()
    )
    if device is None or (device.deleted_at is not None and not delete):
        raise HTTPException(404, "Device non trovato")
    deleted = {"device_id": device.id, "deleted": True}
    if device.deleted_at is not None:
        return deleted
    if device.revoked_at is not None and not delete:
        return {"device": serialize_device(device)}

    now = utc_now()
    reason = "device_deleted" if delete else "device_revoked"
    if device.revoked_at is None:
        device.revoked_at = now
        device.status = "revoked"
        write_audit(db, "device_revoked", owner_id=user.id, device_id=device.id)
    if delete:
        # Retain the foreign key for historical sessions. Non-null credential
        # columns get empty values that cannot represent valid credentials.
        device.deleted_at = now
        device.name = "Dispositivo eliminato"
        device.removal_digest = _removal_digest(request, device.id, device.token_hash)
        device.token_hash = ""
        device.access_auth_salt = ""
        device.access_auth_iterations = 0
        device.access_auth_stored_key = ""
        device.access_auth_server_key = ""
        device.wake_key_encrypted = None
        device.connection_mode = "persistent"
        device.capabilities_json = None
        device.last_seen_at = None
        write_audit(db, "device_deleted", owner_id=user.id, device_id=device.id)

    active_sessions = db.scalars(
        select(RemoteSession)
        .where(RemoteSession.device_id == device.id)
        .where(RemoteSession.status == "in_session")
    ).all()
    for session in active_sessions:
        session.status = "ended"
        session.ended_at = now
        session.end_reason = reason

    db.commit()

    manager = request.app.state.ws_manager
    for session in active_sessions:
        manager.unbind_session(session.id)
    for session in active_sessions:
        await manager.send_to_console(
            session.console_connection_id,
            {
                "type": "session_end",
                "sessionId": session.id,
                "reason": reason,
            },
        )
    await manager.disconnect_device_if_present(device.id, code=4003)
    await publish_device(request, device)

    return deleted if delete else {"device": serialize_device(device)}


class RenameDevice(BaseModel):
    name: str = Field(min_length=1, max_length=200)

    @field_validator("name", mode="before")
    @classmethod
    def clean(cls, value):
        return value.strip() if isinstance(value, str) else value


@router.patch(
    "/{device_id}", dependencies=[rate_limit("rename-device", 30, 60, per_user=True)]
)
def rename_device(
    device_id: str,
    payload: RenameDevice,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    changed = db.execute(
        update(Device)
        .where(
            Device.id == device_id,
            Device.owner_id == user.id,
            Device.revoked_at.is_(None),
        )
        .values(name=payload.name)
    )
    if changed.rowcount != 1:
        raise HTTPException(404, "Device non trovato")
    device = db.get(Device, device_id)
    write_audit(
        db,
        "device_renamed",
        owner_id=user.id,
        device_id=device.id,
        payload={"name": device.name},
    )
    db.commit()
    return {"device": serialize_device(device)}
