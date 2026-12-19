"""Structured JSON logging with automatic secret/token redaction."""
from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timezone
from typing import Any

_REDACT_PATTERNS = [
    (re.compile(r"yvid_(?:live|sec)_[A-Za-z0-9_\-]+"), "yvid_***REDACTED***"),
    (re.compile(r"(?i)bearer\s+[A-Za-z0-9._\-]+"), "Bearer ***REDACTED***"),
    (re.compile(r"\beyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\b"), "***JWT_REDACTED***"),
    (
        re.compile(r'(?i)(api_secret|password|signing_secret|pepper|token)\s*[:=]\s*["\']?[^\s"\',}]+'),
        r"\1=***REDACTED***",
    ),
]


def redact_sensitive_text(text: str) -> str:
    cleaned = text
    for pattern, repl in _REDACT_PATTERNS:
        cleaned = pattern.sub(repl, cleaned)
    return cleaned


class SecretRedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
            redacted = redact_sensitive_text(rendered)
            if redacted != rendered:
                record.msg = redacted
                record.args = ()
        except Exception:
            pass
        return True


class StructuredJsonFormatter(logging.Formatter):
    def __init__(self, *, service: str, env: str) -> None:
        super().__init__()
        self._service = service
        self._env = env

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "service": self._service,
            "env": self._env,
            "logger": record.name,
            "message": redact_sensitive_text(record.getMessage()),
        }
        for key in (
            "request_id",
            "project_id",
            "operation",
            "result",
            "error_category",
            "duration_ms",
            "status_code",
        ):
            val = getattr(record, key, None)
            if val is not None:
                payload[key] = val
        if record.exc_info:
            payload["error_category"] = payload.get("error_category") or record.exc_info[0].__name__  # type: ignore[union-attr]
        return json.dumps(payload, separators=(",", ":"))


def configure_logging(*, service: str, env: str, level: str, structured: bool = True) -> None:
    root = logging.getLogger()
    root.setLevel(getattr(logging, level.upper(), logging.INFO))
    handler = logging.StreamHandler()
    handler.addFilter(SecretRedactingFilter())
    if structured:
        handler.setFormatter(StructuredJsonFormatter(service=service, env=env))
    else:
        handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
        )
    root.handlers.clear()
    root.addHandler(handler)
