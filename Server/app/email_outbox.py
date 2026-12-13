"""Single-process durable email queue. Delivery runs outside DB transactions."""

import asyncio
import json
import logging
import secrets
import smtplib
import ssl
import subprocess
from datetime import timedelta
from email.message import EmailMessage
from email.utils import formatdate

from fastapi import HTTPException
from prometheus_client import Counter, Gauge
from sqlalchemy import func, select, update

from app.account_service import (
    EMAIL_VERIFICATION_MINUTES,
    EMAIL_VERIFICATION_TTL,
    decrypt,
    encrypt,
    verification_is_current,
)
from app.auth_service import AuthService
from app.models import (
    BootstrapLock,
    EmailJob,
    EmailVerification,
    PasswordResetToken,
    User,
)
from app.registration import registration_deadline, registration_expired
from app.security import hash_secret
from app.timeutils import naive_utc, utc_now

logger = logging.getLogger(__name__)


class OutboxFull(HTTPException):
    def __init__(self):
        super().__init__(503, "Servizio email non disponibile")


def enqueue(db, settings, kind, payload):
    if not settings.email_available:
        raise HTTPException(503, "Servizio email non disponibile")
    # Serialize queue capacity checks; registration already uses this same singleton.
    db.execute(update(BootstrapLock).where(BootstrapLock.id == 1).values(id=1))
    count = db.scalar(
        select(func.count())
        .select_from(EmailJob)
        .where(EmailJob.status.in_(["pending", "sending"]))
    )
    if count >= settings.email_outbox_limit:
        raise OutboxFull()
    job = EmailJob(
        id=secrets.token_urlsafe(16),
        kind=kind,
        payload=encrypt(settings, json.dumps(payload)),
        next_attempt_at=utc_now(),
    )
    db.add(job)
    db.flush()
    return job


def notification(db, settings, email, text):
    if email and settings.email_available:
        try:
            enqueue(db, settings, "notification", {"email": email, "body": text})
        except OutboxFull:
            # Capacity is checked before insertion: the transaction remains usable.
            # Security changes must commit even when their advisory email cannot fit.
            logger.warning(
                "Security notification omitted: email outbox capacity reached"
            )


