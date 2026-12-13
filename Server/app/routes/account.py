import io
from typing import Annotated

import qrcode
import qrcode.image.svg
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.account_service import AccountService, normalize_email
from app.android_download import current_download
from app.audit import write_audit
from app.auth_service import AuthenticationError
from app.dependencies import get_current_user, get_db
from app.email_outbox import OutboxFull, enqueue, notification, queue_verification
from app.models import LoginSession, MfaChallenge, User
from app.rate_limiting import enforce_limit, rate_limit, recipient_limit
from app.registration import registration_expired
from app.security import hash_secret, verify_access_token
from app.timeutils import iso_utc, utc_now

router = APIRouter(prefix="/api/auth", tags=["account"])
DB = Annotated[Session, Depends(get_db)]
Owner = Annotated[User, Depends(get_current_user)]


def account_service(request, db):
    return AccountService(
        db,
        request.app.state.settings,
        request.app.state.metrics,
        request.app.state.login_verification_gate,
    )


class EmailRequest(BaseModel):
    email: str = Field(max_length=255)

    @field_validator("email")
    @classmethod
    def normalize(cls, value):
        return normalize_email(value)


class Confirmation(BaseModel):
    password: str = Field(min_length=1, max_length=200)
    code: str | None = Field(default=None, max_length=6, pattern=r"^\d{6}$")
    recovery_code: str | None = Field(default=None, max_length=128)


class EmailChange(EmailRequest, Confirmation):
    pass


class PasswordChange(Confirmation):
    new_password: str = Field(min_length=8, max_length=200)


class TokenRequest(BaseModel):
    token: str = Field(min_length=1, max_length=200)


class FactorRequest(BaseModel):
    code: str | None = Field(default=None, max_length=6, pattern=r"^\d{6}$")
    recovery_code: str | None = Field(default=None, max_length=128)


class ChallengeRequest(FactorRequest):
    challenge_token: str = Field(min_length=1, max_length=200)


def session_id(request):
    token = request.headers["authorization"].split()[1]
    return verify_access_token(token, request.app.state.settings)["sid"]


def execute(db, operation):
    try:
        result = operation()
        db.commit()
        return result
    except AuthenticationError as error:
        db.commit()
        raise HTTPException(401, str(error)) from None
    except (ValueError, IntegrityError) as error:
        db.rollback()
        raise HTTPException(
            400,
            "Operazione non valida"
            if isinstance(error, IntegrityError)
            else str(error),
        ) from None


@router.get("/config")
def config(request: Request, db: DB):
    settings = request.app.state.settings
    download = current_download(request)
    return {
        "android_download": (
            {**download.release.model_dump(), "size_bytes": download.stat.st_size}
            if download
            else None
        ),
        "bootstrap_available": not bool(db.scalar(select(func.count(User.id)))),
        "email_available": settings.email_available,
        "email_verification_required": settings.require_verified_email,
        "unverified_account_ttl_minutes": settings.unverified_account_ttl_minutes,
        "totp_available": bool(settings.encryption_key),
    }


@router.post(
    "/password-change",
    dependencies=[rate_limit("password-change", 5, 3600, per_user=True)],
)
def change_password(payload: PasswordChange, request: Request, db: DB, user: Owner):
    def operation():
        account_service(request, db).change_password(
            user,
            payload.password,
            payload.new_password,
            payload.code,
            payload.recovery_code,
        )
        return {
            "message": "Password aggiornata. Accedi nuovamente su tutti i dispositivi."
        }

    return execute(db, operation)


@router.get(
    "/sessions", dependencies=[rate_limit("login-sessions", 30, 60, per_user=True)]
)
def login_sessions(request: Request, db: DB, user: Owner):
    current = session_id(request)
    sessions = db.scalars(
        select(LoginSession)
        .where(
            LoginSession.user_id == user.id,
            LoginSession.revoked_at.is_(None),
            LoginSession.expires_at > utc_now(),
        )
        .order_by(LoginSession.created_at.desc())
    ).all()
    return {
        "sessions": [
            {
                "id": item.id,
                "current": item.id == current,
                "created_at": iso_utc(item.created_at),
                "expires_at": iso_utc(item.expires_at),
                "user_agent": item.user_agent,
                "ip_address": item.ip_address,
            }
            for item in sessions
        ]
    }


@router.post(
    "/sessions/{login_id}/revoke",
    dependencies=[rate_limit("revoke-login", 10, 60, per_user=True)],
)
def revoke_login(login_id: str, request: Request, db: DB, user: Owner):
    service = account_service(request, db)
    service._lock_user(user.id)
    target = db.scalar(
        select(LoginSession).where(
            LoginSession.id == login_id, LoginSession.user_id == user.id
        )
    )
    if target is None:
        raise HTTPException(404, "Accesso non trovato")
    service.session_manager.revoke_session(target.id, "owner_revoked")
    db.commit()
    return {"message": "Accesso revocato", "current": target.id == session_id(request)}


@router.post(
    "/password-reset-request",
    status_code=202,
    dependencies=[rate_limit("recovery", 3, 3600)],
)
def recovery(payload: EmailRequest, request: Request, db: DB):
    recipient_limit(request, payload.email, "recovery-recipient")
    enqueue(db, request.app.state.settings, "reset", {"email": payload.email})
    db.commit()
    return {"message": "Se l'indirizzo e' idoneo riceverai le istruzioni."}


@router.post("/email-change-request")
def change_email(payload: EmailChange, request: Request, db: DB, user: Owner):
    recipient_limit(request, payload.email, "verification", user.id)

    def operation():
        service = account_service(request, db)
        locked = service.confirm_identity(
            user, payload.password, payload.code, payload.recovery_code
        )
        locked.pending_email = payload.email
        queue_verification(db, service.settings, locked)
        write_audit(db, "email_change_requested", owner_id=user.id)
        return {"message": "Conferma il nuovo indirizzo tramite email."}

    return execute(db, operation)


