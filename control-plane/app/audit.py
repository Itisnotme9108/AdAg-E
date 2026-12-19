from __future__ import annotations

import json
import logging
import uuid
from typing import Any

from fastapi import Request
from sqlalchemy.orm import Session

from app.models import AuditLog

logger = logging.getLogger("yourvideo.audit")


def record_audit_log(
    db: Session,
    *,
    actor_type: str,
    actor_id: str,
    action: str,
    resource_type: str,
    resource_id: str,
    project_id: uuid.UUID | None = None,
    details: dict[str, Any] | None = None,
    request: Request | None = None,
) -> AuditLog:
    ip_address = request.client.host if request and request.client else None
    entry = AuditLog(
        project_id=project_id,
        actor_type=actor_type,
        actor_id=actor_id,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        details=details or {},
        ip_address=ip_address,
    )
    db.add(entry)
    logger.info(
        json.dumps(
            {
                "event": "audit",
                "actor_type": actor_type,
                "actor_id": actor_id,
                "project_id": str(project_id) if project_id else None,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "ip_address": ip_address,
            }
        )
    )
    return entry
