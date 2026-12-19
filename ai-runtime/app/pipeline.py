from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
import re
import time
from typing import Any

import httpx

from app.config import get_settings
from app.http_pool import get_http_client
from app.multilingual import detect_language, get_language_profile, normalize_language
from app.opus_rtp import compute_wav_rms, is_valid_opus_packet, opus_packets_to_wav
from app.providers import AudioFrame, LLMResponder, STTEngine, TTSEngine, build_providers
from app.rtp_audio import RtpMediaEndpoint
from app.tools import ToolExecutor

logger = logging.getLogger("yourvoice.ai_runtime.pipeline")

_CLAUSE_PUNCT_RE = re.compile(r"[.!?\u0964|\n;]$")
_CLAUSE_PAUSE_RE = re.compile(r"[,:\u060C]$")


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = (len(s) - 1) * (pct / 100.0)
    lo = int(idx)
    hi = min(lo + 1, len(s) - 1)
    return round(s[lo] + (s[hi] - s[lo]) * (idx - lo), 1)


@dataclass
class TurnMetrics:
    vad_end_ms: int
    stt_final_ms: int
    llm_first_token_ms: int
    tts_first_audio_ms: int
    total_turn_ms: int
    language: str
    first_opus_packet_ms: int = 0
    first_packet_sent_ms: int = 0
    vad_wait_ms: int = 0
    barge_in_cancelled: bool = False


@dataclass
class AgentSessionState:
    agent_id: str
    project_id: str
    room_id: str
    session_id: str
    participant_id: str
    external_user_id: str
    config: dict[str, Any]
    active_language: str = "en"
    runtime_state: str = "connecting"
    bridge_attached: bool = False
    error_message: str | None = None
    running: bool = True
    is_speaking: bool = False
    barge_in_count: int = 0
    turn_count: int = 0
    stt_seconds: int = 0
    llm_prompt_tokens: int = 0
    llm_completion_tokens: int = 0
    tts_characters: int = 0
    last_input_rms: float = 0.0
    last_output_rms: float = 0.0
    last_activity_at: float = field(default_factory=time.monotonic)
    turns: list[TurnMetrics] = field(default_factory=list)
    history: list[dict[str, str]] = field(default_factory=list)


