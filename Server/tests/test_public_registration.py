"""Public sign-up must not grant access before mailbox confirmation."""

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

import pyotp
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import func, inspect, select, text

from app.account_service import AccountService, decrypt
from app.config import Settings
from app.database import init_db
from app.models import (
    AuditLog,
    EmailJob,
    EmailVerification,
    LoginAttempt,
    LoginSession,
    MfaChallenge,
    PasswordHistory,
    User,
)
from app.registration import cleanup_expired_registrations
from app.timeutils import naive_utc, utc_now

CREDENTIALS = {"username": "visitor", "password": "Quercia!Viola7Sentiero"}
ADDRESS = "visitor@example.com"
SIGNUP = {**CREDENTIALS, "email": ADDRESS}
RESEND = "/api/auth/registration-verification-request"


@pytest.fixture
def public(client):
    # Configure the outbox after startup so no test message leaves the database.
    settings = client.app.state.settings
    settings.registration_mode = "public"
    settings.encryption_key = Fernet.generate_key().decode()
    settings.smtp_host = "localhost"
    settings.smtp_from = "desk@example.com"
    settings.rate_limit_enabled = False
    return client


def latest_link(client):
    with client.app.state.SessionLocal() as db:
        job = db.scalar(
            select(EmailJob)
            .where(EmailJob.kind == "verification")
            .order_by(EmailJob.next_attempt_at.desc())
        )
        payload = json.loads(decrypt(client.app.state.settings, job.payload))
        assert payload["email"] == ADDRESS
        assert CREDENTIALS["username"] in payload["body"]
        assert CREDENTIALS["password"] not in payload["body"]
        assert "Apri il link e conferma" in payload["body"]
        return payload["body"].split("#verify=")[1]


def verify(client, token):
    return client.post("/api/auth/email-verify", json={"token": token}).status_code


def test_unverified_account_ttl_is_configurable_in_dotenv(tmp_path, monkeypatch):
    key = "MYDESK_UNVERIFIED_ACCOUNT_TTL_MINUTES"
    monkeypatch.delenv(key, raising=False)
    assert Settings(_env_file=None).unverified_account_ttl_minutes == 30
    env = tmp_path / ".env"
    env.write_text(f"{key}=7\n")
    assert Settings(_env_file=env).unverified_account_ttl_minutes == 7
    env.write_text(f"{key}=0\n")
    with pytest.raises(ValidationError):
        Settings(_env_file=env)


def test_worker_deletes_only_after_30_minutes_and_frees_identity(public, monkeypatch):
    state = public.app.state
    assert public.post("/api/auth/bootstrap", json=SIGNUP).status_code == 202
    original = latest_link(public)
    assert (
        public.post(
            "/api/auth/login", json={**CREDENTIALS, "password": "BadPassword4!"}
        ).status_code
        == 401
    )
    with state.SessionLocal() as db:
        user = db.scalar(select(User))
        assert user.registration_pending
        deadline = naive_utc(user.created_at) + timedelta(minutes=30)
        old_id = user.id
        job = db.scalar(select(EmailJob))
        assert (
            "entro 10 minuti"
            in json.loads(decrypt(state.settings, job.payload))["body"]
        )
    state.settings.smtp_host = ""
    clock = deadline - timedelta(microseconds=1)
    monkeypatch.setattr("app.login_protection.utc_now", lambda: clock)
    state.login_protection_worker.run_once()
    with state.SessionLocal() as db:
        assert db.get(User, old_id)
    clock = deadline
    state.login_protection_worker.run_once()
    state.login_protection_worker.run_once()
    with state.SessionLocal() as db:
        for model in (User, EmailVerification, PasswordHistory):
            assert db.scalar(select(model)) is None
        job = db.scalar(select(EmailJob))
        assert (
            job.status == "discarded" and job.payload is None and job.token_hash is None
        )
        attempt = db.scalar(select(LoginAttempt))
        assert attempt.user_id is None and attempt.username == "<unknown>"
        assert db.scalars(
            select(AuditLog.event_payload_json).where(
                AuditLog.event_type == "registrations_expired"
            )
        ).all() == [{"count": 1}]
    assert public.get("/api/auth/config").json()["bootstrap_available"]
    state.settings.smtp_host = "localhost"
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    assert verify(public, original) == 400
    assert verify(public, latest_link(public)) == 200
    with state.SessionLocal() as db:
        assert db.scalar(select(User.id)) != old_id


