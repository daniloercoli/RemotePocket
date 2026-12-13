"""Persistent password budgets and deferred security alerts.

Credential changes lock the user first. Login then locks IP and username budgets;
unknown usernames have the same budget without creating a user. No SMTP or outbox
capacity lock is acquired in the login transaction. Public denials stay generic.
"""

import asyncio
import hashlib
import hmac
import ipaddress
import logging
import threading
from contextlib import contextmanager, suppress
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.audit import write_audit
from app.models import (
    LoginAttempt,
    LoginProtectionAlert,
    LoginProtectionAttempt,
    LoginProtectionBudget,
    LoginProtectionState,
    User,
)
from app.registration import cleanup_expired_registrations
from app.security import generate_id
from app.timeutils import iso_utc, naive_utc, utc_now

logger = logging.getLogger(__name__)


class LoginVerificationGate:
    """Reject excess work immediately; never queue unbounded Argon2 checks."""

    def __init__(self, capacity=4):
        self.slots = threading.BoundedSemaphore(capacity)

    @contextmanager
    def acquire(self, metrics=None):
        if not self.slots.acquire(blocking=False):
            if metrics:
                metrics.record_login_protection("saturated")
            raise HTTPException(
                503,
                "Authentication temporarily unavailable",
                headers={"Retry-After": "1"},
            )
        try:
            yield
        finally:
            self.slots.release()


default_verification_gate = LoginVerificationGate()


