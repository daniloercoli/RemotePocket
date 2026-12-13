"""Attack scenarios through the shared password authentication entry point."""

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from types import SimpleNamespace

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import func, select

from app.account_service import AccountService, decrypt
from app.auth_service import AuthenticationError, AuthService
from app.config import Settings
from app.database import Base, create_db_engine, create_session_factory, init_db
from app.login_protection import (
    LoginProtection,
    LoginProtectionWorker,
    LoginVerificationGate,
)
from app.models import (
    BootstrapLock,
    EmailJob,
    LoginAttempt,
    LoginProtectionAlert,
    LoginProtectionAttempt,
    LoginProtectionBudget,
    LoginProtectionState,
    LoginSession,
    RefreshToken,
    User,
)
from app.timeutils import naive_utc, utc_now

PASSWORD = "Violet!Harbor7Lantern"
PASSWORD_HASH = "test-password-hash-covered-by-password-verifier-tests"


@pytest.fixture
def protection(database_url, monkeypatch):
    """Fresh sessions ensure failures are checked after their transaction commits."""
    import app.account_service
    import app.auth_service
    import app.login_protection

    engine = create_db_engine(database_url)
    Base.metadata.create_all(engine)
    factory = create_session_factory(engine)
    settings = Settings(
        database_url=database_url,
        secret_key="test-secret-key-with-at-least-32-chars",
        rate_limit_enabled=False,
        check_password_breaches=False,
    )
    clock = SimpleNamespace(now=utc_now())
    monkeypatch.setattr(app.login_protection, "utc_now", lambda: clock.now)
    monkeypatch.setattr(app.auth_service, "utc_now", lambda: clock.now)
    monkeypatch.setattr(app.account_service, "utc_now", lambda: clock.now)
    # These tests exercise policy and transactions; Argon2 is covered separately.
    monkeypatch.setattr(
        app.auth_service,
        "verify_password",
        lambda password, stored: password == PASSWORD and stored == PASSWORD_HASH,
    )
    with factory.begin() as db:
        db.add(BootstrapLock(id=1))
        db.add(LoginProtectionState(id=1))
        db.add(
            User(
                id="victim-id",
                username="victim",
                password_hash=PASSWORD_HASH,
                is_active=True,
                email_verified=False,
            )
        )

    def login(username="victim", password="incorrect", ip="192.0.2.1"):
        with factory() as db:
            try:
                result = AuthService(db, settings).login(
                    username, password, {"ip_address": ip, "user_agent": "policy-test"}
                )
            except AuthenticationError as error:
                assert str(error) == "Invalid credentials"
                db.commit()
                return None
            db.commit()
            return result

    def budget(username):
        with factory() as db:
            key = "username:" + LoginProtection(db, settings).username_key(username)
            return db.get(LoginProtectionBudget, key)

    yield SimpleNamespace(
        settings=settings,
        factory=factory,
        engine=engine,
        clock=clock,
        login=login,
        budget=budget,
    )
    engine.dispose()


def test_unknown_names_have_the_same_persistent_budget_and_hmac_evidence(protection):
    p = protection
    for index in range(p.settings.max_login_attempts):
        assert p.login("unknown_person", ip=f"192.0.2.{index + 1}") is None

    budget = p.budget("unknown_person")
    assert budget.failed_count == p.settings.max_login_attempts
    assert naive_utc(budget.locked_until) == p.clock.now + timedelta(minutes=15)
    with p.factory() as db:
        attempts = db.scalars(select(LoginProtectionAttempt)).all()
        key = LoginProtection(db, p.settings).username_key("unknown_person")
        assert len(key) == 64 and key != "unknown_person"
        assert len(attempts) == p.settings.max_login_attempts
        assert {row.username_key for row in attempts} == {key}
        assert {row.outcome for row in attempts} == {"invalid"}


def test_rotating_ips_cannot_bypass_the_username_budget(protection):
    p = protection
    for index in range(p.settings.max_login_attempts):
        assert p.login(ip=f"198.51.100.{index + 1}") is None
    assert p.login(password=PASSWORD, ip="203.0.113.100") is None
    assert p.budget("victim").failed_count == p.settings.max_login_attempts


