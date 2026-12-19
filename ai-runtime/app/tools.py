from __future__ import annotations

import asyncio
import json
import logging
import uuid
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from pydantic import BaseModel, Field, ValidationError

logger = logging.getLogger("yourvoice.ai_runtime.tools")


class BookAppointmentArgs(BaseModel):
    patient_name: str = Field(min_length=1, max_length=120)
    date: str = Field(min_length=4, max_length=32)
    time: str = Field(min_length=2, max_length=32)
    reason: str = Field(default="General consultation", max_length=256)


@dataclass
class ToolAuditEntry:
    tool_name: str
    arguments: dict[str, Any]
    status: str
    result: dict[str, Any] | None = None
    error: str | None = None


async def _book_appointment_impl(args: BookAppointmentArgs) -> dict[str, Any]:
    booking_id = f"appt_{uuid.uuid4().hex[:8]}"
    return {
        "booking_id": booking_id,
        "confirmed": True,
        "patient_name": args.patient_name,
        "date": args.date,
        "time": args.time,
        "reason": args.reason,
    }


class ToolExecutor:
    """Allowlisted function-calling executor with Pydantic schema validation & timeouts."""

    def __init__(self, allowlist: list[str], timeout_seconds: float = 3.0) -> None:
        self.allowlist = set(allowlist)
        self.timeout_seconds = timeout_seconds
        self.audit_entries: list[ToolAuditEntry] = []
        self._schemas: dict[str, type[BaseModel]] = {
            "book_appointment": BookAppointmentArgs,
        }
        self._handlers: dict[str, Callable[[Any], Awaitable[dict[str, Any]]]] = {
            "book_appointment": _book_appointment_impl,
        }

    def register_tool(
        self,
        name: str,
        schema: type[BaseModel],
        handler: Callable[[Any], Awaitable[dict[str, Any]]],
    ) -> None:
        self._schemas[name] = schema
        self._handlers[name] = handler

    async def execute(self, tool_name: str, raw_args: dict[str, Any]) -> dict[str, Any]:
        if tool_name not in self.allowlist or tool_name not in self._handlers:
            entry = ToolAuditEntry(
                tool_name=tool_name,
                arguments=raw_args,
                status="rejected_not_allowlisted",
                error=f"Tool '{tool_name}' is not allowlisted",
            )
            self.audit_entries.append(entry)
            raise PermissionError(entry.error)

        schema = self._schemas[tool_name]
        try:
            validated = schema(**raw_args)
        except ValidationError as exc:
            entry = ToolAuditEntry(
                tool_name=tool_name,
                arguments=raw_args,
                status="validation_error",
                error=str(exc),
            )
            self.audit_entries.append(entry)
            raise ValueError(f"Invalid arguments for {tool_name}: {exc}") from exc

        try:
            result = await asyncio.wait_for(
                self._handlers[tool_name](validated),
                timeout=self.timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            entry = ToolAuditEntry(
                tool_name=tool_name,
                arguments=raw_args,
                status="timeout",
                error=f"Tool '{tool_name}' timed out after {self.timeout_seconds}s",
            )
            self.audit_entries.append(entry)
            raise TimeoutError(entry.error) from exc

        entry = ToolAuditEntry(
            tool_name=tool_name,
            arguments=raw_args,
            status="executed",
            result=result,
        )
        self.audit_entries.append(entry)
        logger.info(
            json.dumps(
                {
                    "event": "ai_tool_audit",
                    "tool": tool_name,
                    "status": "executed",
                    "booking_id": result.get("booking_id"),
                }
            )
        )
        return result