class LoginProtection:
    def __init__(self, db, settings, metrics=None):
        self.db, self.settings, self.metrics = db, settings, metrics

    def username_key(self, username):
        return hmac.new(
            self.settings.secret_key.encode(), username.encode(), hashlib.sha256
        ).hexdigest()

    @staticmethod
    def normalize_ip(value):
        try:
            address = ipaddress.ip_address(value)
            if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
                address = address.ipv4_mapped
            # Scope identifiers are not client identities supplied by the proxy.
            return str(address).split("%", 1)[0]
        except (ValueError, TypeError):
            return None

    def _metric(self, event):
        if self.metrics:
            self.metrics.record_login_protection(event)

    def _budget(self, kind, identity, user=None):
        self.db.flush()
        now = utc_now()
        key = kind + ":" + self.username_key(identity)
        values = dict(key=key, kind=kind, failed_count=0, updated_at=now)
        if kind == "username" and user is not None:
            # Import the existing account lock once during the additive upgrade.
            values.update(
                failed_count=user.failed_login_attempts,
                window_started_at=now if user.failed_login_attempts else None,
                locked_until=user.locked_until,
            )
        insert = sqlite_insert if self.db.bind.dialect.name == "sqlite" else pg_insert
        self.db.execute(
            insert(LoginProtectionBudget)
            .values(**values)
            .on_conflict_do_nothing(index_elements=["key"])
        )
        self.db.execute(
            update(LoginProtectionBudget)
            .where(LoginProtectionBudget.key == key)
            .values(updated_at=now)
            .execution_options(synchronize_session=False)
        )
        return self.db.get(LoginProtectionBudget, key, populate_existing=True)

    @staticmethod
    def _live_lock(budget, now):
        return bool(budget.locked_until and naive_utc(budget.locked_until) > now)

    def _username_budget(self, username, user=None):
        budget, now = self._budget("username", username, user), utc_now()
        factor = self.db.get(
            LoginProtectionBudget, "factor:" + self.username_key(username)
        )
        # Honor pre-upgrade locks and trusted account lock changes.
        if (
            user is not None
            and user.locked_until
            and naive_utc(user.locked_until) > now
            and not (factor and self._live_lock(factor, now))
            and not self._live_lock(budget, now)
        ):
            budget.locked_until = user.locked_until
            budget.failed_count = user.failed_login_attempts
        self._expire(budget, now)
        self._mirror(user, budget)
        return budget

    def _expire(self, budget, now):
        expired_lock = budget.locked_until and not self._live_lock(budget, now)
        expired_window = (
            budget.window_started_at
            and naive_utc(budget.window_started_at)
            + timedelta(minutes=self.settings.login_window_minutes)
            <= now
        )
        if expired_lock or (expired_window and not self._live_lock(budget, now)):
            budget.failed_count, budget.window_started_at, budget.locked_until = (
                0,
                None,
                None,
            )

    def _factor_budget(self, username):
        budget = self._budget("factor", username)
        self._expire(budget, utc_now())
        return budget

    def _mirror(self, user, budget):
        if user is not None:
            other_kind = "factor" if budget.kind == "username" else "username"
            other = self.db.get(
                LoginProtectionBudget,
                other_kind + ":" + self.username_key(user.username),
            )
            budgets = [budget] + ([other] if other else [])
            user.failed_login_attempts = max(item.failed_count for item in budgets)
            locks = [
                naive_utc(item.locked_until)
                for item in budgets
                if self._live_lock(item, utc_now())
            ]
            user.locked_until = max(locks) if locks else None

    def check(self, username, ip_address, user=None):
        ip_address, now = self.normalize_ip(ip_address), utc_now()
        if ip_address:
            ip_budget = self._budget("ip", ip_address)
            if self._live_lock(ip_budget, now):
                return "ip"
            if ip_budget.locked_until:
                ip_budget.locked_until = None
        budget = self._username_budget(username, user)
        factor = self._factor_budget(username) if user is not None else None
        self._mirror(user, budget)
        return (
            "username"
            if self._live_lock(budget, now) or (factor and self._live_lock(factor, now))
            else None
        )

    def _attempt(self, username, ip_address, outcome):
        self.db.add(
            LoginProtectionAttempt(
                id=generate_id("lpa"),
                username_key=self.username_key(username),
                ip_address=self.normalize_ip(ip_address),
                outcome=outcome,
                created_at=utc_now(),
            )
        )
        self.db.flush()

    def record_blocked(self, username, ip_address, reason):
        self._attempt(username, ip_address, "blocked")
        self._metric("blocked_" + reason)

    def _alert(
        self, kind, *, user=None, ip_address=None, locked_until=None, payload=None
    ):
        # Anonymous username locks are retained as audit, not mailed individually.
        if kind == "username" and (user is None or not user.is_active):
            return
        now = utc_now()
        self.db.add(
            LoginProtectionAlert(
                id=generate_id("lpal"),
                kind=kind,
                owner_id=user.id if user else None,
                ip_address=ip_address,
                locked_until=locked_until,
                payload=payload,
                created_at=now,
                expires_at=now + timedelta(hours=24),
            )
        )

    def record_failure(self, username, ip_address, user=None, *, aggregate=True):
        ip_address, now = self.normalize_ip(ip_address), utc_now()
        # Account callers already hold the user lock. Take IP before username.
        ip_budget = self._budget("ip", ip_address) if aggregate and ip_address else None
        username_budget = self._username_budget(username, user)
        factor = self._factor_budget(username) if user is not None else None
        budget = username_budget if aggregate or factor is None else factor
        if (
            (ip_budget and self._live_lock(ip_budget, now))
            or self._live_lock(username_budget, now)
            or (factor and self._live_lock(factor, now))
        ):
            self.record_blocked(
                username,
                ip_address,
                "ip" if ip_budget and self._live_lock(ip_budget, now) else "username",
            )
            return
        self._attempt(
            username, ip_address, "invalid" if aggregate else "factor_invalid"
        )
        self._metric("invalid")
        if not budget.window_started_at:
            budget.window_started_at = now
        budget.failed_count += 1
        if budget.failed_count >= self.settings.max_login_attempts:
            budget.locked_until = now + timedelta(
                minutes=self.settings.lockout_duration_minutes
            )
            self._metric("lock_username")
            write_audit(
                self.db,
                "login_username_locked" if aggregate else "login_factor_locked",
                owner_id=user.id if user else None,
                payload={
                    "username_key": self.username_key(username),
                    "locked_until": iso_utc(budget.locked_until),
                },
            )
            self._alert("username", user=user, locked_until=budget.locked_until)
        self._mirror(user, budget)
        if ip_budget:
            # Only failed password checks feed the rolling IP/distributed budgets.
            failures = self.db.scalar(
                select(func.count())
                .select_from(LoginProtectionAttempt)
                .where(
                    LoginProtectionAttempt.ip_address == ip_address,
                    LoginProtectionAttempt.outcome == "invalid",
                    LoginProtectionAttempt.created_at
                    > now - timedelta(minutes=self.settings.login_ip_window_minutes),
                )
            )
            ip_budget.failed_count = failures
            if failures >= self.settings.login_ip_max_failures:
                ip_budget.locked_until = now + timedelta(
                    minutes=self.settings.login_ip_lock_minutes
                )
                self._metric("lock_ip")
                write_audit(
                    self.db,
                    "login_ip_locked",
                    ip_address=ip_address,
                    payload={
                        "locked_until": iso_utc(ip_budget.locked_until),
                        "failures": failures,
                    },
                )
                self._alert(
                    "ip",
                    ip_address=ip_address,
                    locked_until=ip_budget.locked_until,
                    payload={"failures": failures},
                )
        self.db.flush()

    def clear_username(self, user, *, include_factor=False):
        budget = self._budget("username", user.username, user)
        budget.failed_count, budget.window_started_at, budget.locked_until = (
            0,
            None,
            None,
        )
        if include_factor:
            factor = self._factor_budget(user.username)
            factor.failed_count, factor.window_started_at, factor.locked_until = (
                0,
                None,
                None,
            )
        self._mirror(user, budget)

    def record_verified(self, username, ip_address, user=None):
        budget = self._username_budget(username, user)
        budget.failed_count, budget.window_started_at, budget.locked_until = (
            0,
            None,
            None,
        )
        self._mirror(user, budget)
        self._attempt(username, ip_address, "verified")