def test_late_resend_cannot_extend_signup_or_bypass_worker_interval(
    public, monkeypatch
):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    with state.SessionLocal() as db:
        created = naive_utc(db.scalar(select(User.created_at)))
    clock = created + timedelta(minutes=29)
    for module in ("email_outbox", "account_service", "routes.account"):
        monkeypatch.setattr(f"app.{module}.utc_now", lambda: clock)
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    token = latest_link(public)
    with state.SessionLocal() as db:
        latest = db.scalar(select(func.max(EmailVerification.expires_at)))
        assert naive_utc(latest) == created + timedelta(minutes=30)
    clock += timedelta(minutes=1)
    assert verify(public, token) == 400
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    with state.SessionLocal() as db:
        assert db.scalar(select(func.count(EmailVerification.id))) == 2
        assert db.scalar(select(User)).registration_pending


def test_shorter_ttl_applies_to_pending_links_and_smtp(public, monkeypatch):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    token = latest_link(public)
    state.settings.unverified_account_ttl_minutes = 2
    assert public.get("/api/auth/config").json()["unverified_account_ttl_minutes"] == 2
    with state.SessionLocal() as db:
        deadline = naive_utc(db.scalar(select(User.created_at))) + timedelta(minutes=2)
    for module in ("email_outbox", "account_service", "login_protection"):
        monkeypatch.setattr(f"app.{module}.utc_now", lambda: deadline)
    assert verify(public, token) == 400
    monkeypatch.setattr(
        state.email_outbox, "send", lambda *_: pytest.fail("Expired signup sent")
    )
    assert state.email_outbox.process_one()
    state.login_protection_worker.run_once()
    with state.SessionLocal() as db:
        assert db.scalar(select(User)) is None


def test_confirmed_email_change_and_local_accounts_survive_cleanup(public):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    assert verify(public, latest_link(public)) == 200
    login = public.post("/api/auth/login", json=CREDENTIALS).json()
    headers = {"Authorization": "Bearer " + login["access_token"]}
    change = {"password": CREDENTIALS["password"], "email": "new@example.com"}
    assert (
        public.post(
            "/api/auth/email-change-request", headers=headers, json=change
        ).status_code
        == 200
    )
    state.settings.registration_mode = "local"
    assert signup(public, 2).status_code == 200
    state.settings.registration_mode = "public"
    assert signup(public, 3).status_code == 202
    with state.SessionLocal.begin() as db:
        assert (
            cleanup_expired_registrations(
                db, state.settings, utc_now() + timedelta(days=1)
            )
            == 1
        )
    with state.SessionLocal() as db:
        users = {u.username: u for u in db.scalars(select(User))}
        assert set(users) == {"visitor", "person2"}
        assert users["visitor"].pending_email == "new@example.com"
        assert not any(u.registration_pending for u in users.values())
    assert public.get("/api/auth/me", headers=headers).status_code == 200


def test_cleanup_after_token_lookup_gives_a_clean_denial(public, monkeypatch):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    token = latest_link(public)
    looked_up, resume = Event(), Event()
    original_lock = AccountService._lock_user

    def wait_before_lock(service, user_id):
        looked_up.set()
        assert resume.wait(10)
        return original_lock(service, user_id)

    monkeypatch.setattr(AccountService, "_lock_user", wait_before_lock)
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(verify, public, token)
        try:
            assert looked_up.wait(10)
            with state.SessionLocal.begin() as db:
                assert (
                    cleanup_expired_registrations(
                        db, state.settings, utc_now() + timedelta(minutes=31)
                    )
                    == 1
                )
        finally:
            resume.set()
        assert result.result(timeout=10) == 400


def test_cleanup_discards_smtp_retry_in_flight(public, monkeypatch):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202

    def expire_during_send(*_):
        with state.SessionLocal.begin() as db:
            cleanup_expired_registrations(
                db, state.settings, utc_now() + timedelta(minutes=31)
            )
        raise TimeoutError

    monkeypatch.setattr(state.email_outbox, "send", expire_during_send)
    assert state.email_outbox.process_one()
    with state.SessionLocal() as db:
        job = db.scalar(select(EmailJob))
        assert job.status == "discarded" and job.payload is None
        assert db.scalar(select(User)) is None