class AgentRuntimeSession:
    """Orchestrates VAD -> STT -> streaming LLM (+tools) -> concurrent TTS -> Opus RTP with barge-in & telemetry."""

    def __init__(
        self,
        *,
        agent_id: str,
        project_id: str,
        room_id: str,
        session_id: str,
        participant_id: str,
        external_user_id: str,
        max_participants: int,
        room_expires_at: str,
        config: dict[str, Any],
        stt: STTEngine | None = None,
        llm: LLMResponder | None = None,
        tts: TTSEngine | None = None,
    ) -> None:
        self.state = AgentSessionState(
            agent_id=agent_id,
            project_id=project_id,
            room_id=room_id,
            session_id=session_id,
            participant_id=participant_id,
            external_user_id=external_user_id,
            config=dict(config),
            active_language=normalize_language(config.get("language", "en")),
        )
        self.max_participants = max_participants
        self.room_expires_at = room_expires_at
        default_stt, default_llm, default_tts = build_providers(config)
        self.stt = stt or default_stt
        self.llm = llm or default_llm
        self.tts = tts or default_tts
        self._custom_providers = any(x is not None for x in (stt, llm, tts))
        self.tools = ToolExecutor(allowlist=list(config.get("tools", ["book_appointment"])))
        vad_ms = int(config.get("vad_silence_ms") or get_settings().vad_silence_ms)
        self.rtp = RtpMediaEndpoint(
            bind_ip=get_settings().rtp_bind_ip,
            silence_hangover_s=vad_ms / 1000.0,
        )
        self.audio_out_queue: asyncio.Queue[AudioFrame | tuple[int, AudioFrame]] = asyncio.Queue(
            maxsize=1024
        )
        self._active_turn_task: asyncio.Task[Any] | None = None
        self._playback_task: asyncio.Task[Any] | None = None
        self._idle_task: asyncio.Task[Any] | None = None
        self._turn_lock = asyncio.Lock()
        self._turn_generation: int = 0
        self._active_turn_start_perf: float | None = None
        self._first_sent_perf_for_turn: float | None = None
        self._media_events_enabled = True
        self._bg_tasks: set[asyncio.Task[Any]] = set()

    def _spawn_bg(self, coro: Any) -> None:
        if not self.state.running and getattr(coro, "close", None):
            pass
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def start(self) -> None:
        self.state.runtime_state = "connecting"
        local_port = await self.rtp.start()
        self.rtp.on_speech_activity = lambda _payload: self.handle_vad_speech_detected(from_rtp=True)
        self.rtp.on_utterance_complete = self._schedule_rtp_utterance
        self.rtp.on_first_packet_sent = self._record_first_packet_sent
        self._playback_task = asyncio.create_task(self._audio_playback_loop())
        self._idle_task = asyncio.create_task(self._idle_watchdog())
        attached = await self._attach_media_bridge(local_port)
        if attached:
            self._spawn_bg(self._set_state("connected"))
            await self._set_state("listening")
        else:
            self.state.runtime_state = "listening"

    def _record_first_packet_sent(self, perf_ts: float) -> None:
        if self._first_sent_perf_for_turn is None:
            self._first_sent_perf_for_turn = perf_ts

    async def _set_state(self, new_state: str, *, error_message: str | None = None) -> None:
        self.state.runtime_state = new_state
        if error_message is not None:
            self.state.error_message = error_message
        elif new_state in {"connected", "listening", "thinking", "speaking"}:
            self.state.error_message = None

        await self._emit_media_event("agent.state", self.snapshot_status())

    def snapshot_status(self) -> dict[str, Any]:
        totals = [float(t.total_turn_ms) for t in self.state.turns]
        first_aud = [float(t.tts_first_audio_ms) for t in self.state.turns]
        avg_latency = round(sum(totals) / len(totals), 1) if totals else None
        last_turn = self.state.turns[-1] if self.state.turns else None
        return {
            "agent_id": self.state.agent_id,
            "room_id": self.state.room_id,
            "participant_id": self.state.participant_id,
            "display_name": self.state.config.get("display_name", "YourVoice AI Agent"),
            "state": self.state.runtime_state,
            "language": self.state.active_language,
            "voice": self.state.config.get("voice")
            or get_language_profile(self.state.active_language).tts_voice,
            "llm_provider": self.state.config.get("llm_provider", "mock"),
            "stt_provider": self.state.config.get("stt_provider", "mock"),
            "tts_provider": self.state.config.get("tts_provider", "mock"),
            "model": self.state.config.get("model"),
            "bridge_attached": self.state.bridge_attached,
            "barge_in_enabled": bool(self.state.config.get("barge_in_enabled", True)),
            "barge_in_count": self.state.barge_in_count,
            "turn_count": self.state.turn_count,
            "avg_turn_latency_ms": avg_latency,
            "p50_latency_ms": _percentile(first_aud, 50.0),
            "p95_latency_ms": _percentile(first_aud, 95.0),
            "max_latency_ms": max(first_aud) if first_aud else None,
            "last_turn_latency": (
                {
                    "vad_wait_ms": last_turn.vad_wait_ms,
                    "stt_final_ms": last_turn.stt_final_ms,
                    "llm_first_token_ms": last_turn.llm_first_token_ms,
                    "tts_first_audio_ms": last_turn.tts_first_audio_ms,
                    "first_opus_packet_ms": last_turn.first_opus_packet_ms,
                    "first_packet_sent_ms": last_turn.first_packet_sent_ms,
                    "total_turn_ms": last_turn.total_turn_ms,
                }
                if last_turn
                else None
            ),
            "received_rtp_packets": self.rtp.received_packets,
            "sent_rtp_packets": self.rtp.sent_packets,
            "input_rms": round(self.state.last_input_rms, 4),
            "output_rms": round(self.state.last_output_rms, 4),
            "error_message": self.state.error_message,
            "timestamp": _utc_iso(),
        }

    async def _attach_media_bridge(self, local_rtp_port: int) -> bool:
        settings = get_settings()
        try:
            client = get_http_client()
            resp = await client.post(
                f"{settings.media_internal_url}/internal/rooms/{self.state.room_id}/ai-bridge/attach",
                headers={"X-Internal-Secret": settings.internal_api_secret},
                json={
                    "project_id": self.state.project_id,
                    "participant_id": self.state.participant_id,
                    "external_user_id": self.state.external_user_id,
                    "display_name": self.state.config.get("display_name", "YourVoice AI Agent"),
                    "session_id": self.state.session_id,
                    "max_participants": self.max_participants,
                    "room_expires_at": self.room_expires_at,
                    "target_ip": settings.rtp_bind_ip,
                    "target_rtp_port": local_rtp_port,
                },
                timeout=httpx.Timeout(3.0, connect=0.4),
            )
            if resp.status_code == 200:
                data = resp.json()
                self.rtp.set_ingest_target(data["ingestIp"], int(data["ingestPort"]))
                self.state.bridge_attached = True
                return True
            self.state.error_message = f"Media bridge attach HTTP {resp.status_code}"
        except Exception as exc:
            self._media_events_enabled = False
            logger.debug("Media bridge attach skipped/unavailable: %s", type(exc).__name__)
        return False

    async def _detach_media_bridge(self) -> None:
        if not self._media_events_enabled:
            self.state.bridge_attached = False
            return
        settings = get_settings()
        try:
            client = get_http_client()
            await client.post(
                f"{settings.media_internal_url}/internal/rooms/{self.state.room_id}/ai-bridge/detach",
                headers={"X-Internal-Secret": settings.internal_api_secret},
                json={"participant_id": self.state.participant_id},
                timeout=httpx.Timeout(2.0, connect=0.3),
            )
        except Exception:
            pass
        self.state.bridge_attached = False

    async def _emit_media_event(self, event_type: str, payload: dict[str, Any]) -> None:
        if not self._media_events_enabled:
            return
        settings = get_settings()
        try:
            client = get_http_client()
            await client.post(
                f"{settings.media_internal_url}/internal/rooms/{self.state.room_id}/ai-events",
                headers={"X-Internal-Secret": settings.internal_api_secret},
                json={"type": event_type, "payload": payload},
                timeout=httpx.Timeout(1.5, connect=0.3),
            )
        except Exception:
            pass

    def _schedule_rtp_utterance(self, packets: list[bytes], speech_end_perf: float) -> None:
        if not self.state.running or self._turn_lock.locked():
            return
        asyncio.create_task(self._process_rtp_utterance(packets, speech_end_perf))

    async def _process_rtp_utterance(self, packets: list[bytes], speech_end_perf: float) -> None:
        try:
            wav_bytes = await asyncio.to_thread(opus_packets_to_wav, packets)
            if not wav_bytes:
                return
            rms = compute_wav_rms(wav_bytes)
            self.state.last_input_rms = rms
            if rms < 0.008:
                return
            frame = AudioFrame(
                sample_rate=16000,
                channels=1,
                payload=wav_bytes,
                codec="wav",
                timestamp_ms=0,
            )
            await self.process_turn(
                audio_frames=[frame],
                speaker_id="room_participant",
                speech_end_perf=speech_end_perf,
            )
        except Exception as exc:
            logger.warning("RTP utterance processing error (%s): %s", self.state.agent_id, exc)
            if self.state.running:
                await self._set_state("listening", error_message=str(exc))

    async def _audio_playback_loop(self) -> None:
        next_deadline = time.monotonic()
        emitted_in_burst = False
        while self.state.running:
            try:
                item = await asyncio.wait_for(self.audio_out_queue.get(), timeout=0.12)
                if isinstance(item, tuple):
                    frame_gen, frame = item
                    if frame_gen != self._turn_generation:
                        continue
                else:
                    frame = item

                if frame.codec.startswith("opus:") and len(frame.payload) > 0:
                    if not is_valid_opus_packet(frame.payload):
                        continue

                now = time.monotonic()
                if not emitted_in_burst:
                    next_deadline = now
                    self.rtp.reset_outbound_burst()
                    emitted_in_burst = True
                    self.state.last_output_rms = 0.24
                if next_deadline > now:
                    await asyncio.sleep(min(0.025, next_deadline - now))
                self.rtp.send_audio_payload(frame.payload)
                next_deadline += 0.020
            except asyncio.TimeoutError:
                if emitted_in_burst and self.audio_out_queue.empty():
                    emitted_in_burst = False
                    self.state.last_output_rms = 0.0
                    active_busy = (
                        self._active_turn_task is not None and not self._active_turn_task.done()
                    )
                    if (
                        not self.state.is_speaking
                        and not active_busy
                        and self.state.runtime_state == "speaking"
                    ):
                        await self._set_state("listening")
                continue
            except asyncio.CancelledError:
                break

    async def _idle_watchdog(self) -> None:
        timeout_s = float(self.state.config.get("idle_timeout_seconds", 300))
        while self.state.running:
            await asyncio.sleep(min(5.0, max(0.5, timeout_s / 4)))
            if time.monotonic() - self.state.last_activity_at >= timeout_s:
                logger.info("AI agent idle timeout reached (%s)", self.state.agent_id)
                await self.stop(reason="idle_timeout")
                break

    def handle_vad_speech_detected(self, *, from_rtp: bool = False) -> None:
        self.state.last_activity_at = time.monotonic()
        if not bool(self.state.config.get("barge_in_enabled", True)):
            return
        if from_rtp:
            should_barge = self.state.is_speaking or not self.audio_out_queue.empty()
        else:
            has_active_turn = (
                self._active_turn_task is not None and not self._active_turn_task.done()
            )
            should_barge = (
                self.state.is_speaking or has_active_turn or not self.audio_out_queue.empty()
            )
        if should_barge:
            self.trigger_barge_in()
            self._spawn_bg(self._emit_interrupted_then_listening())

    async def _emit_interrupted_then_listening(self) -> None:
        if not self.state.running:
            return
        await self._set_state("interrupted")
        await asyncio.sleep(0.15)
        if (
            self.state.running
            and not self.state.is_speaking
            and self.state.runtime_state == "interrupted"
        ):
            await self._set_state("listening")

    def trigger_barge_in(self) -> None:
        """Immediately stops active TTS/LLM, bumps generation ID to discard stale frames, and flushes queue."""
        self._turn_generation += 1
        self.state.barge_in_count += 1
        self.state.is_speaking = False
        self.state.last_output_rms = 0.0
        self.state.runtime_state = "interrupted"
        if self._active_turn_task and not self._active_turn_task.done():
            self._active_turn_task.cancel()
        while not self.audio_out_queue.empty():
            try:
                self.audio_out_queue.get_nowait()
            except asyncio.QueueEmpty:
                break

    def update_config(self, updates: dict[str, Any]) -> None:
        self.state.config.update(updates)
        if "language" in updates and updates["language"]:
            self.state.active_language = normalize_language(updates["language"])
        if "vad_silence_ms" in updates and updates["vad_silence_ms"]:
            self.rtp.set_vad_silence_ms(int(updates["vad_silence_ms"]))
        if "tools" in updates and isinstance(updates["tools"], list):
            self.tools.allowlist = set(updates["tools"])
        provider_keys = {"stt_provider", "llm_provider", "tts_provider", "model"}
        if not self._custom_providers and provider_keys.intersection(updates.keys()):
            self.stt, self.llm, self.tts = build_providers(self.state.config)
        if self.state.running:
            self._spawn_bg(self._emit_media_event("agent.state", self.snapshot_status()))

    def _should_flush_clause(self, buf: str, *, is_first_clause: bool) -> bool:
        stripped = buf.strip()
        if not stripped:
            return False
        if _CLAUSE_PUNCT_RE.search(stripped) and len(stripped) >= 5:
            return True
        if _CLAUSE_PAUSE_RE.search(stripped) and len(stripped) >= 18:
            return True
        if is_first_clause and len(stripped) >= 40 and buf.endswith(" "):
            return True
        return False

    async def process_turn(
        self,
        *,
        text: str | None = None,
        audio_frames: list[AudioFrame] | None = None,
        speaker_id: str = "human_user",
        language_hint: str | None = None,
        speech_end_perf: float | None = None,
    ) -> dict[str, Any]:
        """Executes VAD -> STT -> streaming LLM (+tools) -> concurrent TTS -> Opus RTP for one turn."""
        if self.state.is_speaking and bool(self.state.config.get("barge_in_enabled", True)):
            self.trigger_barge_in()

        self.state.last_activity_at = time.monotonic()
        self._turn_generation += 1
        turn_gen = self._turn_generation
        t_vad_end = speech_end_perf or time.perf_counter()
        vad_wait_ms = (
            int(round(self.rtp.silence_hangover_s * 1000)) if speech_end_perf is not None else 0
        )
        self._active_turn_start_perf = t_vad_end
        self._first_sent_perf_for_turn = None
        turn_timestamps: dict[str, str] = {"speech_end_detected_at": _utc_iso()}

        async def _run_turn() -> dict[str, Any]:
            try:
                # 1. STT Stage
                if audio_frames:
                    async def _frame_gen() -> AsyncIterator[AudioFrame]:
                        for f in audio_frames:
                            yield f

                    parts: list[str] = []
                    async for piece in self.stt.transcribe_stream(
                        _frame_gen(), language=self.state.active_language
                    ):
                        parts.append(piece)
                    user_text = " ".join(parts).strip()
                    stt_secs = max(1, len(audio_frames) // 50 or 1)
                else:
                    user_text = (text or "").strip()
                    stt_secs = max(1, len(user_text.split()) // 3)
                t_stt_final = time.perf_counter()
                turn_timestamps["stt_final_at"] = _utc_iso()

                if not user_text:
                    self._spawn_bg(self._set_state("listening"))
                    return {
                        "agent_id": self.state.agent_id,
                        "skipped": True,
                        "reason": "empty_transcript",
                    }

                # 2. Multilingual Detection & Mid-Conversation Switch (including Telugu te-IN & mixed)
                auto_detect = bool(self.state.config.get("auto_detect_language", True))
                if language_hint:
                    detected_lang = normalize_language(language_hint)
                    self.state.active_language = detected_lang
                elif auto_detect and user_text:
                    detected_lang = detect_language(
                        user_text, current_lang=self.state.active_language
                    )
                    self.state.active_language = detected_lang
                else:
                    detected_lang = self.state.active_language

                profile = get_language_profile(
                    detected_lang, override_voice=self.state.config.get("voice")
                )
                stt_ms = int((t_stt_final - t_vad_end) * 1000)

                # Non-blocking UI updates so LLM begins immediately with zero HTTP wait
                self._spawn_bg(
                    self._emit_media_event(
                        "agent.transcript",
                        {
                            "agent_id": self.state.agent_id,
                            "participant_id": self.state.participant_id,
                            "speaker_type": "human",
                            "speaker_id": speaker_id,
                            "language": detected_lang,
                            "text": user_text,
                            "latency_ms": stt_ms,
                            "timestamp": _utc_iso(),
                        },
                    )
                )
                self._spawn_bg(self._set_state("thinking"))

                # 3 + 4. Concurrent Streaming LLM -> Sentence/Clause Queue -> Concurrent TTS -> Opus Queue
                clause_queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=32)
                raw_chunks: list[str] = []
                tool_result_holder: list[dict[str, Any] | None] = [None]
                timing_state: dict[str, float | None] = {
                    "llm_first": None,
                    "tts_first": None,
                    "opus_first": None,
                }
                synthesized_frames_box = [0]

                async def _llm_producer() -> None:
                    buf = ""
                    clauses_emitted = 0
                    potential_tool_json = False
                    try:
                        async for chunk in self.llm.generate_stream(
                            user_text,
                            {
                                "language": detected_lang,
                                "auto_detect_language": auto_detect,
                                "speaker_id": speaker_id,
                                "system_prompt": self.state.config.get("system_prompt", ""),
                                "history": self.state.history,
                                "context_window_turns": self.state.config.get(
                                    "context_window_turns", 10
                                ),
                            },
                        ):
                            if turn_gen != self._turn_generation:
                                return
                            if timing_state["llm_first"] is None and chunk.strip():
                                timing_state["llm_first"] = time.perf_counter()
                                turn_timestamps["llm_first_token_at"] = _utc_iso()

                            raw_chunks.append(chunk)
                            buf += chunk

                            if not potential_tool_json and buf.lstrip().startswith("{"):
                                potential_tool_json = True

                            if not potential_tool_json and self._should_flush_clause(
                                buf, is_first_clause=(clauses_emitted == 0)
                            ):
                                clause_to_send = buf.strip()
                                buf = ""
                                if clause_to_send:
                                    clauses_emitted += 1
                                    await clause_queue.put(clause_to_send)

                        remainder = buf.strip()
                        full_text = "".join(raw_chunks).strip()
                        if (
                            potential_tool_json
                            and full_text.startswith("{")
                            and '"tool_call"' in full_text
                        ):
                            try:
                                parsed = json.loads(full_text)
                                tc = parsed.get("tool_call", {})
                                res_obj = await self.tools.execute(
                                    str(tc["name"]), dict(tc.get("arguments", {}))
                                )
                                tool_result_holder[0] = res_obj
                                if detected_lang == "te":
                                    final_msg = f"మీ అపాయింట్‌మెంట్ ({res_obj['booking_id']}) {res_obj['date']} న {res_obj['time']} కి నిర్ధారించబడింది."
                                elif detected_lang == "es":
                                    final_msg = f"Cita confirmada ({res_obj['booking_id']}) para {res_obj['date']} a las {res_obj['time']}."
                                elif detected_lang == "hi":
                                    final_msg = f"आपकी अपॉइंटमेंट ({res_obj['booking_id']}) {res_obj['date']} को {res_obj['time']} बजे बुक हो गई है।"
                                else:
                                    final_msg = f"Appointment confirmed ({res_obj['booking_id']}) for {res_obj['date']} at {res_obj['time']}."
                                raw_chunks.clear()
                                raw_chunks.append(final_msg)
                                await clause_queue.put(final_msg)
                            except Exception as exc:
                                err_msg = f"Tool error: {exc}"
                                raw_chunks.clear()
                                raw_chunks.append(err_msg)
                                await clause_queue.put(err_msg)
                        elif remainder:
                            await clause_queue.put(remainder)
                    finally:
                        await clause_queue.put(None)

                async def _tts_consumer() -> None:
                    while True:
                        clause = await clause_queue.get()
                        if clause is None:
                            break
                        if turn_gen != self._turn_generation:
                            break
                        if not clause.strip():
                            continue
                        try:
                            async for frame in self.tts.synthesize_stream(
                                clause, language=detected_lang, voice=profile.tts_voice
                            ):
                                if turn_gen != self._turn_generation:
                                    return
                                if timing_state["tts_first"] is None:
                                    now_tts = time.perf_counter()
                                    timing_state["tts_first"] = now_tts
                                    timing_state["opus_first"] = now_tts
                                    turn_timestamps["tts_first_chunk_at"] = _utc_iso()
                                    turn_timestamps["first_opus_packet_at"] = _utc_iso()
                                    self.state.is_speaking = True
                                    self._spawn_bg(self._set_state("speaking"))
                                synthesized_frames_box[0] += 1
                                if not self.audio_out_queue.full():
                                    await self.audio_out_queue.put((turn_gen, frame))
                        except asyncio.CancelledError:
                            raise
                        except Exception as tts_exc:
                            logger.warning(
                                "TTS clause synthesis error (%s): %s", self.state.agent_id, tts_exc
                            )
                            raise

                prod_task = asyncio.create_task(_llm_producer())
                cons_task = asyncio.create_task(_tts_consumer())
                try:
                    await asyncio.gather(prod_task, cons_task)
                except asyncio.CancelledError:
                    prod_task.cancel()
                    cons_task.cancel()
                    raise
                except Exception:
                    prod_task.cancel()
                    cons_task.cancel()
                    raise
                finally:
                    self.state.is_speaking = False

                reply_text = "".join(raw_chunks).strip()
                tool_result = tool_result_holder[0]
                t_complete = time.perf_counter()
                turn_timestamps["complete_response_at"] = _utc_iso()

                self.state.history.append({"role": "user", "text": user_text})
                if reply_text:
                    self.state.history.append({"role": "assistant", "text": reply_text})
                if len(self.state.history) > 60:
                    self.state.history = self.state.history[-60:]

                # Yield briefly (max 30ms) so playback loop dispatches packet #1 before reading first_sent_ms
                if synthesized_frames_box[0] > 0 and self._first_sent_perf_for_turn is None:
                    await asyncio.sleep(0.025)

                t_llm_first = timing_state["llm_first"] or t_complete
                t_tts_first = timing_state["tts_first"] or t_complete
                t_opus_first = timing_state["opus_first"] or t_tts_first

                llm_first_ms = max(0, int((t_llm_first - t_vad_end) * 1000))
                tts_first_ms = max(0, int((t_tts_first - t_vad_end) * 1000))
                first_opus_ms = max(0, int((t_opus_first - t_vad_end) * 1000))
                first_sent_ms = (
                    max(0, int((self._first_sent_perf_for_turn - t_vad_end) * 1000))
                    if self._first_sent_perf_for_turn is not None
                    else first_opus_ms
                )
                total_ms = max(1, int((t_complete - t_vad_end) * 1000))

                self._spawn_bg(
                    self._emit_media_event(
                        "agent.transcript",
                        {
                            "agent_id": self.state.agent_id,
                            "participant_id": self.state.participant_id,
                            "speaker_type": "agent",
                            "speaker_id": self.state.external_user_id,
                            "display_name": self.state.config.get(
                                "display_name", "YourVoice AI Agent"
                            ),
                            "language": detected_lang,
                            "text": reply_text,
                            "latency_ms": tts_first_ms or total_ms,
                            "timestamp": _utc_iso(),
                        },
                    )
                )

                metrics = TurnMetrics(
                    vad_end_ms=0,
                    vad_wait_ms=vad_wait_ms,
                    stt_final_ms=stt_ms,
                    llm_first_token_ms=llm_first_ms,
                    tts_first_audio_ms=tts_first_ms,
                    first_opus_packet_ms=first_opus_ms,
                    first_packet_sent_ms=first_sent_ms,
                    total_turn_ms=total_ms,
                    language=detected_lang,
                )
                self.state.turns.append(metrics)
                self.state.turn_count += 1

                llm_usage = getattr(self.llm, "last_usage", None)
                if llm_usage:
                    prompt_tokens = max(1, int(llm_usage.get("prompt_tokens", 0)))
                    completion_tokens = max(1, int(llm_usage.get("completion_tokens", 0)))
                else:
                    prompt_tokens = max(1, len(user_text.split()) * 2)
                    completion_tokens = max(1, len(reply_text.split()) * 2)
                tts_chars = len(reply_text)

                self.state.stt_seconds += stt_secs
                self.state.llm_prompt_tokens += prompt_tokens
                self.state.llm_completion_tokens += completion_tokens
                self.state.tts_characters += tts_chars

                totals = [float(t.total_turn_ms) for t in self.state.turns]
                first_aud = [float(t.tts_first_audio_ms) for t in self.state.turns]

                latency_summary = {
                    "vad_wait_ms": vad_wait_ms,
                    "stt_final_ms": stt_ms,
                    "llm_first_token_ms": llm_first_ms,
                    "tts_first_audio_ms": tts_first_ms,
                    "first_opus_packet_ms": first_opus_ms,
                    "first_packet_sent_ms": first_sent_ms,
                    "total_turn_ms": total_ms,
                    "p50_first_audio_ms": _percentile(first_aud, 50.0),
                    "p95_first_audio_ms": _percentile(first_aud, 95.0),
                    "max_first_audio_ms": max(first_aud) if first_aud else None,
                    "p50_total_ms": _percentile(totals, 50.0),
                    "p95_total_ms": _percentile(totals, 95.0),
                    "max_total_ms": max(totals) if totals else None,
                    "timestamps": turn_timestamps,
                }
                usage_summary = {
                    "stt_seconds": self.state.stt_seconds,
                    "llm_prompt_tokens": self.state.llm_prompt_tokens,
                    "llm_completion_tokens": self.state.llm_completion_tokens,
                    "tts_characters": self.state.tts_characters,
                    "turn_count": self.state.turn_count,
                    "model_used": getattr(self.llm, "last_model_used", None),
                }

                self._spawn_bg(
                    self._emit_media_event(
                        "agent.usage",
                        {
                            "agent_id": self.state.agent_id,
                            "participant_id": self.state.participant_id,
                            "latency_ms": latency_summary,
                            "usage": usage_summary,
                            "timestamp": _utc_iso(),
                        },
                    )
                )

                self._spawn_bg(
                    self._report_telemetry(
                        stt_seconds_delta=stt_secs,
                        llm_prompt_tokens_delta=prompt_tokens,
                        llm_completion_tokens_delta=completion_tokens,
                        tts_characters_delta=tts_chars,
                        turn_latency_ms=total_ms,
                        transcripts=[
                            {
                                "speaker_type": "human",
                                "speaker_id": speaker_id,
                                "language": detected_lang,
                                "text": user_text,
                                "latency_ms": stt_ms,
                            },
                            {
                                "speaker_type": "agent",
                                "speaker_id": self.state.external_user_id,
                                "language": detected_lang,
                                "text": reply_text,
                                "latency_ms": tts_first_ms or total_ms,
                            },
                        ],
                    )
                )

                if self.audio_out_queue.empty():
                    self._spawn_bg(self._set_state("listening"))

                return {
                    "agent_id": self.state.agent_id,
                    "language": detected_lang,
                    "voice": profile.tts_voice,
                    "user_text": user_text,
                    "agent_reply": reply_text,
                    "tool_result": tool_result,
                    "synthesized_frames": synthesized_frames_box[0],
                    "latency_ms": latency_summary,
                    "usage": usage_summary,
                }
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.state.is_speaking = False
                # Keep an active, bridge-connected session alive on transient turn/rate-limit errors
                await self._set_state("listening", error_message=str(exc))
                await self._report_telemetry(error_message=f"Turn error: {exc}")
                raise

        async with self._turn_lock:
            self._active_turn_task = asyncio.create_task(_run_turn())
            try:
                return await self._active_turn_task
            except asyncio.CancelledError:
                return {
                    "agent_id": self.state.agent_id,
                    "cancelled": True,
                    "reason": "barge_in",
                    "barge_in_count": self.state.barge_in_count,
                }

    async def _report_telemetry(self, **payload: Any) -> None:
        settings = get_settings()
        try:
            client = get_http_client()
            await client.post(
                f"{settings.control_internal_url}/internal/v1/agents/{self.state.agent_id}/telemetry",
                headers={"X-Internal-Secret": settings.internal_api_secret},
                json=payload,
                timeout=httpx.Timeout(2.0, connect=0.3),
            )
        except Exception:
            pass

    async def stop(self, reason: str = "stopped") -> None:
        if not self.state.running:
            return
        self.state.running = False
        self.trigger_barge_in()
        self.state.runtime_state = "disconnected"
        if self._playback_task and not self._playback_task.done():
            self._playback_task.cancel()
        if self._idle_task and not self._idle_task.done():
            self._idle_task.cancel()
        for t in list(self._bg_tasks):
            if not t.done():
                t.cancel()
        self._bg_tasks.clear()
        self.rtp.close()
        await self._emit_media_event(
            "agent.state",
            {
                **self.snapshot_status(),
                "state": "disconnected",
                "reason": reason,
            },
        )
        await self._detach_media_bridge()
        await self._report_telemetry(status="stopped", error_message=reason)