class LoginProtectionWorker:
    """One bounded maintenance pass per minute, independently of email delivery."""

    def __init__(self, factory, settings, metrics=None):
        self.factory, self.settings, self.metrics = factory, settings, metrics
        self.stop_event = asyncio.Event()
        self.task = None

    async def start(self):
        self.stop_event.clear()
        self.task = asyncio.create_task(self.run())

    async def close(self):
        self.stop_event.set()
        if self.task:
            await self.task
            self.task = None

    async def run(self):
        while not self.stop_event.is_set():
            try:
                await asyncio.to_thread(self.run_once)
            except Exception as error:  # noqa: BLE001 -- keep the maintenance loop alive
                logger.error(
                    "Login protection maintenance failed",
                    extra={"error_type": type(error).__name__},
                )
            with suppress(TimeoutError):
                await asyncio.wait_for(self.stop_event.wait(), 60)

    def run_once(self):
        with self.factory.begin() as db:
            # Serializes detection/dedup/email budgets across worker instances.
            db.execute(
                update(LoginProtectionState)
                .where(LoginProtectionState.id == 1)
                .values(id=1)
            )
            state, now = (
                db.get(LoginProtectionState, 1, populate_existing=True),
                utc_now(),
            )
            self._distributed(db, state, now)
            self._notifications(db, state, now)
            self._cleanup(db, now)
        # Release the maintenance and outbox locks before taking user locks.
        if self.settings.require_verified_email:
            with self.factory.begin() as db:
                cleanup_expired_registrations(db, self.settings, utc_now())

    def _distributed(self, db, state, now):
        if (
            state.last_distributed_alert_at
            and naive_utc(state.last_distributed_alert_at)
            + timedelta(minutes=self.settings.login_distributed_cooldown_minutes)
            > now
        ):
            return
        count, names, ips = db.execute(
            select(
                func.count(),
                func.count(func.distinct(LoginProtectionAttempt.username_key)),
                func.count(func.distinct(LoginProtectionAttempt.ip_address)),
            ).where(
                LoginProtectionAttempt.outcome == "invalid",
                LoginProtectionAttempt.created_at
                > now
                - timedelta(minutes=self.settings.login_distributed_window_minutes),
            )
        ).one()
        if (
            count < self.settings.login_distributed_max_failures
            or names < self.settings.login_distributed_min_usernames
            or ips < self.settings.login_distributed_min_ips
        ):
            return
        state.last_distributed_alert_at = now
        payload = {
            "failures": count,
            "usernames": names,
            "ips": ips,
            "window_minutes": self.settings.login_distributed_window_minutes,
        }
        write_audit(db, "login_distributed_attack", payload=payload)
        LoginProtection(db, self.settings, self.metrics)._alert(
            "distributed", payload=payload
        )
        if self.metrics:
            self.metrics.record_login_protection("distributed")
        db.flush()

    def _notifications(self, db, state, now):
        from app.email_outbox import OutboxFull, enqueue

        if (
            not state.alert_window_started_at
            or naive_utc(state.alert_window_started_at) + timedelta(hours=1) <= now
        ):
            state.alert_window_started_at, state.alerts_queued = now, 0
        alerts = db.scalars(
            select(LoginProtectionAlert)
            .where(
                LoginProtectionAlert.processed_at.is_(None),
                LoginProtectionAlert.expires_at > now,
            )
            .order_by(LoginProtectionAlert.created_at, LoginProtectionAlert.id)
            .limit(10)
        ).all()
        for alert in alerts:
            recipients = set(self.settings.security_alert_recipients_list)
            user = db.get(User, alert.owner_id) if alert.owner_id else None
            if (
                alert.kind == "username"
                and self.settings.security_notify_owner
                and user
                and user.is_active
                and user.email_verified
                and user.email
            ):
                recipients.add(user.email.lower())
            if not recipients or not self.settings.email_available:
                alert.processed_at = now
                self._notification_metric("unavailable")
                write_audit(
                    db,
                    "login_security_notification_unavailable",
                    owner_id=alert.owner_id,
                    payload={"kind": alert.kind},
                )
                continue
            if state.alerts_queued >= self.settings.security_alerts_per_hour:
                break
            if alert.kind == "username":
                body = (
                    "RemotePocket: ripetuti tentativi di accesso hanno causato un blocco temporaneo "
                    f"del login dell'account {user.username if user else '(rimosso)'}, fino a {iso_utc(alert.locked_until)}. "
                    "Le sessioni esistenti restano attive. Se non riconosci i tentativi verifica le credenziali e MFA."
                )
            elif alert.kind == "ip":
                body = (
                    f"RemotePocket: login bloccati dall'IP {alert.ip_address} fino a {iso_utc(alert.locked_until)} "
                    "dopo ripetuti errori. Un IP condiviso puo' rappresentare piu' utenti."
                )
            else:
                data = alert.payload or {}
                body = (
                    f"RemotePocket: possibile attacco distribuito, {data.get('failures')} errori su "
                    f"{data.get('usernames')} nomi da {data.get('ips')} IP negli ultimi "
                    f"{data.get('window_minutes')} minuti. Nessun blocco globale applicato."
                )
            try:
                # All recipients or none: a full queue never duplicates a partial batch.
                with db.begin_nested():
                    for recipient in sorted(recipients):
                        enqueue(
                            db,
                            self.settings,
                            "notification",
                            {"email": recipient, "body": body},
                        )
            except OutboxFull:
                self._notification_metric("full")
                break  # Retry this alert next pass, until its 24-hour expiry.
            state.alerts_queued += 1
            alert.processed_at = now
            for _ in recipients:
                self._notification_metric("queued")
            write_audit(
                db,
                "login_security_notification_queued",
                owner_id=alert.owner_id,
                payload={"kind": alert.kind, "recipients": len(recipients)},
            )

    def _notification_metric(self, outcome):
        if self.metrics:
            self.metrics.record_security_notification(outcome)

    def _cleanup(self, db, now):
        cutoff = now - timedelta(hours=self.settings.login_attempt_retention_hours)
        for model, condition in (
            (LoginProtectionAttempt, LoginProtectionAttempt.created_at < cutoff),
            (LoginAttempt, LoginAttempt.created_at < cutoff),
            (LoginProtectionAlert, LoginProtectionAlert.expires_at <= now),
            (
                LoginProtectionBudget,
                (LoginProtectionBudget.updated_at < cutoff)
                & or_(
                    LoginProtectionBudget.locked_until.is_(None),
                    LoginProtectionBudget.locked_until <= now,
                ),
            ),
        ):
            key = model.key if model is LoginProtectionBudget else model.id
            # Skip rows in use by login transactions; never wait in the reverse lock order.
            for _ in range(20):
                ids = db.scalars(
                    select(key)
                    .where(condition)
                    .order_by(key)
                    .limit(500)
                    .with_for_update(skip_locked=True)
                ).all()
                if ids:
                    db.execute(
                        delete(model)
                        .where(key.in_(ids))
                        .execution_options(synchronize_session=False)
                    )
                if len(ids) < 500:
                    break
