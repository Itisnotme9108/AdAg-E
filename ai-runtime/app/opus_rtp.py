# DEPRECATED: Legacy YourVoice mediasoup PlainTransport RTP helper.
# Retained only for backward-compatibility with existing ai-runtime unit tests.
# YourVideo uses LiveKit Cloud for media transport.
from __future__ import annotations

import array
from dataclasses import dataclass
import io
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import wave


def _build_ogg_crc_table() -> list[int]:
    table: list[int] = []
    for i in range(256):
        r = i << 24
        for _ in range(8):
            if r & 0x80000000:
                r = ((r << 1) ^ 0x04C11DB7) & 0xFFFFFFFF
            else:
                r = (r << 1) & 0xFFFFFFFF
        table.append(r)
    return table


_OGG_CRC_TABLE = _build_ogg_crc_table()


def _ogg_crc(data: bytes) -> int:
    crc = 0
    for byte in data:
        crc = ((crc << 8) ^ _OGG_CRC_TABLE[((crc >> 24) ^ byte) & 0xFF]) & 0xFFFFFFFF
    return crc


def find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    candidates = [
        Path(sys.executable).parent / "ffmpeg.exe",
        Path(sys.executable).parent / "ffmpeg",
        Path(r"C:\Users\Admin\AppData\Local\Python\bin\ffmpeg.exe"),
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return None


@dataclass(frozen=True)
class ParsedRtpPacket:
    payload_type: int
    sequence: int
    timestamp: int
    ssrc: int
    marker: bool
    payload: bytes


def parse_rtp_packet(data: bytes) -> ParsedRtpPacket | None:
    """Parse an RFC 3550 RTP packet, skipping CSRC, extensions, and padding."""
    if len(data) < 12:
        return None
    b0 = data[0]
    b1 = data[1]
    version = (b0 >> 6) & 0x03
    if version != 2:
        return None

    padding = bool(b0 & 0x20)
    extension = bool(b0 & 0x10)
    csrc_count = b0 & 0x0F
    marker = bool(b1 & 0x80)
    payload_type = b1 & 0x7F
    sequence, timestamp, ssrc = struct.unpack("!HII", data[2:12])

    offset = 12 + 4 * csrc_count
    if offset > len(data):
        return None

    if extension:
        if len(data) < offset + 4:
            return None
        ext_len_words = struct.unpack("!HH", data[offset : offset + 4])[1]
        offset += 4 + ext_len_words * 4
        if offset > len(data):
            return None

    end = len(data)
    if padding and end > offset:
        pad_len = data[-1]
        if pad_len == 0 or pad_len > end - offset:
            return None
        end -= pad_len

    payload = data[offset:end]
    return ParsedRtpPacket(
        payload_type=payload_type,
        sequence=sequence,
        timestamp=timestamp,
        ssrc=ssrc,
        marker=marker,
        payload=payload,
    )


def is_valid_opus_packet(packet: bytes) -> bool:
    """Validate basic RFC 6716 Opus packet structure before RTP transmission."""
    if not packet or len(packet) < 2:
        return False
    toc = packet[0]
    frame_count_code = toc & 0x03
    if frame_count_code == 3 and len(packet) < 3:
        return False
    return True


def _make_ogg_page(
    packets: list[bytes],
    granule_pos: int,
    serial: int,
    page_seq: int,
    header_type: int,
) -> bytes:
    segments: list[int] = []
    body_parts: list[bytes] = []
    for pkt in packets:
        remaining = len(pkt)
        while remaining >= 255:
            segments.append(255)
            remaining -= 255
        segments.append(remaining)
        body_parts.append(pkt)

    if len(segments) > 255:
        raise ValueError("Ogg page exceeds 255 lacing segments")

    body = b"".join(body_parts)
    header = (
        struct.pack(
            "<4sBBQIIIB",
            b"OggS",
            0,
            header_type,
            granule_pos,
            serial,
            page_seq,
            0,
            len(segments),
        )
        + bytes(segments)
    )
    crc = _ogg_crc(header + body)
    header_with_crc = (
        struct.pack(
            "<4sBBQIIIB",
            b"OggS",
            0,
            header_type,
            granule_pos,
            serial,
            page_seq,
            crc,
            len(segments),
        )
        + bytes(segments)
    )
    return header_with_crc + body


def wrap_opus_packets_in_ogg(
    packets: list[bytes],
    channels: int = 2,
    sample_rate: int = 48000,
    samples_per_packet: int = 960,
    serial: int = 0x59564149,
) -> bytes:
    """Wrap raw Opus packets in a valid Ogg/Opus byte stream."""
    pre_skip = 312
    opus_head = b"OpusHead" + struct.pack("<BBHIHB", 1, channels, pre_skip, sample_rate, 0, 0)
    vendor = b"YourVoice"
    opus_tags = b"OpusTags" + struct.pack("<I", len(vendor)) + vendor + struct.pack("<I", 0)

    pages: list[bytes] = [
        _make_ogg_page([opus_head], granule_pos=0, serial=serial, page_seq=0, header_type=0x02),
        _make_ogg_page([opus_tags], granule_pos=0, serial=serial, page_seq=1, header_type=0x00),
    ]

    if not packets:
        pages.append(
            _make_ogg_page([b""], granule_pos=pre_skip, serial=serial, page_seq=2, header_type=0x04)
        )
        return b"".join(pages)

    granule = pre_skip
    page_seq = 2
    batch: list[bytes] = []
    batch_segments = 0

    def flush_batch(is_last: bool) -> None:
        nonlocal page_seq, batch, batch_segments
        if not batch:
            return
        pages.append(
            _make_ogg_page(
                batch,
                granule_pos=granule,
                serial=serial,
                page_seq=page_seq,
                header_type=0x04 if is_last else 0x00,
            )
        )
        page_seq += 1
        batch = []
        batch_segments = 0

    for idx, pkt in enumerate(packets):
        needed_segs = (len(pkt) // 255) + 1
        if batch and (batch_segments + needed_segs > 200 or len(batch) >= 25):
            flush_batch(is_last=False)
        batch.append(pkt)
        batch_segments += needed_segs
        granule += samples_per_packet
        if idx == len(packets) - 1:
            flush_batch(is_last=True)

    return b"".join(pages)


def extract_opus_packets_from_ogg(ogg_bytes: bytes) -> list[bytes]:
    """Demux an Ogg/Opus container and return audio Opus packets."""
    packets: list[bytes] = []
    current_packet = bytearray()
    pos = 0
    total = len(ogg_bytes)

    while pos + 27 <= total:
        if ogg_bytes[pos : pos + 4] != b"OggS":
            next_sync = ogg_bytes.find(b"OggS", pos + 1)
            if next_sync == -1:
                break
            pos = next_sync
            continue

        num_segments = ogg_bytes[pos + 26]
        header_end = pos + 27 + num_segments
        if header_end > total:
            break

        lacing = ogg_bytes[pos + 27 : header_end]
        payload_start = header_end
        payload_len = sum(lacing)
        payload_end = payload_start + payload_len
        if payload_end > total:
            break

        seg_offset = payload_start
        for seg_size in lacing:
            current_packet.extend(ogg_bytes[seg_offset : seg_offset + seg_size])
            seg_offset += seg_size
            if seg_size < 255:
                pkt = bytes(current_packet)
                current_packet.clear()
                if pkt and not pkt.startswith(b"OpusHead") and not pkt.startswith(b"OpusTags"):
                    packets.append(pkt)

        pos = payload_end

    if current_packet:
        pkt = bytes(current_packet)
        if not pkt.startswith(b"OpusHead") and not pkt.startswith(b"OpusTags"):
            packets.append(pkt)

    return packets


def _fix_piped_wav_sizes(wav_bytes: bytes) -> bytes:
    """Fix placeholder 0xFFFFFFFF RIFF/data chunk sizes written by piped stdout WAV muxers."""
    if len(wav_bytes) < 44 or wav_bytes[:4] != b"RIFF":
        return wav_bytes
    buf = bytearray(wav_bytes)
    riff_size = len(buf) - 8
    buf[4:8] = struct.pack("<I", riff_size)
    data_idx = buf.find(b"data", 12)
    if data_idx != -1 and data_idx + 8 <= len(buf):
        data_size = len(buf) - (data_idx + 8)
        buf[data_idx + 4 : data_idx + 8] = struct.pack("<I", data_size)
    return bytes(buf)


def opus_packets_to_wav(
    packets: list[bytes],
    channels: int = 2,
    sample_rate: int = 48000,
    out_sample_rate: int = 16000,
) -> bytes:
    """Decode raw Opus RTP payloads into a mono 16-bit PCM WAV via piped ffmpeg."""
    if not packets:
        return b""
    ffmpeg_bin = find_ffmpeg()
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg binary with libopus support was not found")

    ogg_data = wrap_opus_packets_in_ogg(packets, channels=channels, sample_rate=sample_rate)
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-loglevel",
            "error",
            "-y",
            "-f",
            "ogg",
            "-i",
            "pipe:0",
            "-ar",
            str(out_sample_rate),
            "-ac",
            "1",
            "-f",
            "wav",
            "pipe:1",
        ],
        input=ogg_data,
        capture_output=True,
        check=False,
        timeout=15,
    )
    if proc.returncode != 0 or len(proc.stdout) <= 44:
        stderr = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg opus decode failed: {stderr or proc.returncode}")
    return _fix_piped_wav_sizes(proc.stdout)


