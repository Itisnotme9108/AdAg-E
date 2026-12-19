"""Future Telephony & SIP Integration Interface (Asterisk / SIP Trunks / PSTN)."""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
import uuid


class CallDirection(str, Enum):
    INBOUND = "inbound"
    OUTBOUND = "outbound"


class TelephonyCallStatus(str, Enum):
    INITIATED = "initiated"
    RINGING = "ringing"
    CONNECTED = "connected"
    DISCONNECTED = "disconnected"
    FAILED = "failed"


@dataclass
class TelephonyCallSession:
    call_id: str
    room_id: str
    project_id: str
    sip_uri: str
    direction: CallDirection
    status: TelephonyCallStatus
    adapter_name: str
    simulated: bool = False
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    ended_at: datetime | None = None


class TelephonyAdapter(ABC):
    """
    Abstract boundary for authorized SIP / Asterisk / PSTN gateway integrations.

    Telephony media stays independent from browser WebRTC: an external SIP/RTP
    gateway (e.g., Asterisk ARI/PJSIP) bridges authorized carrier calls into a
    YourVoice room via PlainTransport.
    """

    @abstractmethod
    async def originate_call(
        self,
        *,
        project_id: str,
        room_id: str,
        sip_uri: str,
        caller_id: str,
    ) -> TelephonyCallSession:
        """Initiate an outbound call via an authorized carrier/SIP trunk."""

    @abstractmethod
    async def attach_to_room(self, *, call_id: str, room_id: str) -> TelephonyCallSession:
        """Bridge an established SIP leg into a YourVoice audio room."""

    @abstractmethod
    async def terminate_call(self, *, call_id: str, reason: str = "normal_clearing") -> TelephonyCallSession:
        """Hang up the SIP leg and detach from the room."""

    @abstractmethod
    async def get_call_status(self, *, call_id: str) -> TelephonyCallSession | None:
        """Inspect current status of a telephony call leg."""


class MockTelephonyAdapter(TelephonyAdapter):
    """
    Development-only mock adapter.

    Explicitly marks all sessions `simulated=True` so no test or caller ever
    misrepresents a mock call as a completed PSTN/carrier call.
    """

    def __init__(self) -> None:
        self._calls: dict[str, TelephonyCallSession] = {}

    async def originate_call(
        self,
        *,
        project_id: str,
        room_id: str,
        sip_uri: str,
        caller_id: str,
    ) -> TelephonyCallSession:
        call_id = f"mock_call_{uuid.uuid4().hex[:12]}"
        session = TelephonyCallSession(
            call_id=call_id,
            room_id=room_id,
            project_id=project_id,
            sip_uri=sip_uri,
            direction=CallDirection.OUTBOUND,
            status=TelephonyCallStatus.INITIATED,
            adapter_name="mock_telephony_adapter",
            simulated=True,
        )
        self._calls[call_id] = session
        return session

    async def attach_to_room(self, *, call_id: str, room_id: str) -> TelephonyCallSession:
        session = self._calls.get(call_id)
        if not session:
            raise KeyError(f"Unknown call_id: {call_id}")
        session.room_id = room_id
        session.status = TelephonyCallStatus.CONNECTED
        return session

    async def terminate_call(
        self, *, call_id: str, reason: str = "normal_clearing"
    ) -> TelephonyCallSession:
        session = self._calls.get(call_id)
        if not session:
            raise KeyError(f"Unknown call_id: {call_id}")
        session.status = TelephonyCallStatus.DISCONNECTED
        session.ended_at = datetime.now(timezone.utc)
        return session

    async def get_call_status(self, *, call_id: str) -> TelephonyCallSession | None:
        return self._calls.get(call_id)