def test_cleanup_is_bounded_and_preserves_accounts_with_login_history(public):
    state = public.app.state
    # Advance only the manual sweep. The real startup worker can still be
    # running while the fixture inserts this batch, especially on PostgreSQL.
    created = utc_now()
    sweep_time = created + timedelta(hours=1)
    with state.SessionLocal.begin() as db:
        for i in range(102):
            address = f"example{i}@example.com"
            db.add(
                User(
                    id=str(i),
                    username=f"example{i}",
                    email=address,
                    pending_email=address,
                    password_hash="unused",
                    created_at=created,
                    last_login_at=created if i == 0 else None,
                    registration_pending=True,
                )
            )
    for expected in [100, 1, 0]:
        with state.SessionLocal.begin() as db:
            assert (
                cleanup_expired_registrations(db, state.settings, sweep_time)
                == expected
            )
    with state.SessionLocal() as db:
        assert db.scalars(select(User.id)).all() == ["0"]


def test_migration_does_not_opt_existing_users_into_deletion(public):
    state = public.app.state
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    with state.db_engine.begin() as db:
        db.execute(text("DROP INDEX ix_users_registration_pending_created_at"))
        db.execute(text("ALTER TABLE users DROP COLUMN registration_pending"))
    init_db(state.db_engine)
    init_db(state.db_engine)
    with state.SessionLocal.begin() as db:
        assert (
            cleanup_expired_registrations(
                db, state.settings, utc_now() + timedelta(days=1)
            )
            == 0
        )
        assert not db.scalar(select(User)).registration_pending


def signup(client, number, endpoint="register"):
    return client.post(
        "/api/auth/" + endpoint,
        json={
            **SIGNUP,
            "username": f"person{number}",
            "email": f"person{number}@example.com",
        },
    )


def test_signup_and_bootstrap_share_ip_limit_and_report_remaining(public):
    public.app.state.settings.rate_limit_enabled = True
    with TestClient(public.app, client=("192.0.2.1", 1000)) as source:
        for number, path in enumerate(["bootstrap", "register", "register"]):
            result = signup(source, number, path)
            assert result.status_code == 202
            assert result.headers["x-ratelimit-remaining"] == str(2 - number)
        source.headers["X-Forwarded-For"] = "192.0.2.200"
        for path in ("register", "bootstrap"):
            result = signup(source, 4, path)
            assert result.status_code == 429
            assert result.headers["x-ratelimit-remaining"] == "0"
            assert 0 < int(result.headers["retry-after"]) <= 3600
    with public.app.state.SessionLocal() as db:
        assert len(db.scalars(select(User)).all()) == 3
        assert len(db.scalars(select(EmailJob)).all()) == 3
    with TestClient(public.app, client=("192.0.2.2", 1000)) as other:
        assert signup(other, 4).status_code == 202


def test_signup_groups_ipv6_addresses_and_counts_invalid_attempts(public):
    settings = public.app.state.settings
    settings.rate_limit_enabled = True
    settings.rate_limit_register = 1
    with TestClient(public.app, client=("2001:db8:1::1", 1000)) as first:
        assert first.post("/api/auth/bootstrap", json=CREDENTIALS).status_code == 400
    with TestClient(public.app, client=("2001:db8:1::abcd", 1001)) as same:
        assert signup(same, 1).status_code == 429
    with TestClient(public.app, client=("2001:db8:2::1", 1002)) as other:
        assert signup(other, 1).status_code == 202


def test_public_signup_global_limit_survives_ip_changes_and_reopens(
    public, monkeypatch
):
    import time
    from types import SimpleNamespace

    import limits.storage.memory

    settings = public.app.state.settings
    settings.rate_limit_enabled = True
    settings.rate_limit_register_global = 1
    clock = time.time()
    monkeypatch.setattr(
        limits.storage.memory, "time", SimpleNamespace(time=lambda: clock)
    )
    assert public.post("/api/auth/register", json=CREDENTIALS).status_code == 400
    assert public.post("/api/auth/bootstrap", json=SIGNUP).status_code == 202
    token = latest_link(public)
    with TestClient(public.app, client=("192.0.2.4", 1000)) as other:
        blocked = signup(other, 1)
        assert blocked.status_code == 429
        assert blocked.headers["x-ratelimit-limit"] == "1"
        assert blocked.headers["x-ratelimit-remaining"] == "0"
        assert 0 < int(blocked.headers["retry-after"]) <= 600
        assert verify(public, token) == 200
        assert public.post("/api/auth/login", json=CREDENTIALS).status_code == 200
        clock += 601
        assert signup(other, 1).status_code == 202


@pytest.mark.parametrize("seconds,expected", [(599, 200), (600, 400), (601, 400)])
def test_verification_deadline_is_exactly_ten_minutes(
    public, monkeypatch, seconds, expected
):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    with public.app.state.SessionLocal() as db:
        entry = db.scalar(select(EmailVerification))
        issued = naive_utc(entry.issued_at)
        assert naive_utc(entry.expires_at) == issued + timedelta(minutes=10)
    monkeypatch.setattr(
        "app.account_service.utc_now", lambda: issued + timedelta(seconds=seconds)
    )
    assert verify(public, latest_link(public)) == expected


