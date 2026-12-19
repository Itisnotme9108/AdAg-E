from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.pipeline import AgentRuntimeSession
from app.providers import AudioFrame, LLMResponder, TTSEngine
from app.tools import ToolExecutor


@pytest.mark.asyncio
async def test_multilingual_pipeline_and_tool_execution() -> None:
    sess = AgentRuntimeSession(
        agent_id="ag-1",
        project_id="proj-1",
        room_id="room-1",
        session_id="sess-1",
        participant_id="part-1",
        external_user_id="ai_agent_1",
        max_participants=8,
        room_expires_at="2030-01-01T00:00:00+00:00",
        config={
            "language": "en",
            "auto_detect_language": True,
            "tools": ["book_appointment"],
            "idle_timeout_seconds": 120,
        },
    )
    await sess.start()
    try:
        # Turn 1: English
        t1 = await sess.process_turn(text="Hello, how are you?", speaker_id="alice")
        assert t1["language"] == "en"
        assert t1["voice"] == "alloy"
        assert t1["synthesized_frames"] >= 1
        assert t1["latency_ms"]["total_turn_ms"] >= 1

        # Turn 2: Mid-conversation switch to Spanish
        t2 = await sess.process_turn(
            text="Hola, necesito ayuda por favor", speaker_id="alice"
        )
        assert t2["language"] == "es"
        assert t2["voice"] == "lucia"
        assert "Claro" in t2["agent_reply"]

        # Turn 3: Switch to Hindi + tool call (appointment booking)
        t3 = await sess.process_turn(
            text="नमस्ते, कृपया एक अपॉइंटमेंट book करें", speaker_id="alice"
        )
        assert t3["language"] == "hi"
        assert t3["voice"] == "aditi"
        assert t3["tool_result"]["confirmed"] is True
        assert t3["tool_result"]["booking_id"].startswith("appt_")
        assert t3["usage"]["tts_characters"] > 0
        assert t3["usage"]["llm_completion_tokens"] > 0
    finally:
        await sess.stop()


@pytest.mark.asyncio
async def test_barge_in_cancels_llm_and_flushes_tts_queue() -> None:
    class SlowLLM(LLMResponder):
        async def generate_stream(self, transcript: str, context: dict) -> AsyncIterator[str]:
            for idx in range(20):
                await asyncio.sleep(0.05)
                yield f"word{idx} "

    class SlowTTS(TTSEngine):
        async def synthesize_stream(self, text: str, language: str, voice: str | None = None):
            for _ in range(10):
                await asyncio.sleep(0.05)
                yield AudioFrame(sample_rate=48000, channels=2, payload=b"tts-chunk")

    sess = AgentRuntimeSession(
        agent_id="ag-barge",
        project_id="proj-1",
        room_id="room-1",
        session_id="sess-1",
        participant_id="part-barge",
        external_user_id="ai_barge",
        max_participants=8,
        room_expires_at="2030-01-01T00:00:00+00:00",
        config={"language": "en"},
        llm=SlowLLM(),
        tts=SlowTTS(),
    )
    await sess.start()
    try:
        await sess.audio_out_queue.put(AudioFrame(48000, 2, b"queued-1"))
        sess.state.is_speaking = True
        turn_task = asyncio.create_task(sess.process_turn(text="Tell me a long story"))
        await asyncio.sleep(0.03)
        # Human speaks over agent -> barge-in triggers immediately
        sess.handle_vad_speech_detected()
        res = await turn_task
        assert res.get("cancelled") is True
        assert res.get("reason") == "barge_in"
        assert sess.audio_out_queue.empty() is True
    finally:
        await sess.stop()


@pytest.mark.asyncio
async def test_tool_allowlist_schema_validation_and_timeout() -> None:
    executor = ToolExecutor(allowlist=["book_appointment"], timeout_seconds=0.05)

    with pytest.raises(PermissionError):
        await executor.execute("delete_database", {})

    with pytest.raises(ValueError):
        await executor.execute("book_appointment", {"patient_name": ""})

    async def slow_tool(_args):
        await asyncio.sleep(0.2)
        return {"ok": True}

    executor.allowlist.add("slow_tool")
    from pydantic import BaseModel

    class EmptyArgs(BaseModel):
        pass

    executor.register_tool("slow_tool", EmptyArgs, slow_tool)
    with pytest.raises(TimeoutError):
        await executor.execute("slow_tool", {})


