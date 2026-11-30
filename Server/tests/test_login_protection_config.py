"""Reject security policies that lose evidence or cannot queue an alert batch."""

import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError

from app.config import Settings


def settings(**changes):
    return Settings(
        _env_file=None,
        secret_key="test-secret-key-with-at-least-32-chars",
        monitoring_token="",
        **changes,
    )


@pytest.mark.parametrize(
    "window",
    [
        "login_window_minutes",
        "login_ip_window_minutes",
        "login_distributed_window_minutes",
    ],
)
def test_observation_windows_must_fit_retained_evidence(window):
    with pytest.raises(ValidationError, match="observation windows"):
        settings(login_attempt_retention_hours=1, **{window: 61})
    configured = settings(login_attempt_retention_hours=1, **{window: 60})
    assert getattr(configured, window) == 60


@pytest.mark.parametrize(
    "recipient",
    [
        "not-an-email",
        "operator@localhost",
        "operator@127.0.0.1",
        "operator@example.invalid",
    ],
)
def test_security_recipients_must_be_valid_email_addresses(recipient):
    with pytest.raises(ValidationError):
        settings(security_alert_recipients=recipient)


def test_security_recipient_count_is_bounded_after_deduplication():
    with pytest.raises(ValidationError, match="at most 10"):
        settings(
            security_alert_recipients=",".join(
                f"operator{index}@example.com" for index in range(11)
            )
        )
    configured = settings(
        security_alert_recipients=",".join(
            f"operator{index}@example.com" for index in range(10)
        )
    )
    assert len(configured.security_alert_recipients_list) == 10


def test_recipient_whitespace_case_and_duplicates_share_one_batch_slot():
    configured = settings(
        security_alert_recipients=(" OPERATOR@EXAMPLE.COM ,operator@example.com," * 6),
        security_notify_owner=False,
        email_outbox_limit=1,
    )
    assert configured.security_alert_recipients_list == ["operator@example.com"]


@pytest.mark.parametrize(
    "recipients,notify_owner,capacity",
    [
        ("operator@example.com", True, 1),
        ("one@example.com,two@example.com", False, 1),
        ("one@example.com,two@example.com", True, 2),
    ],
)
def test_outbox_must_fit_every_recipient_in_one_atomic_alert(
    recipients, notify_owner, capacity
):
    with pytest.raises(ValidationError, match="recipient batch"):
        settings(
            security_alert_recipients=recipients,
            security_notify_owner=notify_owner,
            email_outbox_limit=capacity,
        )


def test_small_smtp_outbox_supports_one_operator_when_owner_mail_is_disabled():
    configured = settings(
        encryption_key=Fernet.generate_key().decode(),
        smtp_host="smtp.example.com",
        smtp_from="security@example.com",
        security_alert_recipients="operator@example.com",
        security_notify_owner=False,
        email_outbox_limit=1,
    )
    assert configured.email_available
    assert configured.security_alert_recipients_list == ["operator@example.com"]
    assert configured.email_outbox_limit == 1
