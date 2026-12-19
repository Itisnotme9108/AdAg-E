from __future__ import annotations

from dataclasses import dataclass
import re


@dataclass(frozen=True)
class LanguageProfile:
    code: str
    bcp47: str
    name: str
    stt_language: str
    tts_voice: str
    tts_provider_hint: str


LANGUAGE_PROFILES: dict[str, LanguageProfile] = {
    "en": LanguageProfile(
        code="en",
        bcp47="en-US",
        name="English",
        stt_language="en-US",
        tts_voice="alloy",
        tts_provider_hint="openai",
    ),
    "te": LanguageProfile(
        code="te",
        bcp47="te-IN",
        name="Telugu",
        stt_language="te-IN",
        tts_voice="google-te-IN",
        tts_provider_hint="google_tts",
    ),
    "hi": LanguageProfile(
        code="hi",
        bcp47="hi-IN",
        name="Hindi",
        stt_language="hi-IN",
        tts_voice="aditi",
        tts_provider_hint="google_tts",
    ),
    "es": LanguageProfile(
        code="es",
        bcp47="es-ES",
        name="Spanish",
        stt_language="es-ES",
        tts_voice="lucia",
        tts_provider_hint="elevenlabs",
    ),
    "fr": LanguageProfile(
        code="fr",
        bcp47="fr-FR",
        name="French",
        stt_language="fr-FR",
        tts_voice="celine",
        tts_provider_hint="elevenlabs",
    ),
}

_TELUGU_RE = re.compile(r"[\u0C00-\u0C7F]")
_DEVANAGARI_RE = re.compile(r"[\u0900-\u097F]")
_SPANISH_HINTS = ("hola", "gracias", "cita", "buenos", "por favor", "español", "necesito", "quiero")
_FRENCH_HINTS = ("bonjour", "merci", "rendez-vous", "s'il vous", "français", "salut")
_HINDI_ROMAN_HINTS = ("namaste", "dhanyavad", "kripya", "hindi", "samay", "aap", "kaise ho", "madad")
_TELUGU_ROMAN_HINTS = (
    "namaskaram",
    "namaste telugu",
    "ela unnaru",
    "bagunnara",
    "bagunnanu",
    "dhanyavadalu",
    "sahayam",
    "cheppandi",
    "kavali",
    "telugu",
    "eemiti",
    "emiti",
    "ekkada",
    "eppudu",
    "meeru",
    "nenu",
    "avunu",
    "kaadu",
    "sare",
    "chestunnanu",
    "chala bagundi",
)


def normalize_language(lang: str | None) -> str:
    if not lang:
        return "en"
    raw = lang.strip().lower()
    if raw in ("telugu", "tel"):
        return "te"
    if raw in ("hindi", "hin"):
        return "hi"
    if raw in ("spanish", "spa"):
        return "es"
    if raw in ("french", "fra"):
        return "fr"
    if raw in ("english", "eng"):
        return "en"
    base = raw.split("-")[0].split("_")[0]
    return base if base in LANGUAGE_PROFILES else "en"


def contains_telugu_script(text: str) -> bool:
    return bool(_TELUGU_RE.search(text))


def contains_non_ascii_speech_script(text: str) -> bool:
    """Detect scripts (Telugu, Devanagari) that English-only SAPI5 voices cannot synthesize."""
    return bool(_TELUGU_RE.search(text) or _DEVANAGARI_RE.search(text))


def get_language_profile(lang: str | None, override_voice: str | None = None) -> LanguageProfile:
    code = normalize_language(lang)
    prof = LANGUAGE_PROFILES[code]
    if override_voice:
        return LanguageProfile(
            code=prof.code,
            bcp47=prof.bcp47,
            name=prof.name,
            stt_language=prof.stt_language,
            tts_voice=override_voice,
            tts_provider_hint=prof.tts_provider_hint,
        )
    return prof


def detect_language(text: str, current_lang: str = "en") -> str:
    """Script + lexical detector supporting Telugu (te-IN), Hindi, Spanish, French, English, and mixed inputs."""
    lowered = text.lower().strip()
    if "[lang:" in lowered:
        m = re.search(r"\[lang:([a-z]{2})", lowered)
        if m:
            return normalize_language(m.group(1))

    te_chars = len(_TELUGU_RE.findall(text))
    hi_chars = len(_DEVANAGARI_RE.findall(text))
    if te_chars > 0 or hi_chars > 0:
        # Handle Telugu-Hindi or Telugu-English mixed sentences by script dominance
        return "te" if te_chars >= hi_chars else "hi"

    if any(tok in lowered for tok in _TELUGU_ROMAN_HINTS):
        return "te"
    if any(tok in lowered for tok in _SPANISH_HINTS) or any(ch in lowered for ch in ("¿", "¡", "ñ")):
        return "es"
    if any(tok in lowered for tok in _FRENCH_HINTS):
        return "fr"
    if any(tok in lowered for tok in _HINDI_ROMAN_HINTS):
        return "hi"
    return normalize_language(current_lang)
