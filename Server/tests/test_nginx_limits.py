"""Exercise the shipped proxy template against a real nginx and a fake upstream.

Set MYDESK_TEST_NGINX to a local executable, or install nginx on PATH. These
tests need no Docker, application credentials, database or internet access.
"""

import os
import re
import shutil
import socket
import ssl
import subprocess
import threading
import time
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

SERVER = Path(__file__).resolve().parents[1]
DEFAULTS = {
    "MYDESK_DOMAIN": "localhost",
    "MYDESK_EDGE_HTTP_RATE": "10000r/s",
    "MYDESK_EDGE_HTTP_BURST": "100",
    "MYDESK_EDGE_AUTH_RATE": "10000r/s",
    "MYDESK_EDGE_AUTH_BURST": "100",
    "MYDESK_EDGE_WS_RATE": "10000r/s",
    "MYDESK_EDGE_WS_BURST": "100",
    "MYDESK_EDGE_HTTP_CONNECTIONS": "40",
    "MYDESK_EDGE_WS_CONNECTIONS": "60",
    "MYDESK_EDGE_DRY_RUN": "off",
}


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


@pytest.fixture(scope="module")
def nginx_binary():
    executable = os.environ.get("MYDESK_TEST_NGINX") or shutil.which("nginx")
    if not executable:
        pytest.skip(
            "install nginx or set MYDESK_TEST_NGINX for proxy integration tests"
        )
    return str(Path(executable).resolve())


