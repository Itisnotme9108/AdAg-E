from __future__ import annotations

import pytest
from app.adapters.ai_participant import AIParticipantConfig, AudioFrame
from app.adapters.telephony import MockTelephonyAdapter, TelephonyCallStatus


@pytest.mark.asyncio
async def test_mock_telephony_adapter_marks_simulated() -> None:
    adapter = MockTelephonyAdapter()
    call = await adapter.originate_call(
        project_id="proj_1",
        room_id="room_1",
        sip_uri="sip:1001@asterisk.local",
        caller_id="+15550100",
    )
    assert call.simulated is True
    assert call.status == TelephonyCallStatus.INITIATED

    attached = await adapter.attach_to_room(call_id=call.call_id, room_id="room_1")
    assert attached.status == TelephonyCallStatus.CONNECTED
    assert attached.simulated is True

    ended = await adapter.terminate_call(call_id=call.call_id)
    assert ended.status == TelephonyCallStatus.DISCONNECTED


def test_ai_participant_dataclasses() -> None:
    cfg = AIParticipantConfig(room_id="room_1", participant_id="ai_1")
    frame = AudioFrame(sample_rate=48000, channels=1, payload=b"\x00\x01")
    assert cfg.display_name == "YourVoice AI Agent"
    assert frame.codec == "pcm16"