def audio_bytes_to_opus_packets(
    audio_bytes: bytes,
    *,
    input_format: str = "wav",
    bitrate: str = "24k",
) -> list[bytes]:
    """Encode audio bytes (wav, mp3, ogg) directly into 20ms libopus RTP packets via pipe."""
    if not audio_bytes:
        raise ValueError("Empty audio input supplied to Opus encoder")
    if input_format == "wav" and get_wav_duration_ms(audio_bytes) <= 0.0:
        raise ValueError("WAV input contains zero playable audio samples")

    ffmpeg_bin = find_ffmpeg()
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg binary with libopus support was not found")

    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-loglevel",
            "error",
            "-y",
            "-f",
            input_format,
            "-i",
            "pipe:0",
            "-c:a",
            "libopus",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-frame_duration",
            "20",
            "-b:a",
            bitrate,
            "-application",
            "voip",
            "-f",
            "ogg",
            "pipe:1",
        ],
        input=audio_bytes,
        capture_output=True,
        check=False,
        timeout=20,
    )
    if proc.returncode != 0 or not proc.stdout:
        stderr = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg opus encode failed: {stderr or proc.returncode}")

    packets = [pkt for pkt in extract_opus_packets_from_ogg(proc.stdout) if is_valid_opus_packet(pkt)]
    if not packets:
        raise RuntimeError("Opus encoder produced zero valid Opus frames")
    return packets


