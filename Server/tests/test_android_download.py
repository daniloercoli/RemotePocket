import hashlib
import json

import pytest
import qrcode
from fastapi.testclient import TestClient
from qrcode.image.svg import SvgPathFillImage

from app.config import Settings
from app.main import create_app

ORIGIN = "https://portal.example.org"
APK = "/download/RemotePocket.apk"
QR = "/download/android.svg"
DATA = b"PK\x03\x04test-release"
SHA = hashlib.sha256(DATA).hexdigest()


@pytest.fixture
def release(tmp_path, database_url):
    (tmp_path / "RemotePocket.apk").write_bytes(DATA)
    (tmp_path / "release.json").write_text(
        json.dumps(
            {
                "version": "0.3.0",
                "version_code": 3,
                "server_url": ORIGIN,
                "sha256": SHA,
                "signer_sha256": "b" * 64,
            }
        )
    )
    return Settings(
        _env_file=None,
        database_url=database_url,
        public_base_url=ORIGIN + "/",
        android_download_dir=tmp_path,
        rate_limit_enabled=True,
    )


def test_public_android_release(release):
    with TestClient(create_app(release)) as client:
        metadata = client.get("/api/auth/config").json()["android_download"]
        assert metadata["sha256"] == SHA
        assert metadata["size_bytes"] == len(DATA)
        assert metadata["server_url"] == ORIGIN
        response = client.get(APK)
        assert response.content == DATA
        assert (
            response.headers["content-disposition"]
            == 'attachment; filename="RemotePocket-0.3.0.apk"'
        )
        assert (
            response.headers["content-type"]
            == "application/vnd.android.package-archive"
        )
        assert response.headers["x-checksum-sha256"] == SHA
        assert client.head(APK).headers["content-length"] == str(len(DATA))
        assert client.get(APK, headers={"Range": "bytes=0-1"}).content == DATA[:2]
        qr = client.get(QR, headers={"Host": "another.example.org"})
        assert qr.headers["content-type"] == "image/svg+xml"
        assert (
            qr.content
            == qrcode.make(ORIGIN + APK, image_factory=SvgPathFillImage).to_string()
        )
        assert client.get("/download/release.json").status_code == 404
        assert client.get("/download/release.p12").status_code == 404
        (release.android_download_dir / "RemotePocket.apk").write_bytes(b"replaced")
        assert client.get(APK).status_code == 404
        assert client.get("/api/auth/config").json()["android_download"] is None


@pytest.mark.parametrize(
    "problem", ["missing", "incomplete", "corrupt", "invalid", "wrong_server"]
)
def test_unavailable_android_release(release, problem):
    apk = release.android_download_dir / "RemotePocket.apk"
    manifest = release.android_download_dir / "release.json"
    if problem == "missing":
        manifest.unlink()
    elif problem == "incomplete":
        apk.unlink()
    elif problem == "corrupt":
        apk.write_bytes(b"other")
    elif problem == "invalid":
        manifest.write_text("{}")
    else:
        release.public_base_url = "https://elsewhere.example.org"
    with TestClient(create_app(release)) as client:
        assert client.get("/api/auth/config").json()["android_download"] is None
        assert client.get(APK).status_code == 404
        assert client.get(QR).status_code == 404


def test_download_rate_limit(release):
    with TestClient(create_app(release)) as client:
        for _ in range(20):
            assert client.get(APK).status_code == 200
        assert client.get(APK).status_code == 429
        assert client.get("/api/auth/config").status_code == 200