class EmailOutbox:
    def __init__(self, factory, settings, metrics):
        self.factory, self.settings = factory, settings
        self.stop_event = asyncio.Event()
        self.task = None
        self.attempts = Counter(
            "mydesk_email_attempts_total", "Email attempts", registry=metrics.registry
        )
        self.failures = Counter(
            "mydesk_email_failures_total", "Email failures", registry=metrics.registry
        )
        self.pending = Gauge(
            "mydesk_email_pending", "Pending email jobs", registry=metrics.registry
        )

    async def start(self):
        if not self.settings.email_available:
            return
        with self.factory.begin() as db:
            db.execute(
                update(EmailJob)
                .where(EmailJob.status == "sending", EmailJob.attempts < 3)
                .values(status="pending")
            )
            db.execute(
                update(EmailJob)
                .where(EmailJob.status == "sending", EmailJob.attempts >= 3)
                .values(status="failed", payload=None, token_hash=None)
            )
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
                worked = await asyncio.to_thread(self.process_one)
            except Exception as error:
                logger.error(
                    "Email consumer failure", extra={"error_type": type(error).__name__}
                )
                worked = False
            if not worked:
                try:
                    await asyncio.wait_for(self.stop_event.wait(), 1)
                except TimeoutError:
                    pass

    def finish(self, job, status):
        job.status = status
        job.payload = None
        job.token_hash = None

    def process_one(self):
        with self.factory.begin() as db:
            self.pending.set(
                db.scalar(
                    select(func.count())
                    .select_from(EmailJob)
                    .where(EmailJob.status.in_(["pending", "sending"]))
                )
            )
            job = db.scalar(
                select(EmailJob)
                .where(
                    EmailJob.status == "pending", EmailJob.next_attempt_at <= utc_now()
                )
                .order_by(EmailJob.next_attempt_at, EmailJob.id)
                .limit(1)
            )
            if not job:
                return False
            payload = json.loads(decrypt(self.settings, job.payload))
            if job.kind == "reset" and not job.token_hash:
                user = db.scalar(
                    select(User).where(
                        User.email == payload["email"],
                        User.email_verified.is_(True),
                        User.is_active.is_(True),
                    )
                )
                if not user:
                    self.finish(job, "discarded")
                    return True
                service = AuthService(db, self.settings)
                user = service._lock_user(user.id)
                if (
                    not user.is_active
                    or not user.email_verified
                    or user.email != payload["email"]
                ):
                    self.finish(job, "discarded")
                    return True
                token = service.create_password_reset_token(user.id)
                job.token_hash = hash_secret(token)
                minutes = self.settings.password_reset_ttl_minutes
                duration = "1 minuto" if minutes == 1 else f"{minutes} minuti"
                payload["body"] = (
                    f"Reimposta la password ({duration}): "
                    f"{self.settings.public_base_url.rstrip('/')}/#reset={token}"
                )
                job.payload = encrypt(self.settings, json.dumps(payload))
                db.flush()
            if job.token_hash:
                model = PasswordResetToken if job.kind == "reset" else EmailVerification
                valid = db.scalar(
                    select(model).where(
                        model.token_hash == job.token_hash,
                        model.used_at.is_(None),
                        model.expires_at > utc_now(),
                    )
                )
                if model is EmailVerification and valid:
                    owner = db.get(User, valid.user_id)
                    now = utc_now()
                    if (
                        not owner
                        or registration_expired(owner, self.settings, now)
                        or not verification_is_current(valid, now)
                    ):
                        self.finish(job, "discarded")
                        return True
                if not valid:
                    self.finish(job, "discarded")
                    return True
            job.status = "sending"
            # Count before delivery, so a crash cannot reset the attempt budget.
            job.attempts += 1
            job.next_attempt_at = utc_now() + timedelta(
                seconds=60 if job.attempts == 1 else 300
            )
            job_id = job.id
        # Committed token/message survive a crash and retries.
        success = False
        self.attempts.inc()
        try:
            self.send(payload["email"], payload["body"], job_id)
            success = True
        except Exception as error:
            self.failures.inc()
            logger.warning(
                "Email delivery failed", extra={"error_type": type(error).__name__}
            )
        with self.factory.begin() as db:
            job = db.get(EmailJob, job_id, with_for_update=True)
            if not job or job.status != "sending":
                # Cleanup may have discarded the job during delivery.
                return True
            if success or job.attempts >= 3:
                self.finish(job, "sent" if success else "failed")
            else:
                job.status = "pending"
                job.next_attempt_at = utc_now() + timedelta(
                    seconds=60 if job.attempts == 1 else 300
                )
        return True

    def send(self, recipient, body, job_id):
        settings = self.settings
        message = EmailMessage()
        message["From"] = settings.smtp_from
        message["To"] = recipient
        message["Subject"] = "RemotePocket — sicurezza account"
        message["Date"] = formatdate(usegmt=True)
        domain = message["From"].addresses[0].domain
        message["Message-ID"] = f"<{job_id}@{domain}>"
        message.set_content(body, cte="quoted-printable")
        if settings.email_transport == "sendmail":
            # -t derives recipients from headers. Never pass user data as arguments.
            if len(message["To"].addresses) != 1 or message["To"].defects:
                raise ValueError("Expected one email recipient")
            subprocess.run(
                [str(settings.sendmail_path), "-t", "-i"],
                input=message.as_bytes(),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"},
                timeout=10,
                check=True,
                shell=False,
            )
            return
        context = ssl.create_default_context()
        connection = (
            smtplib.SMTP_SSL(
                settings.smtp_host, settings.smtp_port, timeout=10, context=context
            )
            if settings.smtp_tls == "ssl"
            else smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=10)
        )
        with connection as smtp:
            if settings.smtp_tls == "starttls":
                smtp.starttls(context=context)
            if settings.smtp_username:
                smtp.login(settings.smtp_username, settings.smtp_password)
            smtp.send_message(message)


def queue_verification(db, settings, user):
    email = user.pending_email
    if not email:
        raise ValueError("Nessun indirizzo in attesa")
    previous_issue = db.scalar(
        select(func.max(EmailVerification.issued_at)).where(
            EmailVerification.user_id == user.id
        )
    )
    now = utc_now()
    deadline = registration_deadline(user, settings)
    if deadline is not None and deadline <= now:
        return
    expires_at = now + EMAIL_VERIFICATION_TTL
    confirmation = f"Apri il link e conferma nella console entro {EMAIL_VERIFICATION_MINUTES} minuti."
    if deadline is not None and deadline < expires_at:
        expires_at = deadline
        confirmation = f"Apri il link e conferma nella console prima del {deadline:%d/%m/%Y alle %H:%M:%S} UTC."
    if (
        settings.rate_limit_enabled
        and previous_issue
        and naive_utc(previous_issue) + timedelta(seconds=60) > now
    ):
        raise HTTPException(
            429,
            "Attendi almeno 60 secondi prima del reinvio",
            headers={"Retry-After": "60"},
        )
    db.execute(
        update(EmailVerification)
        .where(EmailVerification.user_id == user.id)
        .values(used_at=now)
    )
    token = secrets.token_urlsafe(32)
    digest = hash_secret(token)
    db.add(
        EmailVerification(
            id=secrets.token_urlsafe(16),
            user_id=user.id,
            email=email,
            token_hash=digest,
            issued_at=now,
            expires_at=expires_at,
        )
    )
    job = enqueue(
        db,
        settings,
        "verification",
        {
            "email": email,
            "body": (
                f"Conferma il tuo indirizzo email per l'account RemotePocket {user.username}.\n"
                "Se non hai richiesto la registrazione o il cambio di indirizzo, "
                "ignora questo messaggio.\n\n"
                f"{confirmation} "
                "Il link funziona una sola volta.\n"
                f"{settings.public_base_url.rstrip('/')}/#verify={token}"
            ),
        },
    )
    job.token_hash = digest
