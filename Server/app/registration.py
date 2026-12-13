"""Deadlines and bounded maintenance for never-activated public signups."""

from datetime import datetime, timedelta

from sqlalchemy import delete, exists, select, update
from sqlalchemy.orm import Session

from app.audit import write_audit
from app.config import Settings
from app.models import (
    BootstrapLock,
    Device,
    EmailJob,
    EmailVerification,
    LoginAttempt,
    LoginSession,
    MfaChallenge,
    MfaSetup,
    PairingCode,
    PasswordHistory,
    PasswordResetToken,
    RecoveryCode,
    RefreshToken,
    RemoteSession,
    User,
)
from app.timeutils import naive_utc


def registration_deadline(user: User, settings: Settings) -> datetime | None:
    if not user.registration_pending or user.email_verified:
        return None
    return naive_utc(user.created_at) + timedelta(
        minutes=settings.unverified_account_ttl_minutes
    )


def registration_expired(user: User, settings: Settings, now: datetime) -> bool:
    deadline = registration_deadline(user, settings)
    return deadline is not None and deadline <= now


def cleanup_expired_registrations(
    db: Session, settings: Settings, now: datetime
) -> int:
    """Claim one batch in the caller's transaction, serialized with confirmation."""
    if not settings.require_verified_email:
        return 0
    cutoff = now - timedelta(minutes=settings.unverified_account_ttl_minutes)
    expired = (
        User.registration_pending.is_(True),
        User.email_verified.is_(False),
        User.created_at <= cutoff,
        User.last_login_at.is_(None),
        User.is_active.is_(True),
        User.email == User.pending_email,
        User.totp_secret.is_(None),
    )
    # Never cascade through an established account, even if its flag is wrong.
    protected = (
        Device.owner_id,
        PairingCode.owner_id,
        RemoteSession.owner_id,
        LoginSession.user_id,
        RefreshToken.user_id,
        MfaChallenge.user_id,
        MfaSetup.user_id,
        RecoveryCode.user_id,
    )
    candidates = (
        select(User.id)
        .where(*expired, *(~exists().where(ref == User.id) for ref in protected))
        .order_by(User.created_at, User.id)
        .limit(100)
        .with_for_update(skip_locked=True)
    )
    # SQLite ignores FOR UPDATE. Acquire its single writer lock before reading
    # the batch, just as registration does. PostgreSQL uses row locks instead.
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(BootstrapLock).where(BootstrapLock.id == 1).values(id=1))
    # Materialize once. A locking subquery inside UPDATE can be re-evaluated.
    ids = db.scalars(candidates).all()
    if not ids:
        return 0

    tokens = select(EmailVerification.token_hash).where(
        EmailVerification.user_id.in_(ids)
    )
    db.execute(
        update(EmailJob)
        .where(EmailJob.kind == "verification", EmailJob.token_hash.in_(tokens))
        .values(status="discarded", payload=None, token_hash=None)
        .execution_options(synchronize_session=False)
    )
    # Keep abuse evidence and rate-limit budgets independent of the username.
    db.execute(
        update(LoginAttempt)
        .where(LoginAttempt.user_id.in_(ids))
        .values(user_id=None, username="<unknown>")
    )
    for model in (EmailVerification, PasswordHistory, PasswordResetToken):
        db.execute(delete(model).where(model.user_id.in_(ids)))
    db.execute(delete(User).where(User.id.in_(ids)))
    write_audit(db, "registrations_expired", payload={"count": len(ids)})
    return len(ids)
