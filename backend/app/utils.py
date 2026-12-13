"""Shared utility functions used across multiple routers."""
from __future__ import annotations

import posixpath
import urllib.parse
from pathlib import Path

from fastapi import Request

from app.config import settings


def derive_origin(request: Request) -> str:
    """Return the browser-facing origin of the incoming request.

    On Vercel, x-forwarded-proto and x-forwarded-host carry the browser-facing
    scheme and hostname.  Falls back to settings.allowed_origin for local dev
    where those headers are absent.

    This function is the single canonical implementation — auth_proxy.py and
    admin.py both import from here to avoid a circular import.
    """
    proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip()
    host = request.headers.get("x-forwarded-host", "").split(",")[0].strip()
    if proto and host:
        return f"{proto}://{host}"
    return settings.allowed_origin.strip()


def resolve_safe_static_path(dist_dir: str | Path, full_path: str) -> Path | None:
    """Resolve ``full_path`` safely inside ``dist_dir``, returning ``None`` on escape or non-file.

    Rejects empty paths, leading slashes (which ``Path.__truediv__`` would treat
    as an absolute path ignoring ``dist_dir``), backslashes, null bytes,
    symlinks or ``..`` traversal escaping ``dist_dir``, ``dist_dir`` itself,
    subdirectories, and missing files.
    """
    if not full_path or full_path.startswith("/") or "\\" in full_path or "\x00" in full_path:
        return None
    root = Path(dist_dir).resolve()
    candidate = (root / full_path).resolve()
    if candidate == root or not candidate.is_relative_to(root) or not candidate.is_file():
        return None
    return candidate


def normalize_request_path(raw_path: str) -> str:
    """Normalise an HTTP request path for security checks such as rate limiting.

    Iteratively applies ``urllib.parse.unquote`` up to 3 times (breaking early
    once stable) to collapse single and double percent-encoding, converts
    backslashes to forward slashes, collapses duplicate slashes and ``.`` / ``..``
    segments via ``posixpath.normpath`` (always ensuring a single leading ``/``
    since POSIX preserves ``//``), strips any trailing slash except for ``/``,
    and lowercases the result.
    """
    decoded = raw_path
    for _ in range(3):
        unquoted = urllib.parse.unquote(decoded)
        if unquoted == decoded:
            break
        decoded = unquoted
    decoded = decoded.replace("\\", "/")
    normalized = posixpath.normpath("/" + decoded.lstrip("/"))
    normalized = normalized.rstrip("/") or "/"
    return normalized.lower()