def test_verified_address_shares_username_budget_and_lock(protection):
    p = protection
    with p.factory.begin() as db:
        user = db.get(User, "victim-id")
        user.email = "visitor@example.com"
        user.email_verified = True
    p.settings.max_login_attempts = 3
    for index, name in enumerate(("victim", "Visitor@EXAMPLE.com", "victim")):
        assert p.login(name, ip=f"192.0.2.{index + 1}") is None
    assert p.budget("victim").failed_count == 3
    assert p.budget("victim").locked_until
    assert p.budget("visitor@example.com") is None
    for name in ("visitor@example.com", "victim"):
        assert p.login(name, PASSWORD, ip="203.0.113.1") is None
    with p.factory() as db:
        keys = set(db.scalars(select(LoginProtectionAttempt.username_key)))
        assert keys == {LoginProtection(db, p.settings).username_key("victim")}
    p.clock.now += timedelta(minutes=p.settings.lockout_duration_minutes, seconds=1)
    assert p.login("victim") is None
    assert p.login("VISITOR@example.com", PASSWORD)
    assert p.budget("victim").failed_count == 0


def test_username_failure_observation_window_expires(protection):
    p = protection
    p.settings.max_login_attempts = 3
    assert p.login() is None
    assert p.login() is None
    p.clock.now += timedelta(minutes=p.settings.login_window_minutes, seconds=1)
    assert p.login() is None
    budget = p.budget("victim")
    assert budget.failed_count == 1
    assert budget.locked_until is None
    assert p.login(password=PASSWORD)


def test_blocked_requests_do_not_extend_username_lock_or_count_as_new_failures(
    protection,
):
    p = protection
    p.settings.max_login_attempts = 3
    for _ in range(3):
        assert p.login() is None
    deadline = naive_utc(p.budget("victim").locked_until)
    p.clock.now += timedelta(minutes=14)
    for index in range(4):
        assert p.login(password=PASSWORD, ip=f"203.0.113.{index + 1}") is None
    budget = p.budget("victim")
    assert naive_utc(budget.locked_until) == deadline
    assert budget.failed_count == 3
    with p.factory() as db:
        outcomes = db.scalars(select(LoginProtectionAttempt.outcome)).all()
        assert outcomes.count("invalid") == 3
        assert outcomes.count("blocked") == 4
    p.clock.now = deadline + timedelta(seconds=1)
    assert p.login(password=PASSWORD)


def test_ip_spray_across_unknown_names_blocks_only_the_source(protection):
    p = protection
    source = "2001:db8::20"
    for index in range(p.settings.login_ip_max_failures):
        assert p.login(f"unknown_{index}", ip=source) is None
    assert p.login(password=PASSWORD, ip=source) is None
    assert p.login(password=PASSWORD, ip="2001:db8::21")


def test_blocked_ip_cannot_lock_other_usernames_or_inflate_failure_aggregates(
    protection,
):
    p = protection
    p.settings.login_ip_max_failures = 3
    for index in range(3):
        assert p.login(f"spray_{index}") is None
    for index in range(6):
        assert p.login(f"unverified_{index}") is None
    assert p.login(password=PASSWORD) is None
    for index in range(6):
        budget = p.budget(f"unverified_{index}")
        assert budget is None or budget.failed_count == 0
    assert p.login(password=PASSWORD, ip="192.0.2.2")
    with p.factory() as db:
        assert (
            db.scalar(
                select(func.count())
                .select_from(LoginProtectionAttempt)
                .where(LoginProtectionAttempt.outcome == "invalid")
            )
            == 3
        )


def test_success_resets_username_but_preserves_source_failure_budget(protection):
    p = protection
    p.settings.login_ip_max_failures = 3
    assert p.login() is None
    assert p.login("unknown_one") is None
    assert p.login(password=PASSWORD)
    budget = p.budget("victim")
    assert budget is None or budget.failed_count == 0
    assert p.login("unknown_two") is None
    assert p.login(password=PASSWORD) is None
    assert p.login(password=PASSWORD, ip="192.0.2.2")