@router.post(
    "/registration-verification-request",
    status_code=202,
    dependencies=[rate_limit("registration-resend", 3, 3600, group_ipv6=True)],
)
def resend_registration(payload: EmailRequest, request: Request, db: DB):
    settings = request.app.state.settings
    if not settings.require_verified_email or not settings.email_available:
        raise HTTPException(503, "Reinvio della verifica non disponibile.")
    # A request for an unknown address must not consume its future signup quota.
    user_id = db.scalar(
        select(User.id).where(
            User.email == payload.email,
            User.pending_email == payload.email,
            User.email_verified.is_(False),
            User.is_active.is_(True),
        )
    )
    if user_id:
        user = account_service(request, db)._lock_user(user_id)
        if (
            user
            and user.is_active
            and not user.email_verified
            and not registration_expired(user, settings, utc_now())
            and user.email == user.pending_email == payload.email
        ):
            # Only expose IP limits. Address-specific limits or queue state
            # would otherwise disclose whether a registration is pending.
            try:
                recipient_limit(
                    request, payload.email, "verification", expose_headers=False
                )
                queue_verification(db, settings, user)
                db.commit()
            except HTTPException as error:
                db.rollback()
                if error.status_code != 429 and not isinstance(error, OutboxFull):
                    raise
    return {
        "message": "Se l’indirizzo è in attesa di verifica, controlla la posta. Usa il link più recente."
    }


@router.post("/email-verification-request")
def resend(request: Request, db: DB, user: Owner):
    recipient_limit(request, user.pending_email or "", "verification", user.id)

    def operation():
        service = account_service(request, db)
        locked = service._lock_user(user.id)
        queue_verification(db, service.settings, locked)
        return {"message": "Verifica accodata."}

    return execute(db, operation)


@router.post("/email-verify", dependencies=[rate_limit("email-verify", 10, 60)])
def verify_email(payload: TokenRequest, request: Request, db: DB):
    def operation():
        settings = request.app.state.settings
        user, previous = account_service(request, db).verify_email(payload.token)
        for email in set(filter(None, [previous, user.email])):
            notification(
                db,
                settings,
                email,
                "L'indirizzo email del tuo account RemotePocket e' stato confermato o modificato.",
            )
        return {"message": "Email verificata."}

    return execute(db, operation)


@router.post("/mfa/verify", dependencies=[rate_limit("mfa-verify", 5, 60)])
def verify_mfa(payload: ChallengeRequest, request: Request, db: DB):
    challenge = db.scalar(
        select(MfaChallenge).where(
            MfaChallenge.token_hash == hash_secret(payload.challenge_token)
        )
    )
    if challenge:
        enforce_limit(
            request.app, "mfa-account", challenge.user_id, 5, 60, request=request
        )
    from app.routes.auth import request_info

    return execute(
        db,
        lambda: account_service(request, db).verify_challenge(
            payload.challenge_token,
            payload.code,
            payload.recovery_code,
            request_info(request),
        ),
    )


@router.post("/mfa/setup", dependencies=[rate_limit("mfa-setup", 5, 60, per_user=True)])
def setup(payload: Confirmation, request: Request, db: DB, user: Owner):
    def operation():
        secret, uri = account_service(request, db).setup(
            user, session_id(request), payload.password
        )
        image = qrcode.make(uri, image_factory=qrcode.image.svg.SvgPathImage)
        output = io.BytesIO()
        image.save(output)
        return {
            "secret": secret,
            "qr_svg": output.getvalue().decode(),
            "expires_in": 600,
        }

    return execute(db, operation)


@router.post(
    "/mfa/confirm", dependencies=[rate_limit("mfa-confirm", 5, 60, per_user=True)]
)
def confirm(payload: FactorRequest, request: Request, db: DB, user: Owner):
    return execute(
        db,
        lambda: {
            "recovery_codes": account_service(request, db).confirm_setup(
                user, session_id(request), payload.code
            )
        },
    )


def change_mfa(payload, request, db, user, disable):
    service = account_service(request, db)
    user = service.confirm_identity(
        user, payload.password, payload.code, payload.recovery_code
    )
    if not user.totp_secret:
        raise ValueError("TOTP non attiva")
    codes = [] if disable else service.recovery_codes(user)
    if disable:
        from sqlalchemy import delete

        from app.models import RecoveryCode

        user.totp_secret = None
        user.totp_last_step = -1
        db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
    service.revoke_credentials(user)
    write_audit(
        db, "mfa_disabled" if disable else "mfa_recovery_regenerated", owner_id=user.id
    )
    notification(
        db,
        service.settings,
        user.email if user.email_verified else None,
        "Le impostazioni MFA di RemotePocket sono state modificate.",
    )
    return {
        "message": "Accedi nuovamente.",
        **({} if disable else {"recovery_codes": codes}),
    }


@router.post(
    "/mfa/disable", dependencies=[rate_limit("mfa-change", 5, 60, per_user=True)]
)
def disable(payload: Confirmation, request: Request, db: DB, user: Owner):
    return execute(db, lambda: change_mfa(payload, request, db, user, True))


@router.post(
    "/mfa/recovery-codes/regenerate",
    dependencies=[rate_limit("mfa-change", 5, 60, per_user=True)],
)
def regenerate(payload: Confirmation, request: Request, db: DB, user: Owner):
    return execute(db, lambda: change_mfa(payload, request, db, user, False))
