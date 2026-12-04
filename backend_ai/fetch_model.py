"""Install team-supplied weights from a trusted HTTPS URL and SHA-256 digest."""

import hashlib
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener


class ModelRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urlsplit(req.full_url), urlsplit(newurl)
        if new.scheme != "https" or not new.hostname or new.username or new.password:
            raise ValueError("Model redirect requires HTTPS")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected and (old.hostname, old.port or 443) != (
            new.hostname,
            new.port or 443,
        ):
            redirected.remove_header("Authorization")
        return redirected


def ensure_model(target, url, expected, token=None, opener=None):
    target = Path(target)
    if not re.fullmatch(r"[0-9a-fA-F]{64}", expected or ""):
        raise ValueError("Configure the team's MODEL_SHA256")
    if target.exists():
        with target.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected.lower():
                raise ValueError(
                    "Existing model SHA-256 mismatch; existing file preserved"
                )
        return target
    if urlsplit(url).scheme != "https" or not urlsplit(url).hostname:
        raise ValueError("Configure the team's HTTPS MODEL_URL")
    target.parent.mkdir(parents=True, exist_ok=True)
    request = Request(
        url, headers={"Authorization": "Bearer " + token} if token else {}
    )
    tmp = None
    try:
        with (opener or build_opener(ModelRedirect()).open)(
            request, timeout=45
        ) as source:
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
                tmp = Path(out.name)
                sha = hashlib.sha256()
                while chunk := source.read(1 << 20):
                    sha.update(chunk)
                    out.write(chunk)
        if sha.hexdigest() != expected.lower():
            raise ValueError("Download SHA-256 mismatch")
        os.link(tmp, target)
        return target
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    from dotenv import load_dotenv

    root = Path(__file__).resolve().parent
    load_dotenv(root / ".env")
    try:
        path = root / os.getenv("YOLO_MODEL_PATH", "models/best.pt")
        digest = os.getenv("MODEL_SHA256", "")
        if path.is_file() and not digest:
            print(
                "Using existing team-supplied weights; checksum not configured:", path
            )
        else:
            print(
                ensure_model(
                    path,
                    os.getenv("MODEL_URL", ""),
                    digest,
                    os.getenv("MODEL_DOWNLOAD_TOKEN"),
                )
            )
    except Exception as exc:
        raise SystemExit(
            str(exc)
            if isinstance(exc, ValueError)
            else "Download failed; check source and team authorization"
        )
