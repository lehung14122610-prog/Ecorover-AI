"""Member credentials for a single configured Worker."""

import os
from pathlib import Path
from urllib.parse import urlparse

import httpx


class WorkerClient:
    def __init__(self, url=None, token=None, transport=None):
        self.url = (os.getenv("WORKER_URL", "") if url is None else url).rstrip("/")
        self.token = token
        self.transport = transport

    def credential(self):
        if self.token is not None:
            return self.token
        path = os.getenv("FIREBASE_ID_TOKEN_FILE")
        if path:
            try:
                return Path(path).read_text(encoding="utf-8-sig").strip()
            except OSError:
                return ""
        return os.getenv("FIREBASE_ID_TOKEN", "").strip()

    def configured(self):
        uri = urlparse(self.url)
        secure = uri.scheme == "https" or (
            uri.scheme == "http" and uri.hostname in ("localhost", "127.0.0.1")
        )
        return bool(secure and uri.hostname and not uri.username and self.credential())

    async def call(self, method, path, body=None):
        if not self.configured():
            raise ValueError("Worker credentials unavailable")
        async with httpx.AsyncClient(
            timeout=20, transport=self.transport, follow_redirects=False
        ) as client:
            return await client.request(
                method,
                self.url + path,
                headers={"Authorization": "Bearer " + self.credential()},
                json=body,
            )
