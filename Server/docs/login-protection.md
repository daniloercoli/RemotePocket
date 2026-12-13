# Login protection

The server combines [nginx request and connection budgets](edge-protection.md),
short endpoint limits in Redis, and persistent password protection in the database.
All public password logins use `LoginProtection` through `AuthService`; reuse that
service when adding an authentication entry point. Keep one app instance/worker,
as required by the live device/session architecture.

## Decisions and responses

The login form accepts a username or verified email. After resolving the current
address, the server uses the account username for both identifiers. Switching
between them preserves existing password and MFA counters, lockouts and audit
keys. Unknown addresses use a normalized, HMAC-protected key.

| Scope | Default | Result |
| --- | --- | --- |
| Login requests | 5/minute/IP, fixed window | HTTP 429 with `Retry-After` |
| Username, including nonexistent names | 5 bad passwords within 15 minutes of the first failure | Login blocked for 15 minutes |
| Source IP across usernames | 20 bad passwords in a rolling 15 minutes | Login blocked from that IP for 15 minutes |
| Distributed attack | 100 bad passwords, at least 10 names and 5 source IPs in a rolling 15 minutes | Audit and deferred security notification; no global lock |
| Account second factor | 5 failures within 15 minutes, across challenges | Login blocked for 15 minutes |
| Concurrent password verification | 4 checks in this process | Immediate HTTP 503 with `Retry-After: 1` when full |

All password denials, including nonexistent, inactive and locked accounts, retain
the generic `401 Invalid credentials` response. A locked or missing account still
performs one Argon2 check; the process gate bounds concurrent work. HTTP endpoint
limits and nginx limits are separate and may reject the request first.

Requests already blocked do not extend the block, count as new password failures,
or spend another username's failure budget when the source IP is blocked. A
correct password clears only the password budget for its username; IP evidence
and distributed evidence remain. Second-factor failures have a separate budget,
so requesting another password-verified challenge cannot erase them. A completed
login or password recovery clears that account's password and factor budgets.
Factor failures do not feed IP password-spray or distributed-password detection.

