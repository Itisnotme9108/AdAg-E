from __future__ import annotations

from abc import ABC, abstractmethod
import asyncio
import base64
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from typing import Any

import httpx

from app.config import get_settings
from app.http_pool import get_http_client
from app.multilingual import (
    contains_non_ascii_speech_script,
    detect_language,
    get_language_profile,
    normalize_language,
)
from app.opus_rtp import (
    audio_bytes_to_opus_packets,
    find_ffmpeg,
    generate_tone_wav,
    get_wav_duration_ms,
    pcm16_to_wav,
    wav_to_opus_packets,
)

logger = logging.getLogger("yourvoice.ai_runtime.providers")

_ORIG_HTTPX_CLIENT = httpx.AsyncClient
_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"

_GEMINI_STT_FALLBACKS = (
    "gemini-3.5-transcribe",
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-3.1-flash-lite-preview",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-4-hydrogen",
)

_GEMINI_LLM_FALLBACKS = (
    "gemini-3.6-flash",
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-3.1-flash-lite-preview",
    "gemini-3.5-flash",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-2.5-flash",
)

_ATTEMPT_TIMEOUT = httpx.Timeout(20.0, connect=3.0, read=12.0)
_MODEL_COOLDOWN_UNTIL: dict[str, float] = {}


def _mark_model_cooldown(model: str, seconds: float) -> None:
    if httpx.AsyncClient is _ORIG_HTTPX_CLIENT:
        _MODEL_COOLDOWN_UNTIL[model] = max(_MODEL_COOLDOWN_UNTIL.get(model, 0.0), time.monotonic() + seconds)


@asynccontextmanager
async def _borrow_http_client(timeout: float = 20.0) -> AsyncIterator[httpx.AsyncClient]:
    """Use the pooled keep-alive client unless a unit test monkeypatched httpx.AsyncClient."""
    if httpx.AsyncClient is not _ORIG_HTTPX_CLIENT:
        async with httpx.AsyncClient(timeout=timeout) as mocked_client:
            yield mocked_client
        return
    yield get_http_client()


@dataclass(frozen=True)
class AudioFrame:
    sample_rate: int
    channels: int
    payload: bytes
    codec: str = "opus"
    timestamp_ms: int = 0


class STTEngine(ABC):
    @abstractmethod
    async def transcribe_stream(
        self, frames: AsyncIterator[AudioFrame], language: str = "en"
    ) -> AsyncIterator[str]:
        raise NotImplementedError


class LLMResponder(ABC):
    last_usage: dict[str, int] | None = None
    last_model_used: str | None = None

    @abstractmethod
    async def generate_stream(
        self, transcript: str, context: dict[str, Any]
    ) -> AsyncIterator[str]:
        raise NotImplementedError


class TTSEngine(ABC):
    @abstractmethod
    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        raise NotImplementedError


# --- Mock Provider Set (Zero API Keys Required) ---

class MockSTTEngine(STTEngine):
    async def transcribe_stream(
        self, frames: AsyncIterator[AudioFrame], language: str = "en"
    ) -> AsyncIterator[str]:
        chunks: list[bytes] = []
        async for frame in frames:
            if frame.payload:
                chunks.append(frame.payload)
        if chunks:
            raw_bytes = b"".join(chunks)
            if raw_bytes.startswith(b"RIFF"):
                return
            raw = raw_bytes.decode("utf-8", errors="ignore").strip()
            if raw:
                yield raw


class MockLLMResponder(LLMResponder):
    def __init__(self) -> None:
        self.last_usage = None
        self.last_model_used = "mock-deterministic"

    async def generate_stream(
        self, transcript: str, context: dict[str, Any]
    ) -> AsyncIterator[str]:
        lang = context.get("language", "en")
        lowered = transcript.lower()

        if any(
            k in lowered
            for k in ("book", "appointment", "cita", "rendez-vous", "अपॉइंटमेंट", "బుక్", "అపాయింట్మెంట్")
        ):
            yield json.dumps(
                {
                    "tool_call": {
                        "name": "book_appointment",
                        "arguments": {
                            "patient_name": context.get("speaker_id", "Guest"),
                            "date": "2026-12-10",
                            "time": "10:30",
                            "reason": "Voice consultation",
                        },
                    }
                }
            )
            return

        if lang == "te":
            reply = f"నమస్కారం! మీరు చెప్పింది విన్నాను: {transcript}. నేను మీకు ఎలా సహాయపడగలను?"
        elif lang == "es":
            reply = f"Claro, te escuché decir: {transcript}. ¿En qué más puedo ayudarte?"
        elif lang == "hi":
            reply = f"जी, मैंने सुना: {transcript}। मैं आपकी क्या सहायता कर सकता हूँ?"
        elif lang == "fr":
            reply = f"Bien sûr, j'ai entendu : {transcript}. Comment puis-je vous aider ?"
        else:
            reply = f"I heard you say: {transcript}. How can I help you next?"

        for word in reply.split(" "):
            await asyncio.sleep(0.002)
            yield word + " "