def test_old_registration_links_cannot_be_used_or_mailed_after_upgrade(
    public, monkeypatch
):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    old = latest_link(public)
    engine = public.app.state.db_engine
    with engine.begin() as db:
        db.execute(text("ALTER TABLE email_verifications DROP COLUMN issued_at"))
    init_db(engine)
    init_db(engine)
    columns = inspect(engine).get_columns("email_verifications")
    issued = next(column for column in columns if column["name"] == "issued_at")
    assert issued["nullable"]
    expected = EmailVerification.issued_at.type.compile(dialect=engine.dialect)
    assert issued["type"].compile(dialect=engine.dialect) == expected
    assert verify(public, old) == 400
    outbox = public.app.state.email_outbox
    monkeypatch.setattr(outbox, "send", lambda *_: pytest.fail("Legacy link sent"))
    assert outbox.process_one()
    with public.app.state.SessionLocal() as db:
        assert db.scalar(select(EmailJob)).status == "discarded"
    public.app.state.settings.rate_limit_enabled = True
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    assert verify(public, latest_link(public)) == 200


@pytest.mark.parametrize("environment", ["staging", "prod"])
def test_local_signup_is_restricted_to_development(environment):
    settings = Settings(
        _env_file=None,
        environment=environment,
        encryption_key=Fernet.generate_key().decode(),
        public_base_url="https://desk.example.com",
        database_url="postgresql+psycopg2://db/test",
        cors_allowed_origins="https://desk.example.com",
        check_password_breaches=True,
        rate_limit_enabled=True,
    )
    assert settings.registration_mode == "public" and settings.require_verified_email
    with pytest.raises(ValidationError, match="restricted to development"):
        Settings(_env_file=None, environment=environment, registration_mode="local")


def test_new_registration_has_full_confirmation_window(public):
    before = utc_now()
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    with public.app.state.SessionLocal() as db:
        user = db.scalars(select(User)).one()
        verification = db.scalars(select(EmailVerification)).one()
        assert before <= naive_utc(user.created_at) <= utc_now()
        issued = naive_utc(verification.issued_at)
        assert before <= issued <= utc_now()
        assert naive_utc(verification.expires_at) - issued == timedelta(minutes=10)


@pytest.mark.parametrize("path", ["/api/auth/bootstrap", "/api/auth/register"])
@pytest.mark.parametrize("identifier", [CREDENTIALS["username"], ADDRESS.upper()])
def test_confirmation_required_before_any_session(public, path, identifier):
    config = public.get("/api/auth/config").json()
    assert config["email_verification_required"] and config["email_available"]
    assert public.post(path, json=CREDENTIALS).status_code == 400
    assert public.post(path, json={**SIGNUP, "email": "invalid"}).status_code == 422
    response = public.post(path, json=SIGNUP)
    assert response.status_code == 202
    assert response.json()["verification_required"] is True
    assert set(response.json()) == {"message", "verification_required"}
    assert not public.get("/api/auth/config").json()["bootstrap_available"]
    credentials = {**CREDENTIALS, "username": identifier}
    wrong = public.post(
        "/api/auth/login", json={**credentials, "password": "WrongPassword9!"}
    )
    assert wrong.status_code == 401 and "code" not in wrong.json()
    login = public.post("/api/auth/login", json=credentials)
    assert login.status_code == 403
    assert login.json()["code"] == "email_verification_required"
    with public.app.state.SessionLocal() as db:
        assert db.scalar(select(LoginSession)) is None
        assert db.scalar(select(MfaChallenge)) is None
    token = latest_link(public)
    assert verify(public, token) == 200
    assert verify(public, token) == 400
    login = public.post("/api/auth/login", json=credentials)
    assert login.status_code == 200
    headers = {"Authorization": "Bearer " + login.json()["access_token"]}
    assert public.get("/api/auth/me", headers=headers).json()["email_verified"]


@pytest.mark.parametrize("path", ["/api/auth/bootstrap", "/api/auth/register"])
def test_no_signup_without_email_delivery(public, path):
    settings = public.app.state.settings
    settings.smtp_host = "  "
    assert not public.get("/api/auth/config").json()["email_available"]
    assert public.post(path, json=SIGNUP).status_code == 503
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 503
    with public.app.state.SessionLocal() as db:
        assert db.scalar(select(User)) is None
        assert db.scalar(select(EmailJob)) is None