def test_ip_lock_expires_and_blocked_requests_do_not_extend_it(protection):
    p = protection
    p.settings.login_ip_max_failures = 2
    assert p.login("unknown_one") is None
    assert p.login("unknown_two") is None
    p.clock.now += timedelta(minutes=14)
    assert p.login(password=PASSWORD) is None
    p.clock.now += timedelta(minutes=2)
    assert p.login(password=PASSWORD)


def test_persisted_locks_survive_recreating_the_database_engine(protection):
    p = protection
    for _ in range(p.settings.max_login_attempts):
        assert p.login() is None
    engine = create_db_engine(p.settings.database_url)
    try:
        factory = create_session_factory(engine)
        with factory() as db:
            with pytest.raises(AuthenticationError, match="^Invalid credentials$"):
                AuthService(db, p.settings).login(
                    "victim", PASSWORD, {"ip_address": "203.0.113.50"}
                )
            db.commit()
    finally:
        engine.dispose()


def test_equivalent_ipv6_spellings_share_the_source_budget(protection):
    p = protection
    p.settings.login_ip_max_failures = 2
    assert p.login("unknown_one", ip="2001:db8::1") is None
    assert p.login("unknown_two", ip="2001:0db8:0000:0000:0000:0000:0000:0001") is None
    assert p.login(password=PASSWORD, ip="2001:db8::1") is None
    assert p.login(password=PASSWORD, ip="2001:db8::2")


def test_concurrent_ip_spray_cannot_exceed_the_failure_budget(protection):
    p = protection
    p.settings.login_ip_max_failures = 3
    with ThreadPoolExecutor(max_workers=6) as executor:
        results = list(
            executor.map(lambda index: p.login(f"parallel_{index}"), range(8))
        )
    assert results == [None] * 8
    with p.factory() as db:
        outcomes = db.scalars(select(LoginProtectionAttempt.outcome)).all()
        assert outcomes.count("invalid") == 3
        assert outcomes.count("blocked") == 5
    assert p.login(password=PASSWORD) is None
    assert p.login(password=PASSWORD, ip="192.0.2.2")


def enable_email(protection, *, owner=True, operators=""):
    p = protection
    p.settings.encryption_key = Fernet.generate_key().decode()
    p.settings.smtp_host = "localhost"
    p.settings.smtp_from = "security@example.com"
    p.settings.security_alert_recipients = operators
    p.settings.security_notify_owner = owner
    return LoginProtectionWorker(p.factory, p.settings)


def email_payloads(protection):
    with protection.factory() as db:
        return [
            json.loads(decrypt(protection.settings, row.payload))
            for row in db.scalars(select(EmailJob)).all()
        ]


def distributed_failures(protection, *, prefix="distributed"):
    protection.settings.login_distributed_max_failures = 6
    protection.settings.login_distributed_min_usernames = 3
    protection.settings.login_distributed_min_ips = 2
    for index in range(6):
        assert (
            protection.login(f"{prefix}_{index}", ip=f"198.51.100.{1 + index % 2}")
            is None
        )


def test_distributed_detection_alerts_without_global_denial_and_respects_cooldown(
    protection,
):
    p = protection
    worker = enable_email(p, operators="operator@example.com")
    distributed_failures(p)
    worker.run_once()
    assert len(email_payloads(p)) == 1
    assert email_payloads(p)[0]["email"] == "operator@example.com"
    assert p.login(password=PASSWORD, ip="203.0.113.80")
    worker.run_once()
    assert len(email_payloads(p)) == 1
    p.clock.now += timedelta(minutes=p.settings.login_distributed_cooldown_minutes + 1)
    distributed_failures(p, prefix="another_wave")
    worker.run_once()
    assert len(email_payloads(p)) == 2
    with p.factory() as db:
        assert (
            len(
                db.scalars(
                    select(LoginProtectionAlert).where(
                        LoginProtectionAlert.kind == "distributed"
                    )
                ).all()
            )
            == 2
        )


