"""One optional, signed APK, staged outside the web root and verified at startup."""

import hashlib
import logging
from dataclasses import dataclass
from os import fstat, stat_result
from pathlib import Path

import qrcode
from fastapi import Request
from pydantic import BaseModel, Field
from qrcode.image.svg import SvgPathFillImage

from app.config import Settings

DOWNLOAD_PATH = "/download/RemotePocket.apk"
logger = logging.getLogger(__name__)


class AndroidRelease(BaseModel):
    version: str = Field(pattern=r"^\d+\.\d+\.\d+$", max_length=32)
    version_code: int = Field(gt=0)
    server_url: str = Field(pattern=r"^https://[^/?#@\s]+$", max_length=300)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    signer_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


@dataclass(frozen=True)
class AndroidDownload:
    release: AndroidRelease
    path: Path
    stat: stat_result
    qr: bytes


def load_download(settings: Settings) -> AndroidDownload | None:
    folder = settings.android_download_dir.resolve()
    manifest = folder / "release.json"
    apk = folder / "RemotePocket.apk"
    try:
        if not manifest.is_file():
            return None
        release = AndroidRelease.model_validate_json(manifest.read_bytes())
        if release.server_url != settings.public_base_url.rstrip("/"):
            logger.warning("Android download disabled: server URL mismatch")
            return None
        if apk.is_symlink() or not apk.is_file():
            raise ValueError
        with apk.open("rb") as stream:
            stat = fstat(stream.fileno())
            if (
                not stat.st_size
                or hashlib.file_digest(stream, "sha256").hexdigest() != release.sha256
            ):
                raise ValueError
        qr = qrcode.make(
            release.server_url + DOWNLOAD_PATH, image_factory=SvgPathFillImage
        )
        return AndroidDownload(release, apk, stat, qr.to_string())
    except (OSError, ValueError):
        logger.warning("Android download disabled: invalid or incomplete release")
        return None


def current_download(request: Request) -> AndroidDownload | None:
    download = request.app.state.android_download
    if download:
        try:
            # A replacement must pass the digest check on the next restart.
            stat = download.path.lstat()
            if (stat.st_ino, stat.st_mtime_ns, stat.st_size) == (
                download.stat.st_ino,
                download.stat.st_mtime_ns,
                download.stat.st_size,
            ):
                return download
        except OSError:
            pass
    return None
