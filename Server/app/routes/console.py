from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response

from app.android_download import DOWNLOAD_PATH, current_download
from app.rate_limiting import rate_limit

router = APIRouter(tags=["console"])


@router.api_route(
    DOWNLOAD_PATH,
    methods=["GET", "HEAD"],
    dependencies=[rate_limit("android-download", 20, 600, group_ipv6=True)],
    include_in_schema=False,
)
def android_apk(request: Request):
    download = current_download(request)
    if not download:
        raise HTTPException(404)
    return FileResponse(
        download.path,
        media_type="application/vnd.android.package-archive",
        filename=f"RemotePocket-{download.release.version}.apk",
        headers={"X-Checksum-SHA256": download.release.sha256},
    )


@router.get("/download/android.svg", include_in_schema=False)
def android_qr(request: Request):
    download = current_download(request)
    if not download:
        raise HTTPException(404)
    return Response(content=download.qr, media_type="image/svg+xml")


@router.get("/console.webmanifest", include_in_schema=False)
def mobile_manifest():
    manifest = Path(__file__).resolve().parents[1] / "static" / "console.webmanifest"
    return FileResponse(manifest, media_type="application/manifest+json")


@router.get("/mobile-worker.js", include_in_schema=False)
def mobile_worker():
    # Serve at the root so an installed console can start directly at /app/devices.
    script = Path(__file__).resolve().parents[1] / "static" / "mobile-worker.js"
    return FileResponse(script, media_type="text/javascript")


@router.get("/", include_in_schema=False)
@router.get("/login", include_in_schema=False)
@router.get("/register", include_in_schema=False)
@router.get("/setup", include_in_schema=False)
@router.get("/forgot-password", include_in_schema=False)
@router.get("/reset-password", include_in_schema=False)
@router.get("/verify-email", include_in_schema=False)
@router.get("/two-factor", include_in_schema=False)
@router.get("/recovery-codes", include_in_schema=False)
@router.get("/app", include_in_schema=False)
@router.get("/app/devices", include_in_schema=False)
@router.get("/app/sessions", include_in_schema=False)
@router.get("/app/activity", include_in_schema=False)
@router.get("/app/account", include_in_schema=False)
@router.get("/app/help", include_in_schema=False)
def console_index():
    static_file = Path(__file__).resolve().parents[1] / "static" / "console.html"
    return FileResponse(static_file)