@pytest.mark.parametrize("missing", ["failures", "usernames", "ips", "window"])
def test_distributed_detection_requires_every_threshold_in_the_current_window(
    protection, missing
):
    p = protection
    worker = enable_email(p, operators="operator@example.com")
    distributed_failures(p)
    if missing == "failures":
        p.settings.login_distributed_max_failures = 7
    elif missing == "usernames":
        p.settings.login_distributed_min_usernames = 7
    elif missing == "ips":
        p.settings.login_distributed_min_ips = 3
    else:
        p.clock.now += timedelta(
            minutes=p.settings.login_distributed_window_minutes + 1
        )
    worker.run_once()
    assert email_payloads(p) == []
    with p.factory() as db:
        assert (
            db.scalar(
                select(func.count())
                .select_from(LoginProtectionAlert)
                .where(LoginProtectionAlert.kind == "distributed")
            )
            == 0
        )


@pytest.mark.parametrize("verified", [True, False])
def test_only_the_verified_affected_owner_receives_account_lock_notification(
    protection, verified
):
    p = protection
    worker = enable_email(p)
    with p.factory.begin() as db:
        victim = db.get(User, "victim-id")
        victim.email = "victim@example.com"
        victim.email_verified = verified
        db.add(
            User(
                id="unrelated-owner",
                username="unrelated",
                password_hash=PASSWORD_HASH,
                email="unrelated@example.com",
                email_verified=True,
                is_active=True,
            )
        )
    for _ in range(p.settings.max_login_attempts):
        assert p.login("does_not_exist", ip="192.0.2.100") is None
    worker.run_once()
    assert email_payloads(p) == []
    for _ in range(p.settings.max_login_attempts):
        assert p.login(ip="192.0.2.101") is None
    worker.run_once()
    assert [message["email"] for message in email_payloads(p)] == (
        ["victim@example.com"] if verified else []
    )


def test_full_email_queue_preserves_lock_and_retries_the_pending_alert(protection):
    from app.email_outbox import enqueue

    p = protection
    worker = enable_email(p, operators="operator@example.com")
    p.settings.email_outbox_limit = 1
    with p.factory.begin() as db:
        existing = enqueue(
            db,
            p.settings,
            "notification",
            {"email": "other@example.com", "body": "Existing message"},
        )
        existing_id = existing.id
    for _ in range(p.settings.max_login_attempts):
        assert p.login() is None
    deadline = naive_utc(p.budget("victim").locked_until)
    worker.run_once()
    assert p.login(password=PASSWORD) is None
    assert naive_utc(p.budget("victim").locked_until) == deadline
    assert len(email_payloads(p)) == 1
    with p.factory.begin() as db:
        alert = db.scalar(
            select(LoginProtectionAlert).where(LoginProtectionAlert.kind == "username")
        )
        assert alert.processed_at is None
        db.delete(db.get(EmailJob, existing_id))
    worker.run_once()
    messages = email_payloads(p)
    assert len(messages) == 1 and messages[0]["email"] == "operator@example.com"
    with p.factory() as db:
        assert (
            db.scalar(
                select(LoginProtectionAlert).where(
                    LoginProtectionAlert.kind == "username"
                )
            ).processed_at
            is not None
        )