def test_ai_runtime_http_endpoints() -> None:
    settings = get_settings()
    headers = {"X-Internal-Secret": settings.internal_api_secret}
    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert client.post("/internal/v1/sessions/start", json={}).status_code == 401

        start_resp = client.post(
            "/internal/v1/sessions/start",
            headers=headers,
            json={
                "agent_id": "ag-http-1",
                "project_id": "proj-1",
                "room_id": "room-1",
                "session_id": "sess-1",
                "participant_id": "part-1",
                "external_user_id": "ai_http_1",
                "room_expires_at": "2030-01-01T00:00:00+00:00",
                "token": "mock-token-123456",
                "config": {"language": "en", "auto_detect_language": True},
            },
        )
        assert start_resp.status_code == 200
        assert start_resp.json()["status"] == "started"

        turn_resp = client.post(
            "/internal/v1/sessions/ag-http-1/turn",
            headers=headers,
            json={"text": "Hola amigo, quiero ayuda"},
        )
        assert turn_resp.status_code == 200
        assert turn_resp.json()["language"] == "es"

        stop_resp = client.post(
            "/internal/v1/sessions/ag-http-1/stop",
            headers=headers,
            json={"reason": "test_done"},
        )
        assert stop_resp.status_code == 200


def test_opus_rtp_round_trip_and_rfc3550_extension_parsing() -> None:
    import struct
    from app.opus_rtp import (
        compute_wav_rms,
        find_ffmpeg,
        generate_tone_wav,
        opus_packets_to_wav,
        parse_rtp_packet,
        wav_to_opus_packets,
    )

    if not find_ffmpeg():
        pytest.skip("ffmpeg binary unavailable")

    wav_in = generate_tone_wav(frequency_hz=520.0, duration_ms=160, amplitude=0.2)
    packets = wav_to_opus_packets(wav_in)
    assert len(packets) >= 6

    # Build RTP packet with CSRC=1 + RFC 3550 header extension + 2-byte padding
    ext_header = struct.pack("!BBHII", 0xB1, 111, 42, 960, 0x12345678)
    csrc = struct.pack("!I", 0xCAFEBABE)
    ext = struct.pack("!HHI", 0xBEDE, 1, 0x11223344)
    padded_rtp = ext_header + csrc + ext + packets[0] + b"\x00\x02"

    parsed = parse_rtp_packet(padded_rtp)
    assert parsed is not None
    assert parsed.sequence == 42
    assert parsed.payload == packets[0]

    wav_out = opus_packets_to_wav(packets)
    assert wav_out.startswith(b"RIFF")
    assert compute_wav_rms(wav_out) > 0.03


def test_provider_catalog_excludes_secrets_and_exposes_providers() -> None:
    settings = get_settings()
    headers = {"X-Internal-Secret": settings.internal_api_secret}
    with TestClient(app) as client:
        resp = client.get("/internal/v1/providers", headers=headers)
        assert resp.status_code == 200
        data = resp.json()
        assert data["ai_runtime_reachable"] is True
        raw = resp.text
        if settings.gemini_api_key:
            assert settings.gemini_api_key not in raw
            assert any(p["id"] == "gemini" for p in data["llm_providers"])
        assert any(p["id"] == "mock" for p in data["llm_providers"])


