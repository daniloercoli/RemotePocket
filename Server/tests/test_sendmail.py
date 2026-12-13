import subprocess
import sys
from email import policy
from email.parser import BytesParser
from pathlib import Path
from unittest.mock import patch

import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError

from app.config import Settings
from app.email_outbox import EmailOutbox
from app.metrics import Metrics


def local_mail(**changes):
    values = {
        "email_transport": "sendmail",
        "sendmail_path": Path(sys.executable),
        "smtp_from": "remotepocket@example.org",
        "smtp_host": "",
        "encryption_key": Fernet.generate_key().decode(),
    }
    return Settings(_env_file=None, **(values | changes))


def test_sendmail_uses_fixed_arguments_and_private_stdin(monkeypatch):
    settings = local_mail()
    assert settings.email_available
    monkeypatch.setenv("MYDESK_SECRET_KEY", "not-for-the-mail-process")
    outbox = EmailOutbox(None, settings, Metrics())
    body = "Conferma l’indirizzo\n.\nhttps://portal.example.org/#verify=" + "a" * 90
    with patch("app.email_outbox.subprocess.run") as send:
        outbox.send("owner@example.org", body, "verify-1")
    send.assert_called_once()
    args, kwargs = send.call_args
    assert args == ([sys.executable, "-t", "-i"],)
    assert kwargs["check"] and not kwargs["shell"] and kwargs["timeout"] == 10
    assert "MYDESK_SECRET_KEY" not in kwargs["env"]
    mail = BytesParser(policy=policy.default).parsebytes(kwargs["input"])
    assert mail["To"] == "owner@example.org"
    assert mail["From"] == settings.smtp_from
    assert mail["Message-ID"] == "<verify-1@example.org>"
    assert mail["Date"]
    assert mail.get_content().rstrip() == body


def test_sendmail_requires_trusted_path_and_configured_sender(tmp_path):
    with pytest.raises(ValidationError):
        local_mail(sendmail_path="sendmail")
    with pytest.raises(ValidationError):
        local_mail(email_transport="invalid")
    assert not local_mail(sendmail_path=tmp_path / "missing").email_available
    assert not local_mail(smtp_from="").email_available
    assert not local_mail(encryption_key="").email_available
    assert not local_mail(email_transport="smtp").email_available


@pytest.mark.parametrize(
    "recipient",
    ["a@example.org,b@example.org", "a@example.org\nBcc: other@example.org"],
)
def test_sendmail_rejects_multiple_recipients(recipient):
    outbox = EmailOutbox(None, local_mail(), Metrics())
    with patch("app.email_outbox.subprocess.run") as send, pytest.raises(ValueError):
        outbox.send(recipient, "notice", "notice-1")
    send.assert_not_called()


@pytest.mark.parametrize(
    "failure",
    [
        subprocess.TimeoutExpired("sendmail", 10),
        subprocess.CalledProcessError(75, "sendmail"),
    ],
)
def test_sendmail_errors_reach_queue_without_smtp_fallback(failure):
    outbox = EmailOutbox(None, local_mail(), Metrics())
    with (
        patch("app.email_outbox.subprocess.run", side_effect=failure),
        patch("app.email_outbox.smtplib.SMTP") as smtp,
        pytest.raises(type(failure)),
    ):
        outbox.send("owner@example.org", "notice", "notice-1")
    smtp.assert_not_called()