def test_retention_prunes_attempt_evidence_and_stale_budgets_but_preserves_live_locks(
    protection,
):
    p = protection
    assert p.login() is None
    assert p.login("stale_unknown") is None
    old = p.clock.now - timedelta(hours=p.settings.login_attempt_retention_hours + 1)
    active_key = None
    with p.factory.begin() as db:
        for row in db.scalars(select(LoginProtectionAttempt)).all():
            row.created_at = old
        for row in db.scalars(select(LoginAttempt)).all():
            row.created_at = old
        victim_key = "username:" + LoginProtection(db, p.settings).username_key(
            "victim"
        )
        for row in db.scalars(select(LoginProtectionBudget)).all():
            row.updated_at = old
            if row.key == victim_key:
                row.locked_until = p.clock.now + timedelta(hours=1)
                active_key = row.key
    assert active_key
    LoginProtectionWorker(p.factory, p.settings).run_once()
    with p.factory() as db:
        assert db.scalar(select(func.count()).select_from(LoginProtectionAttempt)) == 0
        assert db.scalar(select(func.count()).select_from(LoginAttempt)) == 0
        assert db.get(LoginProtectionBudget, active_key) is not None
    assert p.budget("stale_unknown") is None


def test_http_login_uses_the_app_gate_and_reports_temporary_saturation(client):
    gate = LoginVerificationGate(capacity=1)
    client.app.state.login_verification_gate = gate
    body = {"username": "unknown_gate_user", "password": PASSWORD}
    with gate.acquire():
        response = client.post("/api/auth/login", json=body)
        assert response.status_code == 503
        assert response.headers["Retry-After"] == "1"
    assert client.post("/api/auth/login", json=body).status_code == 401


def test_verification_gate_releases_capacity_if_the_password_verifier_raises(
    protection, monkeypatch
):
    import app.auth_service

    p = protection
    gate = LoginVerificationGate(capacity=1)

    def broken_verifier(*_args):
        raise RuntimeError("verifier failure")

    monkeypatch.setattr(app.auth_service, "verify_password", broken_verifier)
    with p.factory() as db:
        with pytest.raises(RuntimeError, match="verifier failure"):
            AuthService(db, p.settings, verification_gate=gate).login(
                "victim", PASSWORD, {"ip_address": "192.0.2.1"}
            )
        db.rollback()
    monkeypatch.setattr(app.auth_service, "verify_password", lambda *_args: False)
    with p.factory() as db:
        with pytest.raises(AuthenticationError, match="Invalid credentials"):
            AuthService(db, p.settings, verification_gate=gate).login(
                "victim", PASSWORD, {"ip_address": "192.0.2.1"}
            )
        db.commit()


def test_additive_protection_schema_upgrade_preserves_accounts_and_sessions(protection):
    p = protection
    assert p.login(password=PASSWORD)
    with p.factory() as db:
        session = db.scalar(select(LoginSession))
        session_id, expires_at = session.id, naive_utc(session.expires_at)
        refresh_hash = db.scalar(select(RefreshToken.token_hash))
    protection_models = (
        LoginProtectionAlert,
        LoginProtectionAttempt,
        LoginProtectionBudget,
        LoginProtectionState,
    )
    for model in protection_models:
        model.__table__.drop(p.engine)
    init_db(p.engine)
    init_db(p.engine)
    with p.factory() as db:
        victim = db.get(User, "victim-id")
        assert victim.username == "victim" and victim.password_hash == PASSWORD_HASH
        assert naive_utc(db.get(LoginSession, session_id).expires_at) == expires_at
        assert db.scalar(select(RefreshToken.token_hash)) == refresh_hash
        states = db.scalars(select(LoginProtectionState)).all()
        assert len(states) == 1 and states[0].id == 1
        assert states[0].alerts_queued == 0
        assert db.scalar(select(func.count()).select_from(LoginAttempt)) == 1
        assert db.scalar(select(func.count()).select_from(LoginProtectionAttempt)) == 0


def test_legacy_failure_count_is_imported_once_and_expired_lock_does_not_resurrect(
    protection,
):
    p = protection
    with p.factory.begin() as db:
        db.get(User, "victim-id").failed_login_attempts = 4
    assert p.login() is None
    assert p.budget("victim").failed_count == 5
    p.clock.now += timedelta(minutes=p.settings.lockout_duration_minutes + 1)
    assert p.login() is None
    assert p.budget("victim").failed_count == 1
    assert p.budget("victim").locked_until is None
    # A stale legacy mirror must not overwrite an already established budget.
    with p.factory.begin() as db:
        db.get(User, "victim-id").failed_login_attempts = 4
    assert p.login() is None
    assert p.budget("victim").failed_count == 2
    assert p.budget("victim").locked_until is None
    assert p.login(password=PASSWORD)
    with p.factory() as db:
        victim = db.get(User, "victim-id")
        assert victim.failed_login_attempts == 0 and victim.locked_until is None