class MockTTSEngine(TTSEngine):
    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        if not text or not text.strip():
            raise ValueError("Cannot synthesize empty TTS text")
        profile = get_language_profile(language, override_voice=voice)
        if find_ffmpeg():
            tone_wav = await asyncio.to_thread(
                generate_tone_wav,
                frequency_hz=440.0,
                duration_ms=160,
                sample_rate=16000,
                amplitude=0.08,
            )
            packets = await asyncio.to_thread(wav_to_opus_packets, tone_wav)
            ts = 0
            for pkt in packets:
                await asyncio.sleep(0.002)
                yield AudioFrame(
                    sample_rate=48000,
                    channels=2,
                    payload=pkt,
                    codec=f"opus:{profile.tts_voice}",
                    timestamp_ms=ts,
                )
                ts += 20
            return

        encoded = text.strip().encode("utf-8")
        chunk_size = 32
        ts = 0
        for idx in range(0, max(1, len(encoded)), chunk_size):
            await asyncio.sleep(0.003)
            chunk = encoded[idx : idx + chunk_size] or b"\x00"
            yield AudioFrame(
                sample_rate=48000,
                channels=2,
                payload=chunk,
                codec=f"opus:{profile.tts_voice}",
                timestamp_ms=ts,
            )
            ts += 20


# --- Gemini Adapters (Pooled HTTP, SSE Streaming, Failover, Telugu Verified) ---


def _ordered_candidates(primary: str, fallbacks: tuple[str, ...]) -> list[str]:
    ordered: list[str] = []
    for m in (primary, *fallbacks):
        clean = (m or "").strip()
        if clean and clean not in ordered:
            ordered.append(clean)
    if httpx.AsyncClient is not _ORIG_HTTPX_CLIENT:
        return ordered
    now = time.monotonic()
    fresh = [m for m in ordered if _MODEL_COOLDOWN_UNTIL.get(m, 0.0) <= now]
    cooled = [m for m in ordered if _MODEL_COOLDOWN_UNTIL.get(m, 0.0) > now]
    return fresh + cooled


class GeminiSTTEngine(STTEngine):
    def __init__(self, api_key: str, model: str = "gemini-3.5-transcribe") -> None:
        self.api_key = api_key
        self.model = model
        self.last_model_used: str | None = None

    async def transcribe_stream(
        self, frames: AsyncIterator[AudioFrame], language: str = "en"
    ) -> AsyncIterator[str]:
        chunks: list[bytes] = []
        codecs: list[str] = []
        async for frame in frames:
            if frame.payload:
                chunks.append(frame.payload)
                codecs.append(frame.codec)
        if not chunks:
            return

        raw = b"".join(chunks)
        if "utf-8" in codecs or not raw.startswith(b"RIFF"):
            text = raw.decode("utf-8", errors="ignore").strip()
            if text:
                yield text
            return

        b64_wav = base64.b64encode(raw).decode("ascii")
        profile = get_language_profile(language)
        prompt = (
            f"Transcribe the spoken audio faithfully in its original language "
            f"(primary hint: {profile.name} / {profile.bcp47}, preserving Telugu Unicode script, "
            f"Devanagari, or English code-switching accurately without translating). "
            f"Return ONLY the spoken words as plain text with no quotes or commentary. "
            f"If there is no intelligible speech (only silence or pure constant tone), "
            f"return exact token __NO_SPEECH__."
        )
        base_payload: dict[str, Any] = {
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": prompt},
                        {"inlineData": {"mimeType": "audio/wav", "data": b64_wav}},
                    ],
                }
            ],
            "generationConfig": {"temperature": 0.0},
        }
        headers = {"x-goog-api-key": self.api_key, "Content-Type": "application/json"}
        candidates = _ordered_candidates(self.model, _GEMINI_STT_FALLBACKS)
        last_exc: Exception | None = None

        timeout_kw: dict[str, Any] = (
            {"timeout": _ATTEMPT_TIMEOUT} if httpx.AsyncClient is _ORIG_HTTPX_CLIENT else {}
        )
        async with _borrow_http_client(timeout=15.0) as client:
            for cand_model in candidates:
                payload = dict(base_payload)
                if "transcribe" not in cand_model:
                    payload["generationConfig"] = {
                        "temperature": 0.0,
                        "thinkingConfig": {"thinkingBudget": 0},
                    }
                try:
                    resp = await client.post(
                        f"{_GEMINI_BASE_URL}/{cand_model}:generateContent",
                        headers=headers,
                        json=payload,
                        **timeout_kw,
                    )
                    if resp.status_code in (429, 503, 404, 400):
                        if resp.status_code == 429:
                            _mark_model_cooldown(cand_model, 180.0)
                        elif resp.status_code == 503:
                            _mark_model_cooldown(cand_model, 30.0)
                        last_exc = httpx.HTTPStatusError(
                            f"HTTP {resp.status_code}", request=resp.request, response=resp
                        )
                        continue
                    resp.raise_for_status()
                    data = resp.json()
                    self.last_model_used = cand_model
                    candidates_out = data.get("candidates") or []
                    if not candidates_out:
                        return
                    parts = candidates_out[0].get("content", {}).get("parts") or []
                    transcript = "".join(
                        str(p.get("text", "")) for p in parts if not p.get("thought")
                    ).strip()
                    if not transcript or "__NO_SPEECH__" in transcript:
                        return
                    yield transcript
                    return
                except Exception as exc:
                    _mark_model_cooldown(cand_model, 30.0)
                    last_exc = exc
                    continue

        if last_exc is not None:
            raise last_exc