@pytest.mark.asyncio
async def test_gemini_llm_and_stt_adapters_with_mock_http(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.providers import GeminiLLMResponder, GeminiSTTEngine
    from app.opus_rtp import generate_tone_wav

    class _FakeResp:
        status_code = 200

        def __init__(self, payload: dict) -> None:
            self._payload = payload

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return self._payload

    captured_requests: list[dict] = []

    class _FakeClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb) -> None:
            return None

        async def post(self, url: str, headers=None, json=None):
            captured_requests.append({"url": url, "headers": headers, "json": json})
            if json and "inlineData" in str(json):
                return _FakeResp(
                    {"candidates": [{"content": {"parts": [{"text": "Hello YourVoice"}]}}]}
                )
            return _FakeResp(
                {
                    "candidates": [{"content": {"parts": [{"text": "Loud and clear."}]}}],
                    "usageMetadata": {"promptTokenCount": 14, "candidatesTokenCount": 5},
                }
            )

    monkeypatch.setattr("app.providers.httpx.AsyncClient", _FakeClient)

    stt = GeminiSTTEngine(api_key="test-key", model="gemini-2.5-flash")
    wav_bytes = generate_tone_wav(duration_ms=80)

    async def _frames():
        yield AudioFrame(sample_rate=16000, channels=1, payload=wav_bytes, codec="wav")

    stt_out = [p async for p in stt.transcribe_stream(_frames(), language="en")]
    assert stt_out == ["Hello YourVoice"]

    llm = GeminiLLMResponder(api_key="test-key", model="gemini-2.5-flash")
    llm_out = "".join(
        [
            c
            async for c in llm.generate_stream(
                "How do I sound?",
                {
                    "language": "en",
                    "history": [{"role": "user", "text": "Hi"}, {"role": "assistant", "text": "Hello!"}],
                    "context_window_turns": 5,
                },
            )
        ]
    )
    assert llm_out == "Loud and clear."
    assert llm.last_usage == {"prompt_tokens": 14, "completion_tokens": 5}
    assert captured_requests[-1]["headers"]["x-goog-api-key"] == "test-key"
    assert len(captured_requests[-1]["json"]["contents"]) == 3


@pytest.mark.asyncio
async def test_telugu_detection_mixed_code_switching_and_latency_instrumentation() -> None:
    from app.multilingual import detect_language, normalize_language
    from app.opus_rtp import is_valid_opus_packet

    assert normalize_language("te-IN") == "te"
    assert normalize_language("Telugu") == "te"
    assert detect_language("నమస్కారం! మీరు ఎలా ఉన్నారు?", current_lang="en") == "te"
    # Mixed Telugu-English
    assert detect_language("నేను 4 PM కి meeting schedule చేయాలి", current_lang="en") == "te"
    # Mixed Telugu-Hindi (Telugu dominant vs Hindi dominant)
    assert detect_language("నమస్కారం మీరు ఎలా ఉన్నారు help", current_lang="en") == "te"
    assert detect_language("नमस्ते कृपया मदद करें ok", current_lang="en") == "hi"
    # Romanized Telugu
    assert detect_language("namaskaram ela unnaru", current_lang="en") == "te"

    sess = AgentRuntimeSession(
        agent_id="ag-te-1",
        project_id="proj-1",
        room_id="room-1",
        session_id="sess-1",
        participant_id="part-te",
        external_user_id="ai_te_1",
        max_participants=8,
        room_expires_at="2030-01-01T00:00:00+00:00",
        config={"language": "en", "auto_detect_language": True},
    )
    await sess.start()
    try:
        r1 = await sess.process_turn(text="నమస్కారం! మీరు ఎలా ఉన్నారు?", speaker_id="u1")
        assert r1["language"] == "te"
        assert "నమస్కారం" in r1["agent_reply"]
        assert r1["synthesized_frames"] >= 1
        lm = r1["latency_ms"]
        for key in (
            "vad_wait_ms",
            "stt_final_ms",
            "llm_first_token_ms",
            "tts_first_audio_ms",
            "first_opus_packet_ms",
            "first_packet_sent_ms",
            "total_turn_ms",
            "p50_first_audio_ms",
            "timestamps",
        ):
            assert key in lm
        assert "speech_end_detected_at" in lm["timestamps"]
        assert "complete_response_at" in lm["timestamps"]

        # Verify buffered frames are valid RFC 6716 Opus before RTP transmission
        queued = []
        while not sess.audio_out_queue.empty():
            item = sess.audio_out_queue.get_nowait()
            frame = item[1] if isinstance(item, tuple) else item
            queued.append(frame)
            assert is_valid_opus_packet(frame.payload)
    finally:
        await sess.stop()


