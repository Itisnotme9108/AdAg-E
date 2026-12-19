import {
  Activity,
  ChevronRight,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  Settings2,
  Sliders,
  Trash2,
  Volume2
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Badge, Button, Card, Select } from "../../components/ui/Primitives";
import type { VoiceEngineSnapshot } from "../../services/mediasoup/voiceEngine";
import type {
  AgentRuntimeStateEvent,
  AgentSession,
  AgentUsageEvent
} from "../../types/api";
import { formatBytes } from "../../utils/format";
import { AudioWaveform } from "./AudioWaveform";

export type InspectorTab = "configuration" | "audio" | "diagnostics" | "events";

export function DeveloperInspector({
  collapsed,
  onToggleCollapse,
  activeAgent,
  liveAiState,
  liveAiUsage,
  snapshot,
  audioLevels,
  clientAudioPlayedMs,
  audioInputs,
  audioOutputs,
  selectedInputId,
  selectedOutputId,
  outputSelectionSupported,
  onSelectInput,
  onSelectOutput,
  onProbeMic,
  onToggleMute,
  onClearEvents,
  onOpenEditConfig
}: {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activeAgent: AgentSession | null;
  liveAiState: AgentRuntimeStateEvent | null;
  liveAiUsage: AgentUsageEvent | null;
  snapshot: VoiceEngineSnapshot;
  audioLevels: Record<string, number>;
  clientAudioPlayedMs: Record<string, number>;
  audioInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
  selectedInputId: string;
  selectedOutputId: string;
  outputSelectionSupported: boolean;
  onSelectInput: (id: string) => Promise<void>;
  onSelectOutput: (id: string) => Promise<void>;
  onProbeMic: () => Promise<boolean>;
  onToggleMute: () => Promise<void>;
  onClearEvents: () => void;
  onOpenEditConfig: () => void;
}) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("configuration");
  const [eventFilter, setEventFilter] = useState<"all" | "ai" | "room" | "errors">("all");

  const diag = snapshot.diagnostics;
  const localLevel = snapshot.isMuted ? 0 : audioLevels.local ?? 0;
  const aiOutputLevel = activeAgent
    ? audioLevels[activeAgent.participant_id] ?? liveAiState?.output_rms ?? 0
    : 0;

  const filteredEvents = useMemo(() => {
    const reversed = [...snapshot.events].reverse();
    if (eventFilter === "all") return reversed;
    if (eventFilter === "ai") return reversed.filter((e) => e.event.startsWith("agent."));
    if (eventFilter === "errors") {
      return reversed.filter((e) => e.severity === "error" || e.severity === "warn");
    }
    return reversed.filter((e) => !e.event.startsWith("agent."));
  }, [snapshot.events, eventFilter]);

  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border border-white/[0.08] bg-[#121318] p-2">
        <button
          type="button"
          data-testid="inspector-expand-btn"
          onClick={onToggleCollapse}
          title="Expand Developer Inspector"
          className="flex h-8 w-8 items-center justify-center rounded-md border border-white/10 bg-[#1a1b23] text-zinc-300 hover:bg-[#22242f] hover:text-white"
        >
          <PanelRightOpen className="h-4 w-4" />
        </button>
        <div
          className="text-[10px] font-medium uppercase tracking-widest text-zinc-500"
          style={{ writingMode: "vertical-rl" }}
        >
          Inspector
        </div>
      </div>
    );
  }

  const tabs: Array<{ id: InspectorTab; label: string; icon: ReactNode }> = [
    { id: "configuration", label: "Config", icon: <Settings2 className="h-3.5 w-3.5" /> },
    { id: "audio", label: "Audio", icon: <Volume2 className="h-3.5 w-3.5" /> },
    { id: "diagnostics", label: "Diagnostics", icon: <Activity className="h-3.5 w-3.5" /> },
    { id: "events", label: "Events", icon: <Sliders className="h-3.5 w-3.5" /> }
  ];

  const cfg = activeAgent?.config;

  return (
    <Card className="flex h-full flex-col overflow-hidden" data-testid="developer-inspector">
      <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
            Developer Inspector
          </h3>
          <p className="text-[11px] text-zinc-500">Live runtime config, media stats & logs</p>
        </div>
        <button
          type="button"
          data-testid="inspector-collapse-btn"
          onClick={onToggleCollapse}
          title="Collapse Inspector"
          className="rounded-md p-1 text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-4 border-b border-white/[0.08] bg-[#0d0e13]">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            data-testid={`inspector-tab-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center justify-center gap-1.5 border-b-2 px-2 py-2.5 text-[11px] font-medium transition-colors ${
              activeTab === tab.id
                ? "border-emerald-400 bg-[#121318] text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-4 text-xs">
        {activeTab === "configuration" && (
          <div className="space-y-3" data-testid="inspector-panel-configuration">
            {!activeAgent ? (
              <div className="rounded-md border border-dashed border-white/10 bg-[#0b0c10] p-4 text-center text-zinc-500">
                No AI participant in the room yet. Click <span className="text-zinc-300">Add AI Participant</span> to configure one.
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <div className="font-medium text-zinc-200">
                    {String(cfg?.display_name ?? "AI Agent")}
                  </div>
                  <Button size="sm" variant="secondary" onClick={onOpenEditConfig}>
                    Edit
                    <ChevronRight className="h-3 w-3" />
                  </Button>
                </div>

                <dl className="divide-y divide-white/[0.06] rounded-md border border-white/[0.08] bg-[#0b0c10]">
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">LLM Provider</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(liveAiState?.llm_provider ?? cfg?.llm_provider ?? "—")}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">Model</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(liveAiState?.model ?? cfg?.model ?? "default")}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">STT Engine</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(liveAiState?.stt_provider ?? cfg?.stt_provider ?? "—")}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">TTS Engine</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(liveAiState?.tts_provider ?? cfg?.tts_provider ?? "—")}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">Voice</dt>
                    <dd className="truncate pl-4 font-mono text-zinc-200">
                      {String(liveAiState?.voice ?? cfg?.voice ?? "default")}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">Language</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(liveAiState?.language ?? cfg?.language ?? "en")}
                      {cfg?.auto_detect_language !== false ? " (auto)" : " (fixed)"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">Barge-In</dt>
                    <dd className="font-mono text-zinc-200">
                      {cfg?.barge_in_enabled !== false ? "Enabled" : "Disabled"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">Context Turns</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(cfg?.context_window_turns ?? 10)}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <dt className="text-zinc-500">VAD Hangover</dt>
                    <dd className="font-mono text-zinc-200">
                      {String(cfg?.vad_silence_ms ?? 450)} ms
                    </dd>
                  </div>
                </dl>

                <div>
                  <div className="mb-1 text-[11px] font-medium text-zinc-400">
                    System Instructions
                  </div>
                  <div className="max-h-36 overflow-y-auto rounded-md border border-white/[0.08] bg-[#0b0c10] p-3 text-[11px] leading-relaxed text-zinc-300">
                    {String(cfg?.system_prompt ?? "—")}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === "audio" && (
          <div className="space-y-4" data-testid="inspector-panel-audio">
            <Select
              label="Microphone Input Device"
              value={selectedInputId}
              onChange={(e) => void onSelectInput(e.target.value)}
            >
              {audioInputs.length === 0 ? (
                <option value="">Default Microphone</option>
              ) : (
                audioInputs.map((d, idx) => (
                  <option key={d.deviceId || idx} value={d.deviceId}>
                    {d.label || `Microphone ${idx + 1}`}
                  </option>
                ))
              )}
            </Select>

            <Select
              label={
                outputSelectionSupported
                  ? "Output Device (Speaker)"
                  : "Output Device (Browser Default)"
              }
              value={selectedOutputId}
              disabled={!outputSelectionSupported}
              onChange={(e) => void onSelectOutput(e.target.value)}
            >
              {!outputSelectionSupported ? (
                <option value="">System Default (setSinkId unavailable)</option>
              ) : audioOutputs.length === 0 ? (
                <option value="">Default Output</option>
              ) : (
                audioOutputs.map((d, idx) => (
                  <option key={d.deviceId || idx} value={d.deviceId}>
                    {d.label || `Speaker ${idx + 1}`}
                  </option>
                ))
              )}
            </Select>

            <div className="space-y-3 rounded-md border border-white/[0.08] bg-[#0b0c10] p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Input Level</span>
                <AudioWaveform level={localLevel} muted={snapshot.isMuted} tone="emerald" />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">AI Output Level</span>
                <AudioWaveform level={aiOutputLevel} tone="cyan" />
              </div>
              <div className="flex items-center justify-between border-t border-white/[0.06] pt-2.5">
                <span className="text-zinc-400">Mute Status</span>
                <Badge tone={snapshot.isMuted ? "warning" : snapshot.micEnabled ? "success" : "neutral"}>
                  {snapshot.isMuted ? "Muted" : snapshot.micEnabled ? "Unmuted (Live)" : "Mic Idle"}
                </Badge>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Mic Permission</span>
                <span className="font-mono text-zinc-200">{diag.micPermission}</span>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => void onProbeMic()}>
                <Mic className="h-3.5 w-3.5" />
                Check Mic Access
              </Button>
              {snapshot.wsState === "connected" && (
                <Button size="sm" variant="secondary" onClick={() => void onToggleMute()}>
                  {snapshot.isMuted ? "Unmute Mic" : "Mute Mic"}
                </Button>
              )}
            </div>
          </div>
        )}

        {activeTab === "diagnostics" && (
          <div className="space-y-3" data-testid="inspector-panel-diagnostics">
            <dl className="divide-y divide-white/[0.06] rounded-md border border-white/[0.08] bg-[#0b0c10]">
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">WebSocket</dt>
                <dd className="font-mono text-zinc-200">{diag.wsState}</dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">Media Phase</dt>
                <dd className="font-mono text-zinc-200">{diag.mediaPhase}</dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">Send / Recv ICE</dt>
                <dd className="font-mono text-zinc-200">
                  {diag.sendIceState} / {diag.recvIceState}
                </dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">RTT Latency</dt>
                <dd className="font-mono text-zinc-200">
                  {diag.rttMs !== null ? `${diag.rttMs} ms` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">Jitter</dt>
                <dd className="font-mono text-zinc-200">
                  {diag.jitterMs !== null ? `${diag.jitterMs} ms` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">Packet Loss</dt>
                <dd className="font-mono text-zinc-200">
                  {diag.packetLossRatio !== null
                    ? `${(diag.packetLossRatio * 100).toFixed(2)}%`
                    : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">TX Audio</dt>
                <dd className="font-mono text-zinc-200">
                  {formatBytes(diag.bytesSent)} ({diag.packetsSent} pkts
                  {diag.bitrateSentKbps !== null ? `, ${diag.bitrateSentKbps} kbps` : ""})
                </dd>
              </div>
              <div className="flex items-center justify-between px-3 py-2">
                <dt className="text-zinc-500">RX Audio</dt>
                <dd className="font-mono text-zinc-200">
                  {formatBytes(diag.bytesReceived)} ({diag.packetsReceived} pkts
                  {diag.bitrateReceivedKbps !== null ? `, ${diag.bitrateReceivedKbps} kbps` : ""})
                </dd>
              </div>
            </dl>

            <div className="rounded-md border border-white/[0.08] bg-[#0b0c10] p-3">
              <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                AI Pipeline & Latency Breakdown
              </div>
              <dl className="space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between">
                  <dt className="text-zinc-500">Total Turns</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.usage.turn_count ??
                      liveAiState?.turn_count ??
                      activeAgent?.turn_count ??
                      0}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">VAD Wait</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms?.vad_wait_ms != null
                      ? `${liveAiUsage.latency_ms.vad_wait_ms} ms`
                      : liveAiState?.last_turn_latency?.vad_wait_ms != null
                        ? `${liveAiState.last_turn_latency.vad_wait_ms} ms`
                        : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">STT Final</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms
                      ? `${liveAiUsage.latency_ms.stt_final_ms} ms`
                      : liveAiState?.last_turn_latency
                        ? `${liveAiState.last_turn_latency.stt_final_ms} ms`
                        : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">First LLM Token</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms
                      ? `${liveAiUsage.latency_ms.llm_first_token_ms} ms`
                      : liveAiState?.last_turn_latency
                        ? `${liveAiState.last_turn_latency.llm_first_token_ms} ms`
                        : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">First TTS Audio</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms
                      ? `${liveAiUsage.latency_ms.tts_first_audio_ms} ms`
                      : liveAiState?.last_turn_latency
                        ? `${liveAiState.last_turn_latency.tts_first_audio_ms} ms`
                        : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">First Opus / Sent</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms?.first_opus_packet_ms != null
                      ? `${liveAiUsage.latency_ms.first_opus_packet_ms} / ${
                          liveAiUsage.latency_ms.first_packet_sent_ms ?? "—"
                        } ms`
                      : liveAiState?.last_turn_latency?.first_opus_packet_ms != null
                        ? `${liveAiState.last_turn_latency.first_opus_packet_ms} / ${
                            liveAiState.last_turn_latency.first_packet_sent_ms ?? "—"
                          } ms`
                        : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">Client Audio Played</dt>
                  <dd className="text-zinc-200" data-testid="diag-client-audio-played">
                    {activeAgent && clientAudioPlayedMs[activeAgent.participant_id] != null
                      ? `${clientAudioPlayedMs[activeAgent.participant_id]} ms`
                      : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-zinc-500">Complete Response</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.latency_ms
                      ? `${liveAiUsage.latency_ms.total_turn_ms} ms`
                      : activeAgent?.avg_turn_latency_ms
                        ? `${activeAgent.avg_turn_latency_ms} ms (avg)`
                        : "—"}
                  </dd>
                </div>
                {(liveAiUsage?.latency_ms?.p50_first_audio_ms != null ||
                  liveAiState?.p50_latency_ms != null) && (
                  <div className="flex justify-between text-[10px] text-emerald-300">
                    <dt>First Audio P50/P95/Max</dt>
                    <dd data-testid="diag-latency-percentiles">
                      {liveAiUsage?.latency_ms?.p50_first_audio_ms ??
                        liveAiState?.p50_latency_ms ??
                        "—"}{" "}
                      /{" "}
                      {liveAiUsage?.latency_ms?.p95_first_audio_ms ??
                        liveAiState?.p95_latency_ms ??
                        "—"}{" "}
                      /{" "}
                      {liveAiUsage?.latency_ms?.max_first_audio_ms ??
                        liveAiState?.max_latency_ms ??
                        "—"}{" "}
                      ms
                    </dd>
                  </div>
                )}
                {liveAiUsage?.usage.model_used && (
                  <div className="flex justify-between text-[10px] text-zinc-400">
                    <dt>Active Model Used</dt>
                    <dd>{liveAiUsage.usage.model_used}</dd>
                  </div>
                )}
                <div className="flex justify-between">
                  <dt className="text-zinc-500">LLM Tokens (In/Out)</dt>
                  <dd className="text-zinc-200">
                    {liveAiUsage?.usage.llm_prompt_tokens ?? activeAgent?.llm_prompt_tokens ?? 0} /{" "}
                    {liveAiUsage?.usage.llm_completion_tokens ??
                      activeAgent?.llm_completion_tokens ??
                      0}
                  </dd>
                </div>
                {liveAiState && (
                  <div className="flex justify-between">
                    <dt className="text-zinc-500">AI RTP Bridge (RX/TX)</dt>
                    <dd className="text-zinc-200">
                      {liveAiState.received_rtp_packets ?? 0} / {liveAiState.sent_rtp_packets ?? 0}
                    </dd>
                  </div>
                )}
              </dl>
            </div>
          </div>
        )}

        {activeTab === "events" && (
          <div className="space-y-3" data-testid="inspector-panel-events">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(["all", "ai", "room", "errors"] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setEventFilter(kind)}
                    className={`rounded px-2 py-1 text-[11px] font-medium capitalize ${
                      eventFilter === kind
                        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                        : "text-zinc-400 hover:bg-white/[0.04]"
                    }`}
                  >
                    {kind}
                  </button>
                ))}
              </div>
              <Button size="sm" variant="ghost" onClick={onClearEvents}>
                <Trash2 className="h-3 w-3" />
                Clear
              </Button>
            </div>

            {filteredEvents.length === 0 ? (
              <div className="rounded-md border border-dashed border-white/10 bg-[#0b0c10] p-4 text-center text-zinc-500">
                No signaling or AI runtime events recorded yet.
              </div>
            ) : (
              <div className="space-y-1.5 font-mono text-[11px]">
                {filteredEvents.slice(0, 60).map((ev) => (
                  <div
                    key={ev.id}
                    className="rounded border border-white/[0.06] bg-[#0b0c10] px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={
                          ev.severity === "error"
                            ? "text-red-400"
                            : ev.severity === "warn"
                              ? "text-amber-400"
                              : ev.severity === "success"
                                ? "text-emerald-400"
                                : "text-zinc-300"
                        }
                      >
                        {ev.event}
                      </span>
                      <span className="text-[10px] text-zinc-600">
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="mt-0.5 break-words text-[10px] text-zinc-400">
                      {ev.message}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