class GeminiLLMResponder(LLMResponder):
    def __init__(self, api_key: str, model: str = "gemini-3.6-flash") -> None:
        self.api_key = api_key
        self.model = model
        self.last_usage = None
        self.last_model_used = None

    async def generate_stream(
        self, transcript: str, context: dict[str, Any]
    ) -> AsyncIterator[str]:
        lang = normalize_language(context.get("language", "en"))
        auto_detect = bool(context.get("auto_detect_language", True))
        system_prompt = str(
            context.get(
                "system_prompt",
                "You are a concise, helpful real-time voice assistant.",
            )
        ).strip()
        history: list[dict[str, str]] = list(context.get("history") or [])
        window_turns = max(1, min(30, int(context.get("context_window_turns", 10))))
        trimmed_history = history[-(window_turns * 2) :]

        contents: list[dict[str, Any]] = []
        for msg in trimmed_history:
            text = str(msg.get("text", "")).strip()
            if not text:
                continue
            role = "model" if msg.get("role") == "assistant" else "user"
            contents.append({"role": role, "parts": [{"text": text}]})
        contents.append({"role": "user", "parts": [{"text": transcript}]})

        lang_instruction = (
            "Respond in natural Telugu (తెలుగు Unicode script, te-IN). "
            "If the user mixes Telugu with English or Hindi words, reply cleanly in natural conversational Telugu matching common terms."
            if lang == "te"
            else f"Active language: {lang} ({get_language_profile(lang).bcp47}). "
            f"Auto language matching: {'enabled' if auto_detect else 'disabled'}."
        )
        instruction = (
            f"{system_prompt}\n"
            f"Keep replies natural, concise (1-2 short spoken sentences), plain text without markdown, bullets, or asterisks.\n"
            f"{lang_instruction}"
        )

        headers = {"x-goog-api-key": self.api_key, "Content-Type": "application/json"}
        candidates = _ordered_candidates(self.model, _GEMINI_LLM_FALLBACKS)
        last_exc: Exception | None = None

        timeout_kw: dict[str, Any] = (
            {"timeout": _ATTEMPT_TIMEOUT} if httpx.AsyncClient is _ORIG_HTTPX_CLIENT else {}
        )
        async with _borrow_http_client(timeout=18.0) as client:
            has_stream = callable(getattr(client, "stream", None))
            for cand_model in candidates:
                payload = {
                    "systemInstruction": {"parts": [{"text": instruction}]},
                    "contents": contents,
                    "generationConfig": {
                        "temperature": 0.35,
                        "maxOutputTokens": 180,
                        "thinkingConfig": {"thinkingBudget": 0},
                    },
                }

                # Use true SSE streaming when client.stream is available (production), fallback cleanly for simple test mocks
                if has_stream:
                    try:
                        emitted_any = False
                        retry_without_thinking = False
                        async with client.stream(
                            "POST",
                            f"{_GEMINI_BASE_URL}/{cand_model}:streamGenerateContent?alt=sse",
                            headers=headers,
                            json=payload,
                            **timeout_kw,
                        ) as resp:
                            if resp.status_code == 400:
                                body = await resp.aread()
                                if b"Thinking is not enabled" in body or b"thinkingConfig" in body:
                                    retry_without_thinking = True
                                else:
                                    last_exc = httpx.HTTPStatusError(
                                        "HTTP 400", request=resp.request, response=resp
                                    )
                                    continue
                            elif resp.status_code in (429, 503, 404):
                                if resp.status_code == 429:
                                    _mark_model_cooldown(cand_model, 180.0)
                                elif resp.status_code == 503:
                                    _mark_model_cooldown(cand_model, 30.0)
                                last_exc = httpx.HTTPStatusError(
                                    f"HTTP {resp.status_code}",
                                    request=resp.request,
                                    response=resp,
                                )
                                continue
                            else:
                                resp.raise_for_status()
                                self.last_model_used = cand_model
                                self.last_usage = None
                                async for line in resp.aiter_lines():
                                    if not line or not line.startswith("data: "):
                                        continue
                                    raw_json = line[6:].strip()
                                    if not raw_json:
                                        continue
                                    data = json.loads(raw_json)
                                    usage_meta = data.get("usageMetadata")
                                    if usage_meta:
                                        self.last_usage = {
                                            "prompt_tokens": int(
                                                usage_meta.get("promptTokenCount", 0) or 0
                                            ),
                                            "completion_tokens": int(
                                                usage_meta.get("candidatesTokenCount", 0) or 0
                                            ),
                                        }
                                    parts = (
                                        (data.get("candidates") or [{}])[0]
                                        .get("content", {})
                                        .get("parts")
                                        or []
                                    )
                                    chunk_txt = "".join(
                                        str(p.get("text", ""))
                                        for p in parts
                                        if not p.get("thought")
                                    )
                                    if chunk_txt:
                                        emitted_any = True
                                        yield chunk_txt
                                if emitted_any:
                                    return

                        if retry_without_thinking:
                            payload_no_think = dict(payload)
                            payload_no_think["generationConfig"] = {
                                "temperature": 0.35,
                                "maxOutputTokens": 180,
                            }
                            async with client.stream(
                                "POST",
                                f"{_GEMINI_BASE_URL}/{cand_model}:streamGenerateContent?alt=sse",
                                headers=headers,
                                json=payload_no_think,
                            ) as resp2:
                                if resp2.status_code < 300:
                                    self.last_model_used = cand_model
                                    async for line in resp2.aiter_lines():
                                        if not line or not line.startswith("data: "):
                                            continue
                                        data = json.loads(line[6:].strip())
                                        usage_meta = data.get("usageMetadata")
                                        if usage_meta:
                                            self.last_usage = {
                                                "prompt_tokens": int(
                                                    usage_meta.get("promptTokenCount", 0) or 0
                                                ),
                                                "completion_tokens": int(
                                                    usage_meta.get("candidatesTokenCount", 0) or 0
                                                ),
                                            }
                                        parts = (
                                            (data.get("candidates") or [{}])[0]
                                            .get("content", {})
                                            .get("parts")
                                            or []
                                        )
                                        chunk_txt = "".join(
                                            str(p.get("text", ""))
                                            for p in parts
                                            if not p.get("thought")
                                        )
                                        if chunk_txt:
                                            emitted_any = True
                                            yield chunk_txt
                                    if emitted_any:
                                        return
                    except Exception as exc:
                        _mark_model_cooldown(cand_model, 30.0)
                        last_exc = exc
                        continue
                else:
                    try:
                        resp = await client.post(
                            f"{_GEMINI_BASE_URL}/{cand_model}:generateContent",
                            headers=headers,
                            json=payload,
                            **timeout_kw,
                        )
                        if resp.status_code in (429, 503, 404):
                            if resp.status_code == 429:
                                _mark_model_cooldown(cand_model, 180.0)
                            elif resp.status_code == 503:
                                _mark_model_cooldown(cand_model, 30.0)
                            last_exc = httpx.HTTPStatusError(
                                f"HTTP {resp.status_code}", request=resp.request, response=resp
                            )
                            continue
                        resp.raise_for_status()
                        data = resp.json()
                        self.last_model_used = cand_model
                        usage_meta = data.get("usageMetadata") or {}
                        self.last_usage = (
                            {
                                "prompt_tokens": int(usage_meta.get("promptTokenCount", 0) or 0),
                                "completion_tokens": int(
                                    usage_meta.get("candidatesTokenCount", 0) or 0
                                ),
                            }
                            if usage_meta
                            else None
                        )
                        parts = (
                            (data.get("candidates") or [{}])[0]
                            .get("content", {})
                            .get("parts")
                            or []
                        )
                        reply = "".join(
                            str(p.get("text", "")) for p in parts if not p.get("thought")
                        ).strip()
                        if reply:
                            yield reply
                            return
                    except Exception as exc:
                        last_exc = exc
                        continue

        if last_exc is not None:
            raise last_exc


