import {
  Bot,
  Hand,
  Mic,
  MicOff,
  PhoneOff,
  Plus,
  Send,
  User,
  Volume2
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Badge,
  Button,
  Card,
  Select,
  StatusDot,
  type BadgeTone
} from "../../components/ui/Primitives";
import type { VoiceEngineSnapshot } from "../../services/mediasoup/voiceEngine";
import type {
  AgentRuntimeStateEvent,
  AgentSession
} from "../../types/api";
import { formatBytes } from "../../utils/format";
import { AudioWaveform } from "./AudioWaveform";

export interface ConversationMessage {
  id: string;
  speakerType: "human" | "agent" | string;
  speakerLabel: string;
  language: string;
  text: string;
  latencyMs?: number | null;
  timestamp: string;
}

const STATE_BADGE_MAP: Record<
  string,
  { label: string; tone: BadgeTone; dotTone: "neutral" | "success" | "warning" | "danger" | "accent" }
> = {
  connecting: { label: "Connecting", tone: "warning", dotTone: "warning" },
  connected: { label: "Connected", tone: "info", dotTone: "success" },
  listening: { label: "Listening", tone: "success", dotTone: "success" },
  thinking: { label: "Thinking", tone: "warning", dotTone: "warning" },
  speaking: { label: "Speaking", tone: "accent", dotTone: "accent" },
  interrupted: { label: "Interrupted", tone: "warning", dotTone: "warning" },
  disconnected: { label: "Disconnected", tone: "neutral", dotTone: "neutral" },
  failed: { label: "Failed", tone: "danger", dotTone: "danger" }
};

