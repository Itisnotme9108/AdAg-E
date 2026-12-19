"""Abstract AI Media Participant interface (decoupled from mediasoup & LLM SDKs)."""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass, field


@dataclass(frozen=True)
class AudioFrame:
    """PCM or Opus audio chunk exchanged across the AI media bridge."""

    sample_rate: int
    channels: int
    payload: bytes
    codec: str = "pcm16"
    timestamp_ms: int = 0


@dataclass
class AIParticipantConfig:
    room_id: str
    participant_id: str
    display_name: str = "YourVoice AI Agent"
    language: str = "en-US"
    stt_provider: str = "abstract"
    llm_provider: str = "abstract"
    tts_provider: str = "abstract"
    system_prompt: str = ""
    metadata: dict[str, str] = field(default_factory=dict)


class STTEngine(ABC):
    @abstractmethod
    async def transcribe_stream(self, frames: AsyncIterator[AudioFrame]) -> AsyncIterator[str]:
        """Convert incoming room audio frames into incremental transcripts."""
        raise NotImplementedError


class LLMResponder(ABC):
    @abstractmethod
    async def generate_reply(self, transcript: str, context: dict[str, str]) -> str:
        """Generate a conversational response from transcribed user speech."""
        raise NotImplementedError


class TTSEngine(ABC):
    @abstractmethod
    async def synthesize_stream(self, text: str, language: str) -> AsyncIterator[AudioFrame]:
        """Synthesize text response into audio frames ready for RTP injection."""
        raise NotImplementedError


class AbstractAIParticipant(ABC):
    """
    Contract for an AI voice participant joining a YourVoice audio room.

    Implementations run outside the mediasoup worker process (connecting via
    room access token + PlainTransport / WebRTC client) so STT, LLM, and TTS
    pipelines remain isolated from SFU packet routing.
    """

    def __init__(
        self,
        config: AIParticipantConfig,
        stt: STTEngine,
        llm: LLMResponder,
        tts: TTSEngine,
    ) -> None:
        self.config = config
        self.stt = stt
        self.llm = llm
        self.tts = tts

    @abstractmethod
    async def join_room(self, token: str, signaling_url: str) -> None:
        """Authenticate and join the target voice room."""

    @abstractmethod
    async def receive_audio(self) -> AsyncIterator[AudioFrame]:
        """Consume incoming audio frames from human/other room participants."""

    @abstractmethod
    async def send_audio(self, frames: AsyncIterator[AudioFrame]) -> None:
        """Publish synthesized speech audio frames back into the room."""

    @abstractmethod
    async def leave_room(self) -> None:
        """Detach from the room and release media bridge resources."""