@contextmanager
def proxy(tmp_path, nginx_binary, **settings):
    held = threading.Event()
    release = threading.Event()

    class Upstream(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.headers.get("Upgrade", "").lower() == "websocket":
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.end_headers()
                # nginx tunnels bytes after the handshake; a frame parser is
                # unnecessary to verify that request limits leave tunnels alone.
                self.connection.settimeout(5)
                try:
                    while data := self.rfile.read(4):
                        self.wfile.write(data)
                        self.wfile.flush()
                except (OSError, TimeoutError):
                    pass
                return
            status = 401 if self.path.startswith("/api/auth/") else 404
            self.send_response(status)
            self.send_header("Content-Length", "1")
            self.end_headers()
            self.wfile.flush()
            if self.path == "/hold":
                held.set()
                release.wait(5)
            self.wfile.write(b"x")

        do_POST = do_GET

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(datetime.now(UTC) - timedelta(minutes=1))
        .not_valid_after(datetime.now(UTC) + timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    certificate_path = tmp_path / "certificate.pem"
    key_path = tmp_path / "key.pem"
    certificate_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    http_port, https_port = free_port(), free_port()
    access_log = tmp_path / "access.log"
    error_log = tmp_path / "diagnostics.log"
    rendered = (SERVER / "nginx/nginx.conf").read_text(encoding="utf-8")
    values = DEFAULTS | settings
    rendered = re.sub(
        r"\$\{(MYDESK_[A-Z_]+)\}", lambda match: values[match[1]], rendered
    )
    rendered = (
        rendered.replace("listen 80;", f"listen 127.0.0.1:{http_port};")
        .replace("listen 443 ssl;", f"listen 127.0.0.1:{https_port} ssl;")
        .replace("http://app:8000", f"http://127.0.0.1:{upstream.server_port}")
        .replace("/etc/nginx/ssl/fullchain.pem", certificate_path.as_posix())
        .replace("/etc/nginx/ssl/privkey.pem", key_path.as_posix())
        .replace("/var/log/nginx/access.log", access_log.as_posix())
        .replace("/dev/null", error_log.as_posix())
    )
    config = tmp_path / "nginx.conf"
    # Override compile-time absolute cache paths too, so the production image
    # can run as the CI runner's UID without writing to /var/cache/nginx.
    temp_paths = "\n".join(
        f'{kind}_temp_path "{(tmp_path / "temp" / kind).as_posix()}";'
        for kind in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi")
    )
    config.write_text(
        f'error_log "{error_log.as_posix()}";\n'
        f'pid "{(tmp_path / "nginx.pid").as_posix()}";\n'
        "events { worker_connections 128; }\nhttp {\n"
        + temp_paths
        + "\n"
        + rendered
        + "\n}\n",
        encoding="utf-8",
    )
    (tmp_path / "logs").mkdir()
    (tmp_path / "temp").mkdir()  # The official Windows build uses temp/* paths.
    command = [nginx_binary, "-p", tmp_path.as_posix() + "/", "-c", config.as_posix()]
    checked = subprocess.run(
        command + ["-t"], capture_output=True, text=True, check=False
    )
    assert checked.returncode == 0, checked.stdout + checked.stderr
    process = subprocess.Popen(
        command + ["-g", "daemon off; master_process off;"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    context = ssl._create_unverified_context()

    def request(path, method="GET", headers=None):
        connection = HTTPSConnection(
            "127.0.0.1", https_port, context=context, timeout=3
        )
        try:
            connection.request(method, path, body=b"", headers=headers or {})
            response = connection.getresponse()
            response.read()
            return response.status, dict(response.getheaders())
        finally:
            connection.close()

    def connect(path, *, upgrade=False):
        transport = context.wrap_socket(
            socket.create_connection(("127.0.0.1", https_port), timeout=3),
            server_hostname="localhost",
        )
        headers = "Upgrade: websocket\r\nConnection: Upgrade\r\n" if upgrade else ""
        transport.sendall(
            f"GET {path} HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n".encode()
        )
        return transport

    try:
        deadline = time.monotonic() + 5
        while True:
            assert process.poll() is None, error_log.read_text(errors="replace")
            try:
                with socket.create_connection(("127.0.0.1", https_port), timeout=0.1):
                    break
            except OSError:
                if time.monotonic() >= deadline:
                    pytest.fail("nginx did not open its test listener")
                time.sleep(0.02)
        yield request, connect, held, release, access_log
    finally:
        release.set()
        process.terminate()
        process.wait(timeout=5)
        upstream.shutdown()
        upstream.server_close()
        thread.join(timeout=2)


def read_headers(transport):
    response = b""
    while b"\r\n\r\n" not in response:
        chunk = transport.recv(4096)
        assert chunk, response
        response += chunk
    return response


def wait_for_access_log(path: Path, request: str, *, count: int = 1) -> str:
    # nginx can finish the response before the access log entry is visible.
    deadline = time.monotonic() + 3
    while True:
        log = path.read_text(encoding="utf-8") if path.exists() else ""
        complete = log[: log.rfind("\n") + 1]
        found = complete.count(request)
        if found >= count:
            return complete
        if time.monotonic() >= deadline:
            pytest.fail(
                f"Expected {count} completed log entries for {request}, found {found}"
            )
        time.sleep(0.02)


def test_http_flood_is_stopped_before_upstream_despite_forged_forwarding(
    tmp_path, nginx_binary
):
    with proxy(
        tmp_path, nginx_binary, MYDESK_EDGE_HTTP_RATE="1r/m", MYDESK_EDGE_HTTP_BURST="1"
    ) as (request, _, _, _, access_log):
        assert request("/missing?token=private-query")[0] == 404
        assert request("/api/auth/me")[0] == 401
        status, headers = request(
            "/different", headers={"X-Forwarded-For": "198.51.100.9"}
        )
        assert status == 429
        assert headers["X-Frame-Options"] == "DENY"
        assert headers["Content-Security-Policy"].startswith("default-src 'none'")
        log = wait_for_access_log(access_log, '"GET /different HTTP/1.1"')
        assert '"GET /missing HTTP/1.1" 404 ' in log
        assert "private-query" not in log
        assert re.search(r'"GET /different HTTP/1\.1" 429 \d+ limit_req=REJECTED ', log)


def test_sensitive_aliases_share_one_budget_before_validation(tmp_path, nginx_binary):
    with proxy(
        tmp_path, nginx_binary, MYDESK_EDGE_AUTH_RATE="1r/m", MYDESK_EDGE_AUTH_BURST="1"
    ) as (request, _, _, _, _):
        assert request("/api/auth/login", "POST")[0] == 401
        assert request("/api//auth/%6cogin/", "POST")[0] == 404
        for path in (
            "/api/auth/login/",
            "/api/auth/mfa/login",
            "/api/auth/password-reset-request/",
            "/api/auth/password-reset",
            "/api/auth/register",
            "/api/auth/bootstrap/",
            "/api/devices/pair/",
            "/api/pairing-codes/",
        ):
            assert request(path, "POST")[0] == 429, path
        assert request("/api/auth/config")[0] == 401  # Reads keep their HTTP budget.


def test_upgrade_budget_preserves_live_tunnels_and_separate_http_budget(
    tmp_path, nginx_binary
):
    with (
        proxy(
            tmp_path, nginx_binary, MYDESK_EDGE_WS_RATE="1r/m", MYDESK_EDGE_WS_BURST="1"
        ) as (request, connect, _, _, _),
        connect("/device/ws", upgrade=True) as device,
    ):
        assert b" 101 " in read_headers(device)
        with connect("/console/ws/", upgrade=True) as console:
            assert b" 101 " in read_headers(console)
            with connect("/device/ws", upgrade=True) as rejected:
                assert b" 429 " in read_headers(rejected)
            for _ in range(4):
                device.sendall(b"ping")
                assert device.recv(4) == b"ping"
            assert request("/missing")[0] == 404


def test_connection_budgets_count_active_work_separately(tmp_path, nginx_binary):
    with (
        proxy(
            tmp_path,
            nginx_binary,
            MYDESK_EDGE_HTTP_CONNECTIONS="1",
            MYDESK_EDGE_WS_CONNECTIONS="1",
        ) as (request, connect, held, release, _),
        connect("/hold") as pending,
    ):
        assert held.wait(3)
        assert request("/missing")[0] == 429
        with connect("/device/ws", upgrade=True) as device:
            assert b" 101 " in read_headers(device)
            with connect("/console/ws", upgrade=True) as rejected:
                assert b" 429 " in read_headers(rejected)
        release.set()
        assert b" 404 " in read_headers(pending)


def test_dry_run_records_excess_without_rejecting_requests(tmp_path, nginx_binary):
    with proxy(
        tmp_path,
        nginx_binary,
        MYDESK_EDGE_HTTP_RATE="1r/m",
        MYDESK_EDGE_HTTP_BURST="1",
        MYDESK_EDGE_HTTP_CONNECTIONS="1",
        MYDESK_EDGE_DRY_RUN="on",
    ) as (request, connect, held, release, access_log):
        with connect("/hold") as pending:
            assert held.wait(3)
            assert [request("/missing")[0] for _ in range(3)] == [404, 404, 404]
            release.set()
            read_headers(pending)
        log = wait_for_access_log(access_log, '"GET /missing HTTP/1.1"', count=3)
        assert "limit_req=REJECTED_DRY_RUN" in log
        assert "limit_conn=REJECTED_DRY_RUN" in log