export function AIConversationPanel({
  activeAgent,
  liveAiState,
  messages,
  snapshot,
  audioLevels,
  audioOutputs,
  selectedOutputId,
  outputSelectionSupported,
  isJoined,
  hasJoinedRoom,
  turnBusy,
  onSelectOutputDevice,
  onToggleMute,
  onSendTurn,
  onInterrupt,
  onEndSession,
  onOpenAddAgent,
  languages,
  onChangeLanguage
}: {
  activeAgent: AgentSession | null;
  liveAiState: AgentRuntimeStateEvent | null;
  messages: ConversationMessage[];
  snapshot: VoiceEngineSnapshot;
  audioLevels: Record<string, number>;
  audioOutputs: MediaDeviceInfo[];
  selectedOutputId: string;
  outputSelectionSupported: boolean;
  isJoined: boolean;
  hasJoinedRoom: boolean;
  turnBusy: boolean;
  onSelectOutputDevice: (deviceId: string) => Promise<void>;
  onToggleMute: () => Promise<void>;
  onSendTurn: (text: string) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onEndSession: () => Promise<void>;
  onOpenAddAgent: () => void;
  languages: Array<{ code: string; bcp47?: string; label: string }>;
  onChangeLanguage: (languageCode: string) => Promise<void>;
}) {
  const [promptText, setPromptText] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, liveAiState?.state]);

  const rawState =
    liveAiState?.state ??
    activeAgent?.runtime_state ??
    (activeAgent?.status === "stopped"
      ? "disconnected"
      : activeAgent?.status === "failed"
        ? "failed"
        : activeAgent?.status === "active"
          ? "connected"
          : "disconnected");

  const stateMeta = STATE_BADGE_MAP[rawState] ?? STATE_BADGE_MAP.disconnected;
  const localLevel = snapshot.isMuted ? 0 : audioLevels.local ?? 0;
  const aiLevel = activeAgent
    ? audioLevels[activeAgent.participant_id] ?? liveAiState?.output_rms ?? 0
    : 0;

  const canInterrupt =
    Boolean(activeAgent) &&
    activeAgent?.status === "active" &&
    (rawState === "thinking" || rawState === "speaking");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = promptText.trim();
    if (!cleaned || !activeAgent || turnBusy) return;
    setPromptText("");
    await onSendTurn(cleaned);
  };

  return (
    <Card className="flex flex-col overflow-hidden" data-testid="ai-conversation-panel">
      {/* Header & Lifecycle Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <Bot className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold tracking-tight text-zinc-100">
                {activeAgent
                  ? String(activeAgent.config.display_name ?? "AI Conversation")
                  : "Live AI Conversation"}
              </h2>
              {activeAgent && (
                <Badge tone={stateMeta.tone} data-testid="ai-lifecycle-badge">
                  <StatusDot tone={stateMeta.dotTone} />
                  {stateMeta.label}
                </Badge>
              )}
            </div>
            <p className="text-[11px] text-zinc-400">
              {activeAgent
                ? `${String(activeAgent.config.llm_provider ?? "mock")} · ${String(
                    activeAgent.config.model ?? "default"
                  )} · Voice: ${String(
                    liveAiState?.voice ?? activeAgent.config.voice ?? "default"
                  )} (${String(liveAiState?.language ?? activeAgent.config.language ?? "en")})`
                : "Add an AI participant to start a live human-to-AI voice conversation over YourVoice RTP"}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeAgent && activeAgent.status === "active" && (
            <Select
              aria-label="Active conversation language"
              data-testid="conv-language-select"
              value={String(liveAiState?.language ?? activeAgent.config.language ?? "en")}
              onChange={(e) => void onChangeLanguage(e.target.value)}
              className="!py-1 text-[11px]"
            >
              {languages.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </Select>
          )}
          {!activeAgent || activeAgent.status !== "active" ? (
            <Button
              size="sm"
              variant="primary"
              data-testid="add-ai-participant-btn"
              disabled={!hasJoinedRoom}
              onClick={onOpenAddAgent}
            >
              <Plus className="h-3.5 w-3.5" />
              Add AI Participant
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="secondary"
                data-testid="ai-interrupt-btn"
                disabled={!canInterrupt}
                onClick={() => void onInterrupt()}
              >
                <Hand className="h-3.5 w-3.5" />
                Interrupt
              </Button>
              <Button
                size="sm"
                variant="danger"
                data-testid="ai-end-session-btn"
                onClick={() => void onEndSession()}
              >
                <PhoneOff className="h-3.5 w-3.5" />
                End Session
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Measured Audio Activity Telemetry Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.06] bg-[#0d0e13] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-5">
          <AudioWaveform
            label="Mic Input"
            level={localLevel}
            muted={snapshot.isMuted || !isJoined}
            tone="emerald"
            testId="waveform-mic-input"
          />
          <AudioWaveform
            label="AI Output"
            level={aiLevel}
            muted={!activeAgent || activeAgent.status !== "active"}
            tone="cyan"
            testId="waveform-ai-output"
          />
        </div>
        <div className="flex items-center gap-3 font-mono text-[11px] text-zinc-400">
          <span>{isJoined ? "Audio Connected" : "Audio Idle"}</span>
          <span>·</span>
          <span>TX {formatBytes(snapshot.diagnostics.bytesSent)}</span>
          <span>·</span>
          <span>RX {formatBytes(snapshot.diagnostics.bytesReceived)}</span>
        </div>
      </div>

      {/* Live Conversation Transcript */}
      <div
        ref={scrollRef}
        data-testid="ai-transcript-feed"
        className="h-72 space-y-2.5 overflow-y-auto bg-[#090a0e] p-4"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <Bot className="mb-2 h-6 w-6 text-zinc-600" />
            <div className="text-xs font-medium text-zinc-300">
              {activeAgent
                ? "Connected & Listening for Speech"
                : "No Conversation Yet"}
            </div>
            <p className="mt-1 max-w-md text-[11px] text-zinc-500">
              {activeAgent
                ? "Speak into your microphone or send a prompt turn below. Spoken utterances route over WebRTC Opus RTP to the AI runtime and synthesized replies stream back via mediasoup."
                : "Join a room first, then click Add AI Participant to attach a live AI voice agent."}
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isAgent = msg.speakerType === "agent";
            return (
              <div
                key={msg.id}
                data-testid={`transcript-item-${msg.speakerType}`}
                className={`rounded-md border px-3.5 py-2.5 ${
                  isAgent
                    ? "border-emerald-500/20 bg-[#0e1514]"
                    : "border-white/[0.07] bg-[#121318]"
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium">
                    {isAgent ? (
                      <Bot className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <User className="h-3.5 w-3.5 text-zinc-400" />
                    )}
                    <span className={isAgent ? "text-emerald-300" : "text-zinc-200"}>
                      {msg.speakerLabel}
                    </span>
                    <span className="rounded bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                      {msg.language}
                    </span>
                    {msg.latencyMs != null && (
                      <span className="font-mono text-[10px] text-zinc-500">
                        {msg.latencyMs}ms
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[10px] text-zinc-600">
                    {new Date(msg.timestamp).toLocaleTimeString()}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-zinc-100">{msg.text}</p>
              </div>
            );
          })
        )}

        {activeAgent?.status === "active" &&
          (rawState === "thinking" || rawState === "speaking" || rawState === "interrupted") && (
            <div
              data-testid="ai-live-status-row"
              className="flex items-center gap-2 rounded border border-white/[0.06] bg-[#121318] px-3 py-2 text-[11px] text-zinc-300"
            >
              <StatusDot tone={stateMeta.dotTone} />
              <span>
                {rawState === "thinking"
                  ? "Generating AI response..."
                  : rawState === "speaking"
                    ? "Streaming synthesized Opus audio to room..."
                    : "Playback interrupted by speaker activity."}
              </span>
            </div>
          )}
      </div>

      {/* Microphone, Speaker, and Prompt Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] bg-[#101116] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={snapshot.isMuted ? "primary" : "secondary"}
            data-testid="conv-mute-btn"
            disabled={!isJoined}
            onClick={() => void onToggleMute()}
          >
            {snapshot.isMuted ? (
              <>
                <MicOff className="h-3.5 w-3.5" />
                Unmute Mic
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5" />
                Mute Mic
              </>
            )}
          </Button>

          {outputSelectionSupported && audioOutputs.length > 0 && (
            <div className="flex items-center gap-1.5">
              <Volume2 className="h-3.5 w-3.5 text-zinc-400" />
              <Select
                value={selectedOutputId}
                onChange={(e) => void onSelectOutputDevice(e.target.value)}
                aria-label="Speaker output device"
                className="!py-1 text-[11px]"
              >
                {audioOutputs.map((d, idx) => (
                  <option key={d.deviceId || idx} value={d.deviceId}>
                    {d.label || `Speaker ${idx + 1}`}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-w-[240px] flex-1 items-center gap-2">
          <input
            type="text"
            data-testid="ai-turn-input"
            value={promptText}
            onChange={(e) => setPromptText(e.target.value)}
            disabled={!activeAgent || activeAgent.status !== "active" || turnBusy}
            placeholder={
              activeAgent?.status === "active"
                ? "Send a direct prompt turn or speak via mic..."
                : "Attach an active AI agent to send a turn"
            }
            className="flex-1 rounded-md border border-white/10 bg-[#0b0c10] px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            data-testid="ai-turn-submit-btn"
            loading={turnBusy}
            disabled={!activeAgent || activeAgent.status !== "active" || !promptText.trim()}
          >
            <Send className="h-3.5 w-3.5" />
            Send Turn
          </Button>
        </form>
      </div>
    </Card>
  );
}
