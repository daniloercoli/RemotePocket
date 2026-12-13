"""Application-scoped Prometheus collectors; recording never opens a database connection.

Questo programma è software libera: puoi ridistribuirlo e/o modificarlo
sotto i termini della GNU General Public License come pubblicata dalla
Free Software Foundation, versione 3 della Licenza o (a propria scelta)
qualsiasi versione successiva.

Questo programma è distribuito nella speranza che sia utile, ma SENZA
ALCUNA GARANZIA; senza neppure la garanzia implicita di COMMERCIABILITÀ
o IDONEITÀ PER UNO SCOPO PARTICOLARE. Vedere la GNU General Public License
per dettagli.

Dovresti aver ricevuto una copia della GNU General Public License
insieme a questo programma. Se non è così, vedere <https://www.gnu.org/licenses/>.
"""

from prometheus_client import CollectorRegistry, Counter, Gauge, Histogram

# These values come from code, never from paths, credentials or client input.
RATE_LIMIT_SCOPES = frozenset(
    {
        "register",
        "register-global",
        "registration-resend",
        "login",
        "refresh",
        "logout",
        "me",
        "password-reset",
        "password-change",
        "login-sessions",
        "revoke-login",
        "recovery",
        "recovery-recipient",
        "verification",
        "verification-owner",
        "verification-interval",
        "email-verify",
        "mfa-verify",
        "mfa-account",
        "mfa-setup",
        "mfa-confirm",
        "mfa-change",
        "activity",
        "pairing-codes",
        "pair-device",
        "agent-config-ip",
        "agent-config-device",
        "wake-message",
        "wake-message-device",
        "devices",
        "revoke-device",
        "delete-device",
        "device-removal-status",
        "rename-device",
        "ws-upgrade",
        "ws-device-control",
        "ws-console-control",
        "session-challenge",
        "session-start",
        "http-other",
        "ws-other",
        "ws-local-control",
        "ws-screen",
        "ws-connections",
    }
)
LOGIN_PROTECTION_EVENTS = frozenset(
    {
        "invalid",
        "blocked_username",
        "blocked_ip",
        "lock_username",
        "lock_ip",
        "distributed",
        "saturated",
    }
)
SECURITY_NOTIFICATION_OUTCOMES = frozenset({"queued", "unavailable", "full"})


class Metrics:
    def __init__(self, enabled: bool = True):
        self.enabled = enabled
        self.registry = CollectorRegistry()
        self.http_requests = Counter(
            "http_requests_total",
            "HTTP requests",
            ["method", "endpoint", "status"],
            registry=self.registry,
        )
        self.request_duration = Histogram(
            "request_duration_seconds",
            "HTTP request duration",
            ["method", "endpoint"],
            buckets=(0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10),
            registry=self.registry,
        )
        self.auth_failures = Counter(
            "auth_failures_total",
            "Rejected authentication",
            ["auth_type"],
            registry=self.registry,
        )
        self.rate_limit_rejections = Counter(
            "mydesk_rate_limit_rejections_total",
            "Rejected shared budgets and local resource limits",
            ["scope"],
            registry=self.registry,
        )
        self.login_protection_events = Counter(
            "mydesk_login_protection_events_total",
            "Login protection decisions without account or network identifiers",
            ["event_type"],
            registry=self.registry,
        )
        self.security_notifications = Counter(
            "mydesk_security_notifications_total",
            "Security notification enqueue outcomes",
            ["outcome"],
            registry=self.registry,
        )
        if self.enabled:
            # A zero baseline lets Prometheus observe the first rare lockout.
            for event_type in LOGIN_PROTECTION_EVENTS:
                self.login_protection_events.labels(event_type)
            for outcome in SECURITY_NOTIFICATION_OUTCOMES:
                self.security_notifications.labels(outcome)
        self.session_events = Counter(
            "session_events_total",
            "Remote session lifecycle",
            ["event_type"],
            registry=self.registry,
        )
        self.websocket_connections = Gauge(
            "active_websocket_connections",
            "Local live WebSockets",
            ["connection_type"],
            registry=self.registry,
        )
        self.websocket_disconnects = Counter(
            "websocket_disconnects_total",
            "Closed accepted WebSockets",
            ["connection_type"],
            registry=self.registry,
        )
        self.websocket_duration = Histogram(
            "websocket_message_duration_seconds",
            "WebSocket message processing time",
            ["message_type"],
            registry=self.registry,
        )
        self.active_sessions = Gauge(
            "active_sessions", "Local remote session routes", registry=self.registry
        )
        self.db_pool_connections = Gauge(
            "db_pool_connections", "Checked-out DB connections", registry=self.registry
        )
        self.db_pool_capacity = Gauge(
            "db_pool_capacity", "Configured DB pool capacity", registry=self.registry
        )
        self.ready = Gauge(
            "mydesk_ready",
            "Readiness of last probe (1 = healthy)",
            registry=self.registry,
        )

    def bind(self, manager, engine, pool_capacity: int) -> None:
        self.websocket_connections.labels(connection_type="device").set_function(
            lambda: len(manager.device_connections)
        )
        self.websocket_connections.labels(connection_type="console").set_function(
            lambda: len(manager.console_connections)
        )
        self.active_sessions.set_function(lambda: len(manager.session_routes))
        self.db_pool_connections.set_function(
            lambda: getattr(engine.pool, "checkedout", lambda: 0)()
        )
        self.db_pool_capacity.set(pool_capacity)

    def record_request(
        self, method: str, endpoint: str, status: int, duration: float
    ) -> None:
        if self.enabled:
            method = (
                method
                if method
                in {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}
                else "OTHER"
            )
            self.http_requests.labels(method, endpoint, str(status)).inc()
            self.request_duration.labels(method, endpoint).observe(duration)

    def record_auth_failure(self, auth_type: str) -> None:
        if self.enabled:
            self.auth_failures.labels(auth_type).inc()

    def record_rate_limit(self, scope: str) -> None:
        if self.enabled:
            self.rate_limit_rejections.labels(
                scope if scope in RATE_LIMIT_SCOPES else "other"
            ).inc()

    def record_login_protection(self, event_type: str) -> None:
        if self.enabled:
            self.login_protection_events.labels(
                event_type if event_type in LOGIN_PROTECTION_EVENTS else "other"
            ).inc()

    def record_security_notification(self, outcome: str) -> None:
        if self.enabled:
            self.security_notifications.labels(
                outcome if outcome in SECURITY_NOTIFICATION_OUTCOMES else "other"
            ).inc()

    def record_session_event(self, event_type: str) -> None:
        if self.enabled:
            self.session_events.labels(event_type).inc()
