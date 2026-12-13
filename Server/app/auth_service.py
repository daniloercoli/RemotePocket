from __future__ import annotations

import secrets
from datetime import timedelta

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.audit import write_audit
from app.authentication import email_allows_access
from app.config import Settings
from app.login_protection import LoginProtection, default_verification_gate
from app.models import (
    LoginAttempt,
    LoginSession,
    MfaChallenge,
    PasswordHistory,
    PasswordResetToken,
    RefreshToken,
    User,
)
from app.password_policy import validate_password
from app.registration import registration_expired
from app.security import (
    create_access_token,
    create_refresh_token,
    hash_password,
    hash_secret,
    verify_password,
)
from app.session_management import SessionManager
from app.timeutils import utc_now


class AuthenticationError(ValueError):
    """Expected denial whose audit and lockout changes must be committed."""


class EmailVerificationRequired(AuthenticationError):
    """Only raised after the account password has been validated."""


class AuthService:
    """Service for user authentication operations."""

    def __init__(
        self, db: Session, settings: Settings, metrics=None, verification_gate=None
    ):
        self.db = db
        self.settings = settings
        self.session_manager = SessionManager(db, settings)
        self.metrics = metrics
        self.login_protection = LoginProtection(db, settings, metrics)
        self.verification_gate = verification_gate or default_verification_gate

    def register(self, username: str, password: str, email: str | None = None) -> User:
        """Register a new user."""
        if self.settings.require_verified_email and not email:
            raise ValueError("Inserisci un indirizzo email per verificare l’account.")
        if email:
            from app.account_service import normalize_email

            email = normalize_email(email)
        # Check if user already exists
        existing_user = self.db.scalar(select(User).where(User.username == username))
        if existing_user:
            raise ValueError("Username or email already registered")

        # Check email if provided
        if email:
            existing_email = self.db.scalar(select(User).where(User.email == email))
            if existing_email:
                raise ValueError("Username or email already registered")

        valid, errors = validate_password(password, settings=self.settings)
        if not valid:
            raise ValueError("; ".join(errors))

        # Create user
        user = User(
            id=secrets.token_urlsafe(16),
            username=username,
            email=email,
            pending_email=email,
            password_hash=hash_password(password),
            registration_pending=self.settings.require_verified_email,
            created_at=utc_now(),
            is_active=True,
        )
        self.db.add(user)
        self.db.flush()  # Persist the user before related rows
        self._remember_password(user)
        if email and (
            self.settings.email_available or self.settings.require_verified_email
        ):
            from app.email_outbox import queue_verification

            queue_verification(self.db, self.settings, user)

        write_audit(
            self.db,
            "user_registered",
            owner_id=user.id,
            ip_address=None,
            user_agent=None,
        )

        return user

    def login(
        self, username: str, password: str, request_info: dict | None = None
    ) -> dict:
        """
        Authenticate a user and return tokens.

        request_info should contain 'ip_address' and 'user_agent' keys if available.
        """
        request_info = request_info or {}
        ip_address = request_info.get("ip_address")
        user_agent = request_info.get("user_agent")

        # Registration excludes @ from usernames. EmailStr normalizes the
        # address at the API boundary, and stored addresses are case-folded.
        identifier = username.strip()
        by_email = "@" in identifier
        if by_email:
            identifier = identifier.casefold()
        match = User.email == identifier if by_email else User.username == identifier
        user_id = self.db.scalar(select(User.id).where(match))
        user = self._lock_user(user_id) if user_id else None
        # A concurrent verification can replace the address before we lock.
        if user and by_email and user.email != identifier:
            user = None
        # Share password, MFA, audit and lockout keys across both login forms.
        username = user.username if user else identifier
        blocked = self.login_protection.check(username, ip_address, user)
        # Missing and locked accounts must also perform one Argon2 check. Keep
        # denial details in the audit trail, not in the public login response.
        with self.verification_gate.acquire(self.metrics):
            password_valid = verify_password(
                password, user.password_hash if user else None
            )

        # Check lockout
        if blocked:
            self.login_protection.record_blocked(username, ip_address, blocked)
            write_audit(
                self.db,
                "login_blocked",
                owner_id=user.id if user else None,
                payload={
                    "reason": blocked,
                    "username_key": self.login_protection.username_key(username),
                },
                ip_address=ip_address,
                user_agent=user_agent,
            )
            self._record_login_attempt(
                user,
                username,
                ip_address,
                user_agent,
                success=False,
                count_failure=False,
            )
            raise AuthenticationError("Invalid credentials")

        # Validate password
        if user is None or not password_valid:
            self._record_login_attempt(
                user, username, ip_address, user_agent, success=False
            )
            write_audit(
                self.db,
                "login_failed",
                owner_id=user.id if user else None,
                payload={"username_key": self.login_protection.username_key(username)},
                ip_address=ip_address,
                user_agent=user_agent,
            )
            raise AuthenticationError("Invalid credentials")

        # Check if user is active
        if not user.is_active or registration_expired(user, self.settings, utc_now()):
            self._record_login_attempt(
                user,
                username,
                ip_address,
                user_agent,
                success=False,
                count_failure=False,
            )
            write_audit(
                self.db,
                "login_blocked",
                owner_id=user.id,
                ip_address=ip_address,
                user_agent=user_agent,
            )
            raise AuthenticationError("Invalid credentials")

        # Password verification resets only the username budget, including when
        # MFA is still required. IP and distributed failure evidence stays intact.
        self.login_protection.record_verified(username, ip_address, user)
        if not email_allows_access(user, self.settings) or (
            by_email and not user.email_verified
        ):
            write_audit(
                self.db,
                "login_blocked",
                owner_id=user.id,
                payload={"reason": "email_not_verified"},
                ip_address=ip_address,
                user_agent=user_agent,
            )
            raise EmailVerificationRequired(
                "Conferma l’indirizzo email prima di accedere."
            )
        if user.totp_secret:
            write_audit(self.db, "mfa_challenge_created", owner_id=user.id)
            challenge = secrets.token_urlsafe(32)
            self.db.add(
                MfaChallenge(
                    id=secrets.token_urlsafe(16),
                    user_id=user.id,
                    token_hash=hash_secret(challenge),
                    expires_at=utc_now() + timedelta(minutes=5),
                )
            )
            return {
                "mfa_required": True,
                "challenge_token": challenge,
                "expires_in": 300,
            }
        return self.complete_login(user, request_info)

    def complete_login(self, user, request_info):
        if not email_allows_access(user, self.settings):
            raise AuthenticationError("Invalid credentials")
        ip_address = request_info.get("ip_address")
        user_agent = request_info.get("user_agent")
        username = user.username
        self.login_protection.clear_username(user, include_factor=True)
        self._record_login_attempt(user, username, ip_address, user_agent, success=True)
        login_session = self.session_manager.create_session(
            user.id,
            utc_now() + timedelta(days=self.settings.refresh_token_ttl_days),
            user_agent,
            ip_address,
        )
        # Update user
        user.last_login_at = utc_now()
        user.failed_login_attempts = 0
        user.locked_until = None

        write_audit(
            self.db,
            "login_success",
            owner_id=user.id,
            ip_address=ip_address,
            user_agent=user_agent,
        )

        return self._issue_tokens(login_session)

    def refresh(
        self, refresh_token_value: str, request_info: dict | None = None
    ) -> dict:
        """
        Refresh access token using a valid refresh token.

        request_info should contain 'ip_address' and 'user_agent' keys if available.
        """
        request_info = request_info or {}
        ip_address = request_info.get("ip_address")
        user_agent = request_info.get("user_agent")

        refresh_token_hash = hash_secret(refresh_token_value)

        # Retain consumed tokens so reuse can revoke their entire login session.
        refresh_token = self.db.scalar(
            select(RefreshToken).where(
                RefreshToken.token_hash == refresh_token_hash,
                RefreshToken.expires_at > utc_now(),
            )
        )

        if refresh_token is None:
            write_audit(
                self.db,
                "token_refresh_failed",
                owner_id=None,
                ip_address=ip_address,
                user_agent=user_agent,
            )
            raise AuthenticationError("Invalid refresh token")

        user = self._lock_user(refresh_token.user_id)
        login_session = self.session_manager.validate_session(refresh_token.session_id)
        if (
            user is None
            or not user.is_active
            or not email_allows_access(user, self.settings)
            or login_session is None
            or login_session.user_id != user.id
        ):
            raise AuthenticationError("Invalid refresh token")
        # Compare-and-set consumption: only one transaction can rotate a token.
        claimed = self.db.execute(
            update(RefreshToken)
            .where(
                RefreshToken.id == refresh_token.id,
                RefreshToken.revoked_at.is_(None),
                RefreshToken.expires_at > utc_now(),
            )
            .values(revoked_at=utc_now())
            .execution_options(synchronize_session=False)
        )
        if claimed.rowcount != 1:
            self.session_manager.revoke_session(login_session.id, "refresh_token_reuse")
            write_audit(
                self.db,
                "refresh_token_reused",
                owner_id=refresh_token.user_id,
                ip_address=ip_address,
                user_agent=user_agent,
            )
            raise AuthenticationError("Invalid refresh token")

        self.session_manager.check_fingerprint(login_session, user_agent, ip_address)
        write_audit(
            self.db,
            "token_refreshed",
            owner_id=refresh_token.user_id,
            ip_address=ip_address,
            user_agent=user_agent,
        )

        return self._issue_tokens(login_session)

    def _issue_tokens(self, session: LoginSession) -> dict:
        refresh_value = create_refresh_token()
        self.db.add(
            RefreshToken(
                id=secrets.token_urlsafe(16),
                user_id=session.user_id,
                session_id=session.id,
                token_hash=hash_secret(refresh_value),
                expires_at=session.expires_at,
            )
        )
        self.db.flush()
        return {
            "access_token": create_access_token(
                session.user_id, self.settings, session.id
            ),
            "session_id": session.id,
            "token_type": "bearer",
            "expires_in": self.settings.access_token_ttl_minutes * 60,
            "refresh_token": refresh_value,
        }

    def _lock_user(self, user_id: str) -> User | None:
        # Serialize credential changes with one lock order: user, then sessions/tokens.
        # A no-op UPDATE also locks on SQLite, which ignores SELECT FOR UPDATE.
        self.db.flush()
        self.db.execute(
            update(User)
            .where(User.id == user_id)
            .values(updated_at=User.updated_at)
            .execution_options(synchronize_session=False)
        )
        return self.db.get(User, user_id, populate_existing=True)

    def logout(self, user_id: str, refresh_token_value: str) -> None:
        self._lock_user(user_id)
        token = self.db.scalar(
            select(RefreshToken).where(
                RefreshToken.user_id == user_id,
                RefreshToken.token_hash == hash_secret(refresh_token_value),
            )
        )
        if token is None:
            raise ValueError("Invalid refresh token")
        self.session_manager.revoke_session(token.session_id)
        write_audit(self.db, "logout", owner_id=user_id)

    def _check_lockout(self, user: User | None) -> bool:
        return bool(user and self.login_protection.check(user.username, None, user))

    def _record_login_attempt(
        self,
        user: User | None,
        username: str,
        ip_address: str | None,
        user_agent: str | None,
        success: bool,
        *,
        count_failure: bool = True,
        password_failure: bool = True,
    ) -> None:
        """Record a login attempt."""
        login_attempt = LoginAttempt(
            id=secrets.token_urlsafe(16),
            user_id=user.id if user else None,
            username=user.username if user else "<unknown>",
            success=success,
            ip_address=ip_address,
            user_agent=user_agent,
        )
        self.db.add(login_attempt)
        self.db.flush()

        if not success and count_failure:
            self.login_protection.record_failure(
                username, ip_address, user, aggregate=password_failure
            )

    def _remember_password(self, user: User) -> None:
        self.db.add(
            PasswordHistory(
                id=secrets.token_urlsafe(16),
                user_id=user.id,
                password_hash=user.password_hash,
                created_at=utc_now(),
            )
        )
        self.db.flush()
        history = self.db.scalars(
            select(PasswordHistory)
            .where(PasswordHistory.user_id == user.id)
            .order_by(PasswordHistory.created_at.desc(), PasswordHistory.id.desc())
        ).all()
        for entry in history[self.settings.password_history_count :]:
            self.db.delete(entry)

    def create_password_reset_token(self, user_id: str) -> str:
        """Create a password reset token."""
        user = self._lock_user(user_id)
        if user is None:
            raise ValueError("User not found")

        token = secrets.token_urlsafe(32)
        token_hash = hash_secret(token)

        self.db.execute(
            update(PasswordResetToken)
            .where(
                PasswordResetToken.user_id == user_id,
                PasswordResetToken.used_at.is_(None),
            )
            .values(used_at=utc_now())
            .execution_options(synchronize_session=False)
        )

        lifetime = timedelta(minutes=self.settings.password_reset_ttl_minutes)
        reset_token = PasswordResetToken(
            id=secrets.token_urlsafe(16),
            user_id=user_id,
            token_hash=token_hash,
            expires_at=utc_now() + lifetime,
        )
        self.db.add(reset_token)

        write_audit(
            self.db,
            "password_reset_token_created",
            owner_id=user_id,
            ip_address=None,
            user_agent=None,
        )

        return token

    def reset_password(self, token: str, new_password: str) -> None:
        """Reset password using a reset token."""
        token_hash = hash_secret(token)

        reset_token = self.db.scalar(
            select(PasswordResetToken).where(
                PasswordResetToken.token_hash == token_hash,
                PasswordResetToken.used_at.is_(None),
                PasswordResetToken.expires_at > utc_now(),
            )
        )

        if reset_token is None:
            raise ValueError("Invalid or expired reset token")

        user = self._lock_user(reset_token.user_id)
        if user is None or not user.is_active:
            raise ValueError("Invalid or expired reset token")
        history = self.db.scalars(
            select(PasswordHistory.password_hash)
            .where(PasswordHistory.user_id == reset_token.user_id)
            .order_by(PasswordHistory.created_at.desc(), PasswordHistory.id.desc())
            .limit(self.settings.password_history_count)
        ).all()
        valid, errors = validate_password(
            new_password, list(history), settings=self.settings
        )
        if not valid:
            raise ValueError("; ".join(errors))
        consumed = self.db.execute(
            update(PasswordResetToken)
            .where(
                PasswordResetToken.id == reset_token.id,
                PasswordResetToken.used_at.is_(None),
                PasswordResetToken.expires_at > utc_now(),
            )
            .values(used_at=utc_now())
            .execution_options(synchronize_session=False)
        )
        if consumed.rowcount != 1:
            raise ValueError("Invalid or expired reset token")

        # Update user password
        user.password_hash = hash_password(new_password)
        self._remember_password(user)
        self.session_manager.revoke_all_sessions(user.id)
        from app.email_outbox import notification

        notification(
            self.db,
            self.settings,
            user.email if user.email_verified else None,
            "La password del tuo account RemotePocket e' stata reimpostata.",
        )
        self.db.execute(
            update(MfaChallenge)
            .where(MfaChallenge.user_id == user.id)
            .values(used_at=utc_now())
        )
        user.failed_login_attempts = 0
        user.locked_until = None
        self.login_protection.clear_username(user, include_factor=True)
        self.db.add(user)
        write_audit(
            self.db,
            "password_reset",
            owner_id=user.id,
            ip_address=None,
            user_agent=None,
        )
