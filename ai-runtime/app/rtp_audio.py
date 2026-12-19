from __future__ import annotations

import asyncio
import struct
import time
from typing import Callable

from app.opus_rtp import is_valid_opus_packet, parse_rtp_packet


def build_rtp_packet(
    payload: bytes,
    *,
    seq: int,
    timestamp: int,
    ssrc: int = 22222222,
    payload_type: int = 111,
    marker: bool = False,
) -> bytes:
    """Packs a minimal RFC 3550 RTP header + Opus payload."""
    pt_byte = (0x80 if marker else 0x00) | (payload_type & 0x7F)
    header = struct.pack(
        "!BBHII",
        0x80,  # V=2, P=0, X=0, CC=0
        pt_byte,
        seq & 0xFFFF,
        timestamp & 0xFFFFFFFF,
        ssrc & 0xFFFFFFFF,
    )
    return header + payload


class _UdpProtocol(asyncio.DatagramProtocol):
    def __init__(self, on_packet: Callable[[bytes], None]) -> None:
        self._on_packet = on_packet
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, _addr: tuple[str, int]) -> None:
        self._on_packet(data)


class RtpMediaEndpoint:
    """Asyncio UDP RTP socket for receiving room egress Opus RTP audio and sending TTS Opus RTP."""

    def __init__(
        self,
        bind_ip: str = "127.0.0.1",
        *,
        silence_hangover_s: float = 0.45,
        max_utterance_packets: int = 125,
        min_speech_packets: int = 8,
        barge_in_packet_threshold: int = 12,
    ) -> None:
        self.bind_ip = bind_ip
        self.local_port: int = 0
        self.silence_hangover_s = max(0.20, min(2.0, float(silence_hangover_s)))
        self.max_utterance_packets = max_utterance_packets
        self.min_speech_packets = min_speech_packets
        self.barge_in_packet_threshold = barge_in_packet_threshold

        self._protocol: _UdpProtocol | None = None
        self._target: tuple[str, int] | None = None
        self._seq = 1
        self._ts = 0
        self.received_packets = 0
        self.received_speech_packets = 0
        self.sent_packets = 0
        self.last_speech_end_perf: float = 0.0
        self.first_outbound_packet_sent_perf: float | None = None

        self._utterance_packets: list[bytes] = []
        self._last_speech_at: float = 0.0
        self._barge_in_triggered_in_burst = False
        self._vad_task: asyncio.Task[None] | None = None
        self._burst_start = True

        self.on_speech_activity: Callable[[bytes], None] | None = None
        self.on_utterance_complete: Callable[[list[bytes], float], None] | None = None
        self.on_first_packet_sent: Callable[[float], None] | None = None

    def set_vad_silence_ms(self, silence_ms: int) -> None:
        self.silence_hangover_s = max(0.20, min(2.0, silence_ms / 1000.0))

    async def start(self) -> int:
        loop = asyncio.get_running_loop()
        transport, protocol = await loop.create_datagram_endpoint(
            lambda: _UdpProtocol(self._handle_incoming),
            local_addr=(self.bind_ip, 0),
        )
        self._protocol = protocol
        sockname = transport.get_extra_info("sockname")
        self.local_port = int(sockname[1])
        self._vad_task = asyncio.create_task(self._vad_watchdog())
        return self.local_port

    def set_ingest_target(self, ip: str, port: int) -> None:
        self._target = (ip, port)

    def _flush_utterance(self) -> None:
        if not self._utterance_packets:
            return
        packets = self._utterance_packets[:]
        self._utterance_packets.clear()
        self._last_speech_at = 0.0
        self._barge_in_triggered_in_burst = False
        if len(packets) >= self.min_speech_packets and self.on_utterance_complete:
            end_perf = time.perf_counter()
            self.last_speech_end_perf = end_perf
            self.on_utterance_complete(packets, end_perf)

    async def _vad_watchdog(self) -> None:
        try:
            while True:
                await asyncio.sleep(0.05)
                if not self._utterance_packets or self._last_speech_at <= 0.0:
                    continue
                idle_for = time.monotonic() - self._last_speech_at
                if idle_for >= self.silence_hangover_s:
                    if len(self._utterance_packets) >= self.min_speech_packets:
                        self._flush_utterance()
                    elif idle_for >= 1.5:
                        self._utterance_packets.clear()
                        self._last_speech_at = 0.0
                        self._barge_in_triggered_in_burst = False
        except asyncio.CancelledError:
            return

    def _handle_incoming(self, data: bytes) -> None:
        self.received_packets += 1
        parsed = parse_rtp_packet(data)
        if not parsed or not parsed.payload:
            return

        payload = parsed.payload
        # Skip Opus DTX / comfort noise / ultra-short silence frames (<=4 bytes)
        is_active = len(payload) > 4 and any(b != 0 for b in payload[:12])
        if not is_active:
            return

        self.received_speech_packets += 1
        self._utterance_packets.append(payload)
        self._last_speech_at = time.monotonic()

        if (
            self.on_speech_activity
            and not self._barge_in_triggered_in_burst
            and len(self._utterance_packets) >= self.barge_in_packet_threshold
        ):
            self._barge_in_triggered_in_burst = True
            self.on_speech_activity(payload)

        if len(self._utterance_packets) >= self.max_utterance_packets:
            self._flush_utterance()

    def reset_outbound_burst(self) -> None:
        self._burst_start = True
        self.first_outbound_packet_sent_perf = None

    def send_audio_payload(self, payload: bytes, ssrc: int = 22222222) -> None:
        if not is_valid_opus_packet(payload):
            return
        if self._burst_start:
            now_perf = time.perf_counter()
            self.first_outbound_packet_sent_perf = now_perf
            if self.on_first_packet_sent:
                self.on_first_packet_sent(now_perf)
        if not self._protocol or not self._protocol.transport or not self._target:
            self._burst_start = False
            return
        pkt = build_rtp_packet(
            payload,
            seq=self._seq,
            timestamp=self._ts,
            ssrc=ssrc,
            marker=self._burst_start,
        )
        self._burst_start = False
        self._seq = (self._seq + 1) & 0xFFFF
        self._ts = (self._ts + 960) & 0xFFFFFFFF
        self._protocol.transport.sendto(pkt, self._target)
        self.sent_packets += 1

    def close(self) -> None:
        if self._vad_task and not self._vad_task.done():
            self._vad_task.cancel()
        self._vad_task = None
        if self._protocol and self._protocol.transport:
            self._protocol.transport.close()
        self._protocol = None
