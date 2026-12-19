from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"


class AIRuntimeSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(ROOT_ENV) if ROOT_ENV.exists() else None,
        env_file_encoding="utf-8",
        extra="ignore",
    )

    yourvoice_env: str = "development"
    log_level: str = "INFO"

    ai_runtime_host: str = "127.0.0.1"
    ai_runtime_port: int = 8010
    control_internal_url: str = "http://127.0.0.1:8000"
    media_internal_url: str = "http://127.0.0.1:3001"
    internal_api_secret: str = "dev-internal-control-media-secret-change-me"
    rtp_bind_ip: str = "127.0.0.1"

    ai_provider_mode: str = "live"  # "live" or "mock"
    openai_api_key: str = ""
    openai_model: str = "gpt-4o-mini"
    deepgram_api_key: str = ""
    elevenlabs_api_key: str = ""
    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.6-flash"
    gemini_stt_model: str = "gemini-3.5-transcribe"
    gemini_tts_model: str = "gemini-3.8-flash-tts"
    default_tts_voice: str = "google-te-IN"
    vad_silence_ms: int = 450


@lru_cache
def get_settings() -> AIRuntimeSettings:
    return AIRuntimeSettings()