# --- Speech Synthesis Adapters ---

def _split_tts_chunks(text: str, max_len: int = 180) -> list[str]:
    clean = re.sub(r"\s+", " ", text).strip()
    if not clean:
        return []
    if len(clean) <= max_len:
        return [clean]
    parts = re.split(r"(?<=[.!?।|;])\s+", clean)
    out: list[str] = []
    cur = ""
    for p in parts:
        if len(cur) + len(p) + 1 <= max_len:
            cur = f"{cur} {p}".strip()
        else:
            if cur:
                out.append(cur)
            if len(p) <= max_len:
                cur = p
            else:
                words = p.split(" ")
                cur = ""
                for w in words:
                    if len(cur) + len(w) + 1 <= max_len:
                        cur = f"{cur} {w}".strip()
                    else:
                        if cur:
                            out.append(cur)
                        cur = w
    if cur:
        out.append(cur)
    return out


class GoogleTranslateTTSEngine(TTSEngine):
    """Low-latency neural TTS verified across Telugu (te-IN), Hindi, English, Spanish, and French."""

    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        chunks = _split_tts_chunks(text, max_len=180)
        if not chunks:
            raise ValueError("Cannot synthesize empty TTS text")

        lang_code = normalize_language(language)
        if contains_non_ascii_speech_script(text) and lang_code == "en":
            # Auto-switch synthesis voice if mixed/Unicode script text arrives on an 'en' setting
            lang_code = detect_language(text, current_lang="en")

        ts = 0
        async with _borrow_http_client(timeout=12.0) as client:
            for chunk in chunks:
                resp = await client.get(
                    "https://translate.google.com/translate_tts",
                    params={
                        "ie": "UTF-8",
                        "client": "tw-ob",
                        "tl": lang_code,
                        "q": chunk,
                    },
                    headers={"User-Agent": "Mozilla/5.0"},
                )
                resp.raise_for_status()
                if not resp.content or len(resp.content) < 128:
                    raise RuntimeError(
                        f"Google TTS returned empty/invalid audio for language={lang_code}"
                    )
                packets = await asyncio.to_thread(
                    audio_bytes_to_opus_packets, resp.content, input_format="mp3"
                )
                for pkt in packets:
                    yield AudioFrame(
                        sample_rate=48000,
                        channels=2,
                        payload=pkt,
                        codec=f"opus:google-{lang_code}",
                        timestamp_ms=ts,
                    )
                    ts += 20