@pytest.mark.asyncio
async def test_concurrent_streaming_llm_tts_overlap_and_stale_drop() -> None:
    events: list[str] = []

    class ChunkedLLM(LLMResponder):
        async def generate_stream(self, transcript: str, context: dict) -> AsyncIterator[str]:
            events.append("llm_clause1_start")
            yield "నమస్కారం! "
            await asyncio.sleep(0.08)
            events.append("llm_clause2_done")
            yield "మీకు సహాయం చేయడానికి సిద్ధంగా ఉన్నాను."

    class RecordingTTS(TTSEngine):
        async def synthesize_stream(self, text: str, language: str, voice: str | None = None):
            events.append(f"tts:{text.strip()}")
            yield AudioFrame(sample_rate=48000, channels=2, payload=b"\xf8\xff\xfe", codec="opus:te")

    sess = AgentRuntimeSession(
        agent_id="ag-overlap",
        project_id="proj-1",
        room_id="room-1",
        session_id="sess-1",
        participant_id="part-overlap",
        external_user_id="ai_overlap",
        max_participants=8,
        room_expires_at="2030-01-01T00:00:00+00:00",
        config={"language": "te"},
        llm=ChunkedLLM(),
        tts=RecordingTTS(),
    )
    await sess.start()
    try:
        res = await sess.process_turn(text="నమస్కారం!", speaker_id="u1")
        # TTS on clause 1 must run BEFORE clause 2 finishes LLM streaming
        idx_tts1 = next(i for i, e in enumerate(events) if e.startswith("tts:నమస్కారం"))
        idx_llm2 = events.index("llm_clause2_done")
        assert idx_tts1 < idx_llm2
        assert res["synthesized_frames"] == 2

        # Verify stale-generation frame queued before barge_in is never transmitted
        stale_gen = sess._turn_generation
        await sess.audio_out_queue.put((stale_gen, AudioFrame(48000, 2, b"\xf8\x11\x22", codec="opus:te")))
        before_sent = sess.rtp.sent_packets
        sess.trigger_barge_in()
        await asyncio.sleep(0.05)
        assert sess.rtp.sent_packets == before_sent
    finally:
        await sess.stop()


@pytest.mark.asyncio
async def test_empty_invalid_tts_and_sapi5_telugu_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.opus_rtp import audio_bytes_to_opus_packets, generate_tone_wav, wav_to_opus_packets
    from app.providers import GoogleTranslateTTSEngine, LocalSpeechTTSEngine, MockTTSEngine

    # Empty WAV header (44 bytes, 0 frames) must fail loudly rather than calling ffmpeg blindly
    empty_wav = b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
    with pytest.raises(ValueError, match="zero playable"):
        audio_bytes_to_opus_packets(empty_wav, input_format="wav")

    mock_tts = MockTTSEngine()
    with pytest.raises(ValueError, match="empty"):
        _ = [f async for f in mock_tts.synthesize_stream("   ", "te")]

    # Test LocalSpeechTTSEngine routing Telugu text via GoogleTranslateTTSEngine cleanly
    called_fallback: list[str] = []

    async def _fake_fallback_stream(self, text: str, language: str, voice: str | None = None):
        called_fallback.append(f"{language}:{text}")
        for pkt in wav_to_opus_packets(generate_tone_wav(duration_ms=80)):
            yield AudioFrame(48000, 2, pkt, codec="opus:google-te")

    monkeypatch.setattr(GoogleTranslateTTSEngine, "synthesize_stream", _fake_fallback_stream)
    local_tts = LocalSpeechTTSEngine()
    frames = [f async for f in local_tts.synthesize_stream("నమస్కారం!", "te")]
    assert len(frames) >= 2
    assert called_fallback == ["te:నమస్కారం!"]