def wav_to_opus_packets(wav_bytes: bytes, bitrate: str = "24k") -> list[bytes]:
    """Encode a PCM WAV buffer into 20ms libopus packets suitable for RTP transmission."""
    return audio_bytes_to_opus_packets(wav_bytes, input_format="wav", bitrate=bitrate)


def pcm16_to_wav(pcm_bytes: bytes, sample_rate: int = 24000, channels: int = 1) -> bytes:
    """Wrap raw signed 16-bit little-endian PCM samples into a WAV container."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


def generate_silence_wav(duration_ms: int = 240, sample_rate: int = 16000) -> bytes:
    """Create a valid mono 16-bit PCM WAV buffer of digital silence."""
    num_samples = max(1, int(sample_rate * (duration_ms / 1000.0)))
    return pcm16_to_wav(b"\x00\x00" * num_samples, sample_rate=sample_rate, channels=1)


def generate_tone_wav(
    frequency_hz: float = 440.0,
    duration_ms: int = 240,
    sample_rate: int = 16000,
    amplitude: float = 0.15,
) -> bytes:
    """Create a short mono 16-bit PCM sine wave WAV for deterministic codec testing."""
    num_samples = max(1, int(sample_rate * (duration_ms / 1000.0)))
    samples = array.array("h")
    scale = max(0.0, min(1.0, amplitude)) * 32767.0
    step = 2.0 * math.pi * frequency_hz / sample_rate
    for i in range(num_samples):
        samples.append(int(scale * math.sin(step * i)))
    return pcm16_to_wav(samples.tobytes(), sample_rate=sample_rate, channels=1)


def compute_wav_rms(wav_bytes: bytes) -> float:
    """Compute normalized RMS amplitude (0.0 to 1.0) of a 16-bit PCM WAV buffer."""
    if not wav_bytes:
        return 0.0
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            if wf.getsampwidth() != 2:
                return 0.0
            raw = wf.readframes(wf.getnframes())
    except (wave.Error, EOFError):
        return 0.0
    if len(raw) < 2:
        return 0.0
    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])
    if not samples:
        return 0.0
    sum_sq = sum(s * s for s in samples)
    rms = math.sqrt(sum_sq / len(samples))
    return min(1.0, rms / 32768.0)


def get_wav_duration_ms(wav_bytes: bytes) -> float:
    """Return duration in milliseconds of a WAV buffer, or 0.0 if invalid."""
    if not wav_bytes or len(wav_bytes) <= 44:
        return 0.0
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            rate = wf.getframerate()
            frames = wf.getnframes()
            if rate <= 0 or frames <= 0:
                return 0.0
            return (frames / rate) * 1000.0
    except (wave.Error, EOFError):
        return 0.0