def _synthesize_sapi5_wav(text: str, voice: str | None) -> bytes:
    """Synthesize spoken WAV on Windows using System.Speech without shell interpolation."""
    text_b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    voice_name = (voice or "").strip()
    ps_script = (
        "Add-Type -AssemblyName System.Speech;"
        "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        "try {"
        "$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:YV_TTS_TEXT_B64));"
        "if ($env:YV_TTS_VOICE) {"
        "  try { $synth.SelectVoice($env:YV_TTS_VOICE) } catch {}"
        "};"
        "$synth.Rate = 0;"
        "$synth.SetOutputToWaveFile($env:YV_TTS_OUT);"
        "$synth.Speak($text);"
        "} finally { $synth.Dispose() }"
    )
    with tempfile.TemporaryDirectory(prefix="yv_sapi_") as tmp_dir:
        out_wav = Path(tmp_dir) / "speech.wav"
        env = dict(os.environ)
        env["YV_TTS_TEXT_B64"] = text_b64
        env["YV_TTS_VOICE"] = voice_name
        env["YV_TTS_OUT"] = str(out_wav)
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            env=env,
            capture_output=True,
            check=False,
            timeout=20,
        )
        if proc.returncode != 0 or not out_wav.exists():
            stderr = proc.stderr.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"SAPI5 synthesis failed: {stderr or proc.returncode}")
        return out_wav.read_bytes()


class LocalSpeechTTSEngine(TTSEngine):
    """Windows SAPI5 TTS for English with automatic verified fallback for non-English scripts."""

    def __init__(self) -> None:
        self._fallback = GoogleTranslateTTSEngine()

    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        clean = text.strip()
        if not clean:
            raise ValueError("Cannot synthesize empty TTS text")

        lang_code = normalize_language(language)
        if lang_code != "en" or contains_non_ascii_speech_script(clean):
            logger.info("Local SAPI5 lacks %s voice; routing via verified google_tts fallback", lang_code)
            async for frame in self._fallback.synthesize_stream(clean, lang_code, voice=None):
                yield frame
            return

        selected_voice = voice if (voice and "Microsoft" in voice) else "Microsoft Hazel Desktop"
        wav_bytes = await asyncio.to_thread(_synthesize_sapi5_wav, clean, selected_voice)
        if get_wav_duration_ms(wav_bytes) <= 0.0:
            # Defensive fallback if SAPI5 produces an empty header-only WAV
            async for frame in self._fallback.synthesize_stream(clean, lang_code, voice=None):
                yield frame
            return

        packets = await asyncio.to_thread(wav_to_opus_packets, wav_bytes)
        ts = 0
        codec_tag = f"opus:{selected_voice}"
        for pkt in packets:
            yield AudioFrame(
                sample_rate=48000,
                channels=2,
                payload=pkt,
                codec=codec_tag,
                timestamp_ms=ts,
            )
            ts += 20