def test_live_legacy_lock_is_imported_and_expires_without_extending(protection):
    p = protection
    deadline = p.clock.now + timedelta(minutes=10)
    with p.factory.begin() as db:
        victim = db.get(User, "victim-id")
        victim.failed_login_attempts = 5
        victim.locked_until = deadline
    assert p.login(password=PASSWORD) is None
    assert naive_utc(p.budget("victim").locked_until) == deadline
    p.clock.now = deadline + timedelta(seconds=1)
    assert p.login(password=PASSWORD)
    with p.factory() as db:
        victim = db.get(User, "victim-id")
        assert victim.failed_login_attempts == 0 and victim.locked_until is None


def enable_policy_mfa(protection, monkeypatch):
    with protection.factory.begin() as db:
        db.get(User, "victim-id").totp_secret = "enabled-for-policy-test"

    def invalid_factor(*_args, **_kwargs):
        raise AuthenticationError("Secondo fattore non valido")

    monkeypatch.setattr(AccountService, "factor", invalid_factor)

    def reject_factor(token, ip="192.0.2.1"):
        with protection.factory() as db:
            with pytest.raises(AuthenticationError, match="Secondo fattore non valido"):
                AccountService(db, protection.settings).verify_challenge(
                    token, "000000", None, {"ip_address": ip}
                )
            db.commit()

    return reject_factor


def test_password_success_before_mfa_resets_username_but_preserves_ip_evidence(
    protection, monkeypatch
):
    p = protection
    reject_factor = enable_policy_mfa(p, monkeypatch)
    assert p.login() is None
    challenge = p.login(password=PASSWORD)
    assert challenge["mfa_required"]
    assert p.budget("victim").failed_count == 0
    reject_factor(challenge["challenge_token"])
    assert p.budget("victim").failed_count == 0
    with p.factory() as db:
        source_budget = db.scalar(
            select(LoginProtectionBudget).where(LoginProtectionBudget.kind == "ip")
        )
        assert source_budget.failed_count == 1 and source_budget.locked_until is None
        outcomes = db.scalars(select(LoginProtectionAttempt.outcome)).all()
        assert outcomes.count("invalid") == 1
        assert outcomes.count("factor_invalid") == 1


def test_mfa_failures_accumulate_across_password_verified_challenges_and_lock_account(
    protection, monkeypatch
):
    p = protection
    reject_factor = enable_policy_mfa(p, monkeypatch)
    first = p.login(password=PASSWORD)["challenge_token"]
    for _ in range(2):
        reject_factor(first)
    second = p.login(password=PASSWORD)["challenge_token"]
    for _ in range(3):
        reject_factor(second)
    assert p.login(password=PASSWORD, ip="203.0.113.20") is None
    with p.factory() as db:
        key = "factor:" + LoginProtection(db, p.settings).username_key("victim")
        budget = db.get(LoginProtectionBudget, key)
        assert budget.failed_count == 5
        assert naive_utc(budget.locked_until) == p.clock.now + timedelta(minutes=15)
        source_budgets = db.scalars(
            select(LoginProtectionBudget).where(LoginProtectionBudget.kind == "ip")
        ).all()
        assert all(row.failed_count == 0 for row in source_budgets)
        outcomes = db.scalars(select(LoginProtectionAttempt.outcome)).all()
        assert outcomes.count("invalid") == 0
        assert outcomes.count("factor_invalid") == 5
    LoginProtectionWorker(p.factory, p.settings).run_once()
    with p.factory() as db:
        assert (
            db.scalar(
                select(func.count())
                .select_from(LoginProtectionAlert)
                .where(LoginProtectionAlert.kind == "distributed")
            )
            == 0
        )