def test_resend_rotates_only_pending_signup_links(public):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    first = latest_link(public)
    pending = public.post(RESEND, json={"email": " VISITOR@Example.com "})
    assert pending.status_code == 202
    second = latest_link(public)
    assert first != second and verify(public, first) == 400
    assert verify(public, second) == 200
    for email in (ADDRESS, "missing@example.com"):
        response = public.post(RESEND, json={"email": email})
        assert response.status_code == 202 and response.json() == pending.json()
    with public.app.state.SessionLocal() as db:
        assert len(db.scalars(select(EmailVerification)).all()) == 2


def test_expired_link_can_be_replaced_before_login(public):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    with public.app.state.SessionLocal.begin() as db:
        db.scalar(select(EmailVerification)).expires_at = utc_now() - timedelta(
            seconds=1
        )
    assert verify(public, latest_link(public)) == 400
    assert public.post("/api/auth/login", json=CREDENTIALS).status_code == 403
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    assert verify(public, latest_link(public)) == 200


def test_resend_shares_registration_limits(public):
    public.app.state.settings.rate_limit_enabled = True
    # An unsolicited resend must not block first registration of that address.
    unknown = public.post(RESEND, json={"email": ADDRESS})
    assert unknown.status_code == 202
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    first = latest_link(public)
    response = public.post(RESEND, json={"email": ADDRESS.upper()})
    assert response.status_code == 202 and response.json() == unknown.json()
    assert response.headers["x-ratelimit-remaining"] == "1"
    assert "retry-after" not in response.headers
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    throttled = public.post(RESEND, json={"email": "other@example.com"})
    assert throttled.status_code == 429 and "retry-after" in throttled.headers
    with public.app.state.SessionLocal() as db:
        assert len(db.scalars(select(EmailVerification)).all()) == 1
    assert verify(public, first) == 200


def test_full_outbox_keeps_previous_link_and_rolls_back_new_accounts(public):
    public.app.state.settings.email_outbox_limit = 1
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    original = latest_link(public)
    other = {**SIGNUP, "username": "other", "email": "other@example.com"}
    assert public.post("/api/auth/register", json=other).status_code == 503
    with public.app.state.SessionLocal() as db:
        assert db.scalar(select(User).where(User.username == "other")) is None
    assert public.post(RESEND, json={"email": ADDRESS}).status_code == 202
    assert verify(public, original) == 200


def test_existing_sessions_and_refresh_require_a_verified_address(public):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    assert verify(public, latest_link(public)) == 200
    login = public.post("/api/auth/login", json=CREDENTIALS).json()
    headers = {"Authorization": "Bearer " + login["access_token"]}
    change = {"password": CREDENTIALS["password"], "email": "new@example.com"}
    assert (
        public.post(
            "/api/auth/email-change-request", headers=headers, json=change
        ).status_code
        == 200
    )
    assert public.get("/api/auth/me", headers=headers).json()["email"] == ADDRESS
    with public.app.state.SessionLocal.begin() as db:
        db.scalar(select(User)).email_verified = False
    assert public.get("/api/auth/me", headers=headers).status_code == 401
    refresh = public.post(
        "/api/auth/refresh", json={"refresh_token": login["refresh_token"]}
    )
    assert refresh.status_code == 401


def test_unverified_account_cannot_start_or_complete_mfa(public):
    assert public.post("/api/auth/register", json=SIGNUP).status_code == 202
    assert verify(public, latest_link(public)) == 200
    login = public.post("/api/auth/login", json=CREDENTIALS).json()
    headers = {"Authorization": "Bearer " + login["access_token"]}
    setup = public.post(
        "/api/auth/mfa/setup",
        headers=headers,
        json={"password": CREDENTIALS["password"]},
    ).json()
    codes = public.post(
        "/api/auth/mfa/confirm",
        headers=headers,
        json={"code": pyotp.TOTP(setup["secret"]).now()},
    ).json()["recovery_codes"]
    challenge = public.post("/api/auth/login", json=CREDENTIALS).json()
    with public.app.state.SessionLocal.begin() as db:
        db.scalar(select(User)).email_verified = False
    assert public.post("/api/auth/login", json=CREDENTIALS).status_code == 403
    response = public.post(
        "/api/auth/mfa/verify",
        json={
            "challenge_token": challenge["challenge_token"],
            "recovery_code": codes[0],
        },
    )
    assert response.status_code == 401
    with public.app.state.SessionLocal() as db:
        assert len(db.scalars(select(MfaChallenge)).all()) == 1