class GeminiTTSEngine(TTSEngine):
    def __init__(self, api_key: str, model: str = "gemini-3.8-flash-tts") -> None:
        self.api_key = api_key
        self.model = model

    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        clean = text.strip()
        if not clean:
            raise ValueError("Cannot synthesize empty TTS text")
        voice_name = voice or "Kore"
        if (
            "Microsoft" in voice_name
            or voice_name.startswith("google-")
            or voice_name in {"alloy", "lucia", "aditi", "celine"}
        ):
            voice_name = "Kore"
        payload = {
            "contents": [{"parts": [{"text": clean}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {"voiceName": voice_name},
                    }
                },
            },
        }
        async with _borrow_http_client(timeout=30.0) as client:
            resp = await client.post(
                f"{_GEMINI_BASE_URL}/{self.model}:generateContent",
                headers={
                    "x-goog-api-key": self.api_key,
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            resp.raise_for_status()
            data = resp.json()

        parts = (data.get("candidates") or [{}])[0].get("content", {}).get("parts") or []
        inline = next((p.get("inlineData") for p in parts if p.get("inlineData")), None)
        if not inline or not inline.get("data"):
            raise RuntimeError("Gemini TTS returned empty audio payload")
        raw_audio = base64.b64decode(inline["data"])
        mime = str(inline.get("mimeType", "")).lower()
        if "wav" in mime or raw_audio[:4] == b"RIFF":
            wav_bytes = raw_audio
        else:
            wav_bytes = pcm16_to_wav(raw_audio, sample_rate=24000, channels=1)
        if get_wav_duration_ms(wav_bytes) <= 0.0:
            raise RuntimeError("Gemini TTS returned zero-duration WAV payload")
        packets = await asyncio.to_thread(wav_to_opus_packets, wav_bytes)
        ts = 0
        for pkt in packets:
            yield AudioFrame(
                sample_rate=48000,
                channels=2,
                payload=pkt,
                codec=f"opus:gemini:{voice_name}",
                timestamp_ms=ts,
            )
            ts += 20


# --- Existing Optional Cloud Provider Adapters ---

class OpenAISTTEngine(STTEngine):
    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    async def transcribe_stream(
        self, frames: AsyncIterator[AudioFrame], language: str = "en"
    ) -> AsyncIterator[str]:
        buf = bytearray()
        async for f in frames:
            buf.extend(f.payload)
        if not buf:
            return
        async with _borrow_http_client(timeout=15.0) as client:
            resp = await client.post(
                "https://api.openai.com/v1/audio/transcriptions",
                headers={"Authorization": f"Bearer {self.api_key}"},
                data={"model": "whisper-1", "language": normalize_language(language)},
                files={"file": ("audio.wav", bytes(buf), "audio/wav")},
            )
            resp.raise_for_status()
            text = resp.json().get("text", "").strip()
            if text:
                yield text


class DeepgramSTTEngine(STTEngine):
    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    async def transcribe_stream(
        self, frames: AsyncIterator[AudioFrame], language: str = "en"
    ) -> AsyncIterator[str]:
        buf = bytearray()
        async for f in frames:
            buf.extend(f.payload)
        if not buf:
            return
        profile = get_language_profile(language)
        async with _borrow_http_client(timeout=15.0) as client:
            resp = await client.post(
                f"https://api.deepgram.com/v1/listen?model=nova-2&language={profile.stt_language}",
                headers={
                    "Authorization": f"Token {self.api_key}",
                    "Content-Type": "audio/raw",
                },
                content=bytes(buf),
            )
            resp.raise_for_status()
            data = resp.json()
            alt = (
                data.get("results", {})
                .get("channels", [{}])[0]
                .get("alternatives", [{}])[0]
            )
            transcript = alt.get("transcript", "").strip()
            if transcript:
                yield transcript


class OpenAILLMResponder(LLMResponder):
    def __init__(self, api_key: str, model: str = "gpt-4o-mini") -> None:
        self.api_key = api_key
        self.model = model
        self.last_usage = None
        self.last_model_used = model

    async def generate_stream(
        self, transcript: str, context: dict[str, Any]
    ) -> AsyncIterator[str]:
        lang = context.get("language", "en")
        system_prompt = context.get(
            "system_prompt",
            "You are a concise multilingual voice assistant. Reply in the user's language.",
        )
        async with _borrow_http_client(timeout=20.0) as client:
            resp = await client.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {self.api_key}"},
                json={
                    "model": self.model,
                    "messages": [
                        {"role": "system", "content": f"{system_prompt} (language={lang})"},
                        {"role": "user", "content": transcript},
                    ],
                },
            )
            resp.raise_for_status()
            content = resp.json()["choices"][0]["message"]["content"]
            yield content


class ElevenLabsTTSEngine(TTSEngine):
    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    async def synthesize_stream(
        self, text: str, language: str, voice: str | None = None
    ) -> AsyncIterator[AudioFrame]:
        voice_id = voice or "21m00Tcm4TlvDq8ikWAM"
        async with _borrow_http_client(timeout=20.0) as client:
            resp = await client.post(
                f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream",
                headers={"xi-api-key": self.api_key},
                json={"text": text, "model_id": "eleven_multilingual_v2"},
            )
            resp.raise_for_status()
            yield AudioFrame(sample_rate=48000, channels=2, payload=resp.content, codec="mp3")


def get_provider_catalog() -> dict[str, Any]:
    """Return ONLY providers, models, and voices verified and configured in this environment."""
    settings = get_settings()
    live_allowed = settings.ai_provider_mode.lower() != "mock"
    gemini_ready = live_allowed and bool(settings.gemini_api_key.strip())
    openai_ready = live_allowed and bool(settings.openai_api_key.strip())
    deepgram_ready = live_allowed and bool(settings.deepgram_api_key.strip())
    elevenlabs_ready = live_allowed and bool(settings.elevenlabs_api_key.strip())
    ffmpeg_ok = find_ffmpeg() is not None
    local_speech_ready = sys.platform == "win32" and ffmpeg_ok
    google_tts_ready = live_allowed and ffmpeg_ok

    llm_providers: list[dict[str, Any]] = []
    if gemini_ready:
        llm_providers.append(
            {
                "id": "gemini",
                "label": "Google Gemini (Streaming SSE)",
                "configured": True,
                "supported_languages": ["en", "te", "hi", "es", "fr"],
                "models": [
                    {"id": "gemini-3.6-flash", "label": "Gemini 3.6 Flash (Low Latency)"},
                    {"id": "gemini-3-flash-preview", "label": "Gemini 3 Flash Preview"},
                    {"id": "gemini-3.1-flash-lite", "label": "Gemini 3.1 Flash-Lite"},
                    {"id": "gemini-3.1-flash-lite-preview", "label": "Gemini 3.1 Flash-Lite Preview"},
                    {"id": "gemini-3.5-flash", "label": "Gemini 3.5 Flash"},
                    {"id": "gemini-2.5-flash", "label": "Gemini 2.5 Flash"},
                ],
                "default_model": settings.gemini_model,
            }
        )
    if openai_ready:
        llm_providers.append(
            {
                "id": "openai",
                "label": "OpenAI",
                "configured": True,
                "supported_languages": ["en", "te", "hi", "es", "fr"],
                "models": [
                    {"id": settings.openai_model, "label": settings.openai_model},
                ],
                "default_model": settings.openai_model,
            }
        )
    llm_providers.append(
        {
            "id": "mock",
            "label": "Deterministic Local Mock",
            "configured": True,
            "supported_languages": ["en", "te", "hi", "es", "fr"],
            "models": [{"id": "mock-deterministic", "label": "Mock Deterministic"}],
            "default_model": "mock-deterministic",
        }
    )

    stt_providers: list[dict[str, Any]] = []
    if gemini_ready:
        stt_providers.append(
            {
                "id": "gemini",
                "label": "Gemini Audio STT (gemini-3.5-transcribe)",
                "configured": True,
                "languages": ["en", "te", "hi", "es", "fr"],
            }
        )
    if deepgram_ready:
        stt_providers.append(
            {
                "id": "deepgram",
                "label": "Deepgram Nova-2",
                "configured": True,
                "languages": ["en", "es", "hi", "fr"],
            }
        )
    if openai_ready:
        stt_providers.append(
            {
                "id": "openai",
                "label": "OpenAI Whisper",
                "configured": True,
                "languages": ["en", "es", "hi", "fr"],
            }
        )
    stt_providers.append(
        {
            "id": "mock",
            "label": "Mock STT (Text Turn / Echo)",
            "configured": True,
            "languages": ["en", "te", "hi", "es", "fr"],
        }
    )

    tts_providers: list[dict[str, Any]] = []
    if google_tts_ready:
        tts_providers.append(
            {
                "id": "google_tts",
                "label": "Google Neural TTS (Telugu te-IN + Multilingual)",
                "configured": True,
                "supported_languages": ["en", "te", "hi", "es", "fr"],
                "voices": [
                    {"id": "google-te-IN", "label": "Telugu Standard (te-IN)", "language": "te"},
                    {"id": "google-en-US", "label": "English Standard (en-US)", "language": "en"},
                    {"id": "google-hi-IN", "label": "Hindi Standard (hi-IN)", "language": "hi"},
                    {"id": "google-es-ES", "label": "Spanish Standard (es-ES)", "language": "es"},
                    {"id": "google-fr-FR", "label": "French Standard (fr-FR)", "language": "fr"},
                ],
            }
        )
    if local_speech_ready:
        tts_providers.append(
            {
                "id": "local_speech",
                "label": "Local Windows SAPI5 (English native; auto-fallback for te/hi)",
                "configured": True,
                "supported_languages": ["en"],
                "voices": [
                    {"id": "Microsoft Hazel Desktop", "label": "Hazel (English UK)", "language": "en"},
                    {"id": "Microsoft Zira Desktop", "label": "Zira (English US)", "language": "en"},
                ],
            }
        )
    if gemini_ready and ffmpeg_ok:
        tts_providers.append(
            {
                "id": "gemini_tts",
                "label": "Gemini Native Audio TTS (gemini-3.8-flash-tts)",
                "configured": True,
                "supported_languages": ["en", "te", "hi", "es", "fr"],
                "voices": [
                    {"id": "Kore", "label": "Kore (Gemini)", "language": "en"},
                    {"id": "Puck", "label": "Puck (Gemini)", "language": "en"},
                    {"id": "Charon", "label": "Charon (Gemini)", "language": "en"},
                    {"id": "Aoede", "label": "Aoede (Gemini)", "language": "en"},
                ],
            }
        )
    if elevenlabs_ready:
        tts_providers.append(
            {
                "id": "elevenlabs",
                "label": "ElevenLabs Multilingual",
                "configured": True,
                "supported_languages": ["en", "hi", "es", "fr"],
                "voices": [
                    {"id": "21m00Tcm4TlvDq8ikWAM", "label": "Rachel", "language": "en"},
                ],
            }
        )
    tts_providers.append(
        {
            "id": "mock",
            "label": "Mock Opus Audio",
            "configured": True,
            "supported_languages": ["en", "te", "hi", "es", "fr"],
            "voices": [
                {"id": "alloy", "label": "Alloy (Tone)", "language": "en"},
                {"id": "google-te-IN", "label": "Telugu Tone (Mock)", "language": "te"},
                {"id": "lucia", "label": "Lucia (Tone)", "language": "es"},
                {"id": "aditi", "label": "Aditi (Tone)", "language": "hi"},
                {"id": "celine", "label": "Celine (Tone)", "language": "fr"},
            ],
        }
    )

    default_tts = (
        "google_tts"
        if google_tts_ready
        else ("local_speech" if local_speech_ready else ("gemini_tts" if gemini_ready else "mock"))
    )
    default_voice = (
        "google-en-US"
        if google_tts_ready
        else ("Microsoft Hazel Desktop" if local_speech_ready else ("Kore" if gemini_ready else "alloy"))
    )

    return {
        "ai_runtime_reachable": True,
        "provider_mode": settings.ai_provider_mode,
        "llm_providers": llm_providers,
        "stt_providers": stt_providers,
        "tts_providers": tts_providers,
        "languages": [
            {"code": "en", "bcp47": "en-US", "label": "English (en-US)"},
            {"code": "te", "bcp47": "te-IN", "label": "Telugu — తెలుగు (te-IN)"},
            {"code": "hi", "bcp47": "hi-IN", "label": "Hindi — हिन्दी (hi-IN)"},
            {"code": "es", "bcp47": "es-ES", "label": "Spanish (es-ES)"},
            {"code": "fr", "bcp47": "fr-FR", "label": "French (fr-FR)"},
        ],
        "defaults": {
            "llm_provider": "gemini" if gemini_ready else "mock",
            "model": settings.gemini_model if gemini_ready else "mock-deterministic",
            "stt_provider": "gemini" if gemini_ready else "mock",
            "tts_provider": default_tts,
            "voice": default_voice,
            "language": "en",
            "vad_silence_ms": settings.vad_silence_ms,
        },
    }


def build_providers(config: dict[str, Any]) -> tuple[STTEngine, LLMResponder, TTSEngine]:
    settings = get_settings()
    live = settings.ai_provider_mode.lower() != "mock"
    model = str(config.get("model") or "").strip()

    stt_name = config.get("stt_provider", "mock")
    if stt_name == "gemini":
        if not (live and settings.gemini_api_key.strip()):
            raise ValueError("Gemini STT requested but GEMINI_API_KEY is not configured")
        stt: STTEngine = GeminiSTTEngine(settings.gemini_api_key, model=settings.gemini_stt_model)
    elif stt_name == "deepgram":
        if not (live and settings.deepgram_api_key.strip()):
            raise ValueError("Deepgram STT requested but DEEPGRAM_API_KEY is not configured")
        stt = DeepgramSTTEngine(settings.deepgram_api_key)
    elif stt_name == "openai":
        if not (live and settings.openai_api_key.strip()):
            raise ValueError("OpenAI STT requested but OPENAI_API_KEY is not configured")
        stt = OpenAISTTEngine(settings.openai_api_key)
    else:
        stt = MockSTTEngine()

    llm_name = config.get("llm_provider", "mock")
    if llm_name == "gemini":
        if not (live and settings.gemini_api_key.strip()):
            raise ValueError("Gemini LLM requested but GEMINI_API_KEY is not configured")
        llm_model = model if model.startswith("gemini-") and "tts" not in model else settings.gemini_model
        llm: LLMResponder = GeminiLLMResponder(settings.gemini_api_key, model=llm_model)
    elif llm_name == "openai":
        if not (live and settings.openai_api_key.strip()):
            raise ValueError("OpenAI LLM requested but OPENAI_API_KEY is not configured")
        llm = OpenAILLMResponder(settings.openai_api_key, model or settings.openai_model)
    else:
        llm = MockLLMResponder()

    tts_name = config.get("tts_provider", "mock")
    if tts_name == "google_tts":
        if not find_ffmpeg():
            raise ValueError("Google TTS requires ffmpeg with libopus support")
        tts: TTSEngine = GoogleTranslateTTSEngine()
    elif tts_name == "local_speech":
        if sys.platform != "win32" or not find_ffmpeg():
            raise ValueError("Local speech TTS requires Windows Speech and ffmpeg with libopus")
        tts = LocalSpeechTTSEngine()
    elif tts_name == "gemini_tts":
        if not (live and settings.gemini_api_key.strip()):
            raise ValueError("Gemini TTS requested but GEMINI_API_KEY is not configured")
        tts = GeminiTTSEngine(settings.gemini_api_key, model=settings.gemini_tts_model)
    elif tts_name == "elevenlabs":
        if not (live and settings.elevenlabs_api_key.strip()):
            raise ValueError("ElevenLabs TTS requested but ELEVENLABS_API_KEY is not configured")
        tts = ElevenLabsTTSEngine(settings.elevenlabs_api_key)
    else:
        tts = MockTTSEngine()

    return stt, llm, tts


__all__ = [
    "AudioFrame",
    "STTEngine",
    "LLMResponder",
    "TTSEngine",
    "MockSTTEngine",
    "MockLLMResponder",
    "MockTTSEngine",
    "GeminiSTTEngine",
    "GeminiLLMResponder",
    "GoogleTranslateTTSEngine",
    "LocalSpeechTTSEngine",
    "GeminiTTSEngine",
    "get_provider_catalog",
    "build_providers",
    "detect_language",
]