These blocks affect new logins. They do not revoke existing browser or remote
sessions, disconnect devices, or ban the IP at the host firewall. An attacker can
still deliberately cause a temporary account lock. Recovery retains its separate
IP/recipient limits. MFA remains optional. In [public mode](../README.md#public-registration),
a valid password for an unverified account returns `403 email_verification_required`
before the server creates an MFA challenge or session.

Client IPs come from the trusted proxy chain described in the edge guide. IPv6
addresses are canonicalized and IPv4-mapped IPv6 addresses share the IPv4 budget.
Users behind one NAT share an IP budget. Unknown/non-address peers in local tests
have no IP aggregation, but username and endpoint budgets still apply.

## Persistent state and upgrade

Budgets, attack evidence and pending notices live in separate
`login_protection_*` tables. Row locks and conflict-safe inserts serialize updates
on PostgreSQL; SQLite development uses its write serialization. Existing user
lockout columns remain compatibility mirrors. Existing account failure counts and
active locks are imported when first touched, without extending an active lock.

Startup validates the existing schema before any DDL, then adds only these four
new tables and their singleton state. Existing users, credentials and sessions
are preserved. Older incomplete schemas are still rejected. Back up the database
before updating an installation; keep the signing key stable, since it also keys
the username HMACs.

New attack evidence stores an HMAC of the case-sensitive username, UTC timestamp,
normalized IP and outcome. It contains no supplied password or cleartext username.
Legacy `LoginAttempt` entries for unknown names now use `<unknown>`; known-account
history and the general audit trail can still identify the owning account.

A maintenance pass runs about once a minute, even when SMTP is unavailable. It
detects distributed attacks, processes up to 10 pending alert groups, and prunes
expired evidence and stale unlocked budgets in batches of 500, up to 10,000 rows
per table/pass. The default attempt retention is 24 hours; cleanup is best effort
and can lag after an outage or sustained abuse. Active locks survive cleanup.
The general audit trail has its existing retention behavior and is not removed
by this cleanup.

## Security notifications

Set `MYDESK_SECURITY_ALERT_RECIPIENTS` to a comma-separated list of explicit
security operators (at most 10). No account directory is used as an implicit
administrator list. Operators receive known-account lock notices, IP locks and
distributed-attack summaries. Nonexistent/inactive username locks do not create
individual emails. With `MYDESK_SECURITY_NOTIFY_OWNER=true`, the affected active
owner additionally receives their own account lock notice at their verified email.
Other owners receive no information about that account or global attacks.

Notices are persisted with the lock, then the maintenance worker enqueues them
through the encrypted email outbox; SMTP runs outside the login transaction.
The default limit is 10 alert groups/hour, shared across kinds and preserved
across restarts. Each group can contain the configured operators plus the affected
owner; the outbox capacity must fit a whole group. Groups waiting for capacity or
the hourly allowance expire after 24 hours. Rejected attempts during the same
lock do not create another group. Distributed notices have a separate 15-minute
cooldown. A queue-capacity failure leaves the group pending for the next pass;
recipients are queued atomically to avoid duplicating a partially queued group.

If SMTP is not configured or there are no eligible recipients, the group is
marked processed with `login_security_notification_unavailable` audit and a metric.
It is not replayed after later configuration changes. Once queued, the existing
outbox retries delivery up to three times (60 seconds and 300 seconds between
attempts). Monitor both queuing and SMTP results; a queued email is not proof of
delivery. Notification failures do not undo lockouts.

## Configuration and checks

All settings are read at startup. Defaults and environment names are in
[`.env.example`](../.env.example):

- `MYDESK_MAX_LOGIN_ATTEMPTS`, `MYDESK_LOCKOUT_DURATION_MINUTES`,
  `MYDESK_LOGIN_WINDOW_MINUTES` control username/factor budgets.
- `MYDESK_LOGIN_IP_MAX_FAILURES`, `MYDESK_LOGIN_IP_WINDOW_MINUTES`,
  `MYDESK_LOGIN_IP_LOCK_MINUTES` control source-IP protection.
- `MYDESK_LOGIN_DISTRIBUTED_MAX_FAILURES`, `MYDESK_LOGIN_DISTRIBUTED_MIN_USERNAMES`,
  `MYDESK_LOGIN_DISTRIBUTED_MIN_IPS`, `MYDESK_LOGIN_DISTRIBUTED_WINDOW_MINUTES`,
  `MYDESK_LOGIN_DISTRIBUTED_COOLDOWN_MINUTES` control distributed detection.
- `MYDESK_LOGIN_ATTEMPT_RETENTION_HOURS` must contain all observation windows.
- `MYDESK_LOGIN_MAX_CONCURRENT_VERIFICATIONS` bounds Argon2 verification. Size it
  against the host's memory and measured verification cost; increasing it spends
  more CPU/RAM. It does not limit every database wait or all open TCP sockets.
- `MYDESK_SECURITY_ALERT_RECIPIENTS`, `MYDESK_SECURITY_NOTIFY_OWNER`,
  `MYDESK_SECURITY_ALERTS_PER_HOUR` control security notification routing and quota.

Database protection remains active even if development HTTP throttling is disabled.
The production Compose file passes these settings explicitly. Recreate the app
to apply environment changes; coordinate this with users because an app restart
ends live sessions. Existing budgets and lock deadlines remain in the database.

Run from `Server`:

```sh
python -m pytest tests/test_login_protection.py tests/test_login_protection_config.py tests/test_security_observability.py -q
```

The policy suite uses separate transactions and tests IP rotation, unknown names, rolling
windows, concurrent spray, restarts, MFA, schema upgrade, owner privacy, notification
deduplication/retry and retention. Set `MYDESK_TEST_POSTGRES_URL` to an isolated test
database to run the same cases with PostgreSQL; CI runs both database backends.
See [monitoring setup and security metrics](alert-rules.md) for operational alerts.
