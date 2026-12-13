"""Username and email share a single login flow, including its limits."""

import pytest
from sqlalchemy import select

from app.auth_service import AuthService
from app.models import LoginAttempt, LoginSession, User

ADDRESS = "owner.with.a.long.address+desk@example.com"
PASSWORD = "Quercia!Viola7Sentiero"


def login(client, identifier, password=PASSWORD):
    return client.post(
        "/api/auth/login", json={"username": identifier, "password": password}
    )


@pytest.fixture
def account(client):
    response = client.post(
        "/api/auth/register",
        json={"username": "DeskOwner", "password": PASSWORD, "email": ADDRESS},
    )
    assert response.status_code == 200
    with client.app.state.SessionLocal.begin() as db:
        user = db.scalar(select(User))
        user.email_verified = True
        user.pending_email = None
    return client


def test_same_account_long_address_and_case_sensitive_username(account):
    for identifier in ("DeskOwner", "  " + ADDRESS.upper() + "  "):
        response = login(account, identifier)
        assert response.status_code == 200
        headers = {"Authorization": "Bearer " + response.json()["access_token"]}
        profile = account.get("/api/auth/me", headers=headers).json()
        assert profile["username"] == "DeskOwner"
        assert profile["email"] == ADDRESS
    assert login(account, "deskowner").status_code == 401
    assert login(account, "missing@example.com").status_code == 401
    with account.app.state.SessionLocal() as db:
        assert set(db.scalars(select(LoginAttempt.username))) == {
            "DeskOwner",
            "<unknown>",
        }


def test_email_is_not_a_valid_registration_name(client):
    for route in ("register", "bootstrap"):
        assert (
            client.post(
                "/api/auth/" + route,
                json={"username": "owner@example.com", "password": PASSWORD},
            ).status_code
            == 422
        )


def test_optional_email_login_still_requires_verification(client):
    assert (
        client.post(
            "/api/auth/register",
            json={"username": "DeskOwner", "password": PASSWORD, "email": ADDRESS},
        ).status_code
        == 200
    )
    assert login(client, ADDRESS).status_code == 403
    assert login(client, "DeskOwner").status_code == 200


def test_pending_and_replaced_addresses_cannot_log_in(account):
    with account.app.state.SessionLocal.begin() as db:
        db.scalar(select(User)).pending_email = "new@example.com"
    assert login(account, "new@example.com").status_code == 401
    assert login(account, ADDRESS).status_code == 200
    with account.app.state.SessionLocal.begin() as db:
        user = db.scalar(select(User))
        user.email, user.pending_email = user.pending_email, None
    assert login(account, ADDRESS).status_code == 401
    assert login(account, "new@example.com").status_code == 200


def test_address_changed_before_lock_is_rechecked(account, monkeypatch):
    lock_user = AuthService._lock_user

    def change_address(service, user_id):
        user = lock_user(service, user_id)
        user.email = "replacement@example.com"
        return user

    monkeypatch.setattr(AuthService, "_lock_user", change_address)
    assert login(account, ADDRESS).status_code == 401
    with account.app.state.SessionLocal() as db:
        assert db.scalar(select(LoginSession)) is None


def test_email_login_does_not_skip_second_factor(account):
    with account.app.state.SessionLocal.begin() as db:
        db.scalar(select(User)).totp_secret = "configured"
    response = login(account, ADDRESS)
    assert response.status_code == 202
    assert response.json()["mfa_required"]
    assert "access_token" not in response.json()
    with account.app.state.SessionLocal() as db:
        assert db.scalar(select(LoginSession)) is None


def test_http_limit_is_shared_by_username_and_email(account):
    settings = account.app.state.settings
    settings.rate_limit_enabled = True
    settings.rate_limit_login = 2
    assert login(account, "DeskOwner", "incorrect").status_code == 401
    assert login(account, ADDRESS.upper(), "incorrect").status_code == 401
    limited = login(account, ADDRESS)
    assert limited.status_code == 429
    assert int(limited.headers["Retry-After"]) > 0
