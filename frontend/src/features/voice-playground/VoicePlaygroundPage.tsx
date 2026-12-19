import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Hand,
  Mic,
  MicOff,
  PhoneOff,
  Plus,
  Radio,
  Settings2,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  Volume2,
  VolumeX
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { useAuth } from "../../app/AuthContext";
import { useMediaSession } from "../../app/MediaSessionContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Input,
  PageHeader,
  Select,
  StatusDot,
  type BadgeTone
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { agentsApi, projectsApi, roomsApi } from "../../services/api/endpoints";
import type { AgentConfig, AgentSession } from "../../types/api";
import {
  encodeInviteCode,
  formatBytes,
  generateParticipantId,
  getTokenIdentity,
  parseJwtClaims
} from "../../utils/format";
import { AIConfigDrawer } from "./AIConfigDrawer";
import { AIConversationPanel, type ConversationMessage } from "./AIConversationPanel";
import { AudioWaveform } from "./AudioWaveform";
import { DeveloperInspector } from "./DeveloperInspector";

interface VoicePlaygroundNavState {
  roomId?: string;
  token?: string;
  providerUrl?: string;
  provider?: string;
  simulated?: boolean;
}

const AGENT_STATUS_TONES: Record<
  string,
  { tone: BadgeTone; dot: "neutral" | "success" | "warning" | "danger" | "accent"; label: string }
> = {
  connecting: { tone: "warning", dot: "warning", label: "Connecting" },
  connected: { tone: "info", dot: "success", label: "Connected" },
  listening: { tone: "success", dot: "success", label: "Listening" },
  thinking: { tone: "warning", dot: "warning", label: "Thinking" },
  speaking: { tone: "accent", dot: "accent", label: "Speaking" },
  interrupted: { tone: "warning", dot: "warning", label: "Interrupted" },
  disconnected: { tone: "neutral", dot: "neutral", label: "Disconnected" },
  failed: { tone: "danger", dot: "danger", label: "Failed" }
};

export function VoicePlaygroundPage() {
  const { token: authToken, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const navState = (location.state as VoicePlaygroundNavState | null) ?? null;

  const {
    snapshot,
    audioLevels,
    clientAudioPlayedMs,
    audioInputs,
    audioOutputs,
    selectedInputId,
    selectedOutputId,
    outputSelectionSupported,
    autoplayBlocked,
    probeMicrophone,
    connectToRoom,
    leaveRoom,
    enableMic,
    disableMic,
    toggleMute,
    toggleCamera,
    toggleScreenShare,
    selectInputDevice,
    selectOutputDevice,
    unlockAudioPlayback,
    clearEvents
  } = useMediaSession();

  const [projectId, setProjectId] = useState(selectedProjectId);
  const [roomIdInput, setRoomIdInput] = useState(
    () => navState?.roomId ?? searchParams.get("roomId") ?? ""
  );
  const [roomTokenInput, setRoomTokenInput] = useState(
    () => navState?.token ?? searchParams.get("token") ?? ""
  );
  const [providerUrlInput, setProviderUrlInput] = useState(
    () => navState?.providerUrl ?? searchParams.get("url") ?? ""
  );

  const [participantName, setParticipantName] = useState("Developer Host");
  const [peerBName, setPeerBName] = useState("Participant B");
  const [peerBUrl, setPeerBUrl] = useState("");
  const [peerBDemoUrl, setPeerBDemoUrl] = useState("");
  const [peerBInviteCode, setPeerBInviteCode] = useState("");
  const [peerBToken, setPeerBToken] = useState("");
  const [peerBCounter, setPeerBCounter] = useState(2);
  const [provisionBusy, setProvisionBusy] = useState(false);
  const [callBusy, setCallBusy] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const localScreenRef = useRef<HTMLVideoElement | null>(null);

  // Two-user helper & inspector panel state
  const [showPeerLab, setShowPeerLab] = useState(true);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);

  // AI participant drawer & actions
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentSession | null>(null);
  const [agentSubmitting, setAgentSubmitting] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [turnBusy, setTurnBusy] = useState(false);

  const roomsQuery = useQuery({
    queryKey: ["project-rooms", projectId],
    queryFn: () => projectsApi.listRooms(authToken!, projectId),
    enabled: Boolean(authToken && projectId)
  });

  const activeRooms = (roomsQuery.data ?? []).filter((r) => r.status === "active");
  const effectiveRoomId = (snapshot.roomId ?? roomIdInput).trim();
  const selectedRoomObj = activeRooms.find((r) => r.id === effectiveRoomId);

  useEffect(() => {
    if (!roomIdInput && activeRooms.length > 0) {
      setRoomIdInput(activeRooms[0].id);
    }
  }, [roomIdInput, activeRooms]);

  const providersQuery = useQuery({
    queryKey: ["agent-providers"],
    queryFn: () => agentsApi.listProviders(authToken!),
    enabled: Boolean(authToken),
    refetchInterval: 30_000,
    retry: false
  });

  const agentsQuery = useQuery({
    queryKey: ["room-agents", projectId, effectiveRoomId],
    queryFn: () =>
      agentsApi.list(authToken!, {
        ...(projectId ? { project_id: projectId } : {}),
        ...(effectiveRoomId ? { room_id: effectiveRoomId } : {})
      }),
    enabled: Boolean(authToken && effectiveRoomId),
    refetchInterval: 4000
  });

  const roomAgents = agentsQuery.data ?? [];
  const activeAgent = useMemo(() => {
    const running = roomAgents.find((a) => a.status === "active" || a.status === "starting");
    return running ?? roomAgents[0] ?? null;
  }, [roomAgents]);

  const transcriptsQuery = useQuery({
    queryKey: ["agent-transcripts", activeAgent?.id],
    queryFn: () => agentsApi.getTranscripts(authToken!, activeAgent!.id),
    enabled: Boolean(authToken && activeAgent?.id),
    refetchInterval: activeAgent?.status === "active" ? 5000 : false
  });

  const liveAiState = activeAgent ? snapshot.aiStates[activeAgent.id] ?? null : null;
  const liveAiUsage = activeAgent ? snapshot.aiUsage[activeAgent.id] ?? null : null;

  // Merge DB-persisted transcripts with instant WebSocket transcripts cleanly without duplicates
  const conversationMessages = useMemo<ConversationMessage[]>(() => {
    if (!activeAgent) return [];
    const merged: ConversationMessage[] = [];
    const seenKeys = new Set<string>();

    const dbRows = transcriptsQuery.data ?? [];
    for (const row of dbRows) {
      const normKey = `${row.speaker_type}:${row.text.trim()}`;
      seenKeys.add(normKey);
      merged.push({
        id: row.id,
        speakerType: row.speaker_type,
        speakerLabel:
          row.speaker_type === "agent"
            ? String(activeAgent.config.display_name ?? "AI Agent")
            : participantName || row.speaker_id,
        language: row.language,
        text: row.text,
        latencyMs: row.latency_ms,
        timestamp: row.created_at
      });
    }

    const wsRows = snapshot.aiTranscripts.filter((t) => t.agent_id === activeAgent.id);
    wsRows.forEach((evt, idx) => {
      const normKey = `${evt.speaker_type}:${evt.text.trim()}`;
      if (seenKeys.has(normKey)) {
        // Keep DB version if already committed, unless there are duplicate turns intentionally
        const existingCount = merged.filter((m) => `${m.speakerType}:${m.text.trim()}` === normKey).length;
        const wsCount = wsRows
          .slice(0, idx + 1)
          .filter((w) => `${w.speaker_type}:${w.text.trim()}` === normKey).length;
        if (wsCount <= existingCount) {
          return;
        }
      }
      merged.push({
        id: `ws-${evt.timestamp}-${idx}`,
        speakerType: evt.speaker_type,
        speakerLabel:
          evt.speaker_type === "agent"
            ? evt.display_name || String(activeAgent.config.display_name ?? "AI Agent")
            : participantName || evt.speaker_id,
        language: evt.language,
        text: evt.text,
        latencyMs: evt.latency_ms,
        timestamp: evt.timestamp
      });
    });

    merged.sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );
    return merged;
  }, [activeAgent, transcriptsQuery.data, snapshot.aiTranscripts, participantName]);

  const isJoined = snapshot.wsState === "connected" || snapshot.wsState === "reconnecting";
  const tokenClaims = roomTokenInput ? parseJwtClaims(roomTokenInput) : null;
  const tokenIdentity = getTokenIdentity(tokenClaims);

  useEffect(() => {
    const el = localVideoRef.current;
    if (!el) return;
    if (snapshot.localVideoTrack) {
      el.srcObject = new MediaStream([snapshot.localVideoTrack]);
      void el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
  }, [snapshot.localVideoTrack]);

  useEffect(() => {
    const el = localScreenRef.current;
    if (!el) return;
    if (snapshot.localScreenTrack) {
      el.srcObject = new MediaStream([snapshot.localScreenTrack]);
      void el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
  }, [snapshot.localScreenTrack]);

  const handleCreateAndMintA = async () => {
    if (!authToken || !projectId) {
      setUiError("Select a project before provisioning a room.");
      return;
    }
    setProvisionBusy(true);
    setUiError(null);
    try {
      const room = await roomsApi.create(authToken, {
        project_id: projectId,
        external_name: `media-lab-${Date.now().toString().slice(-5)}`,
        max_participants: 16,
        media_config: { audio: true, video: true, screen_share: true },
        ttl_seconds: 7200,
        default_permissions: {
          can_join: true,
          can_publish: true,
          can_publish_audio: true,
          can_publish_video: true,
          can_share_screen: true,
          can_subscribe: true,
          can_mute_self: true,
          can_disconnect_participants: true,
          can_manage_room: false
        }
      });
      setRoomIdInput(room.id);
      const join = await roomsApi.join(authToken, room.id, {
        participant_id: generateParticipantId("peer_a"),
        display_name: participantName.trim() || "Developer Host",
        participant_type: "human"
      });
      setRoomTokenInput(join.token);
      setProviderUrlInput(join.provider_url);
      void roomsQuery.refetch();
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to create room and token");
    } finally {
      setProvisionBusy(false);
    }
  };

  const handleMintForSelected = async (isPeerB = false) => {
    if (!authToken || !roomIdInput.trim()) {
      setUiError("Enter or select an active Room ID first.");
      return;
    }
    setProvisionBusy(true);
    setUiError(null);
    try {
      const displayName = isPeerB
        ? peerBName.trim() || `Participant ${peerBCounter}`
        : participantName.trim() || "Developer Host";
      const join = await roomsApi.join(authToken, roomIdInput.trim(), {
        participant_id: generateParticipantId(isPeerB ? "peer_extra" : "peer_host"),
        display_name: displayName,
        participant_type: "human"
      });

      if (isPeerB) {
        setPeerBToken(join.token);
        const query = `roomId=${encodeURIComponent(join.room_id)}&url=${encodeURIComponent(
          join.provider_url
        )}&token=${encodeURIComponent(join.token)}`;
        setPeerBUrl(`${window.location.origin}/tools/voice-playground?${query}`);
        setPeerBDemoUrl(`${window.location.origin}/demo?${query}`);
        setPeerBInviteCode(encodeInviteCode(join.room_id, join.token, join.provider_url));
        const nextCount = peerBCounter + 1;
        setPeerBCounter(nextCount);
        setPeerBName(
          nextCount <= 26 ? `Participant ${String.fromCharCode(64 + nextCount)}` : `Participant ${nextCount}`
        );
      } else {
        setRoomTokenInput(join.token);
        setProviderUrlInput(join.provider_url);
      }
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to mint room access token");
    } finally {
      setProvisionBusy(false);
    }
  };

  const handleKickHuman = async (providerIdentity: string) => {
    if (!authToken || !effectiveRoomId) return;
    setUiError(null);
    try {
      await roomsApi.kickParticipant(
        authToken,
        effectiveRoomId,
        providerIdentity,
        "kicked_from_playground"
      );
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to remove participant");
    }
  };

  const handleJoinCall = async () => {
    if (!roomIdInput.trim() || !roomTokenInput.trim()) {
      setUiError("Both Room ID and signed Room Access Token are required.");
      return;
    }
    setCallBusy(true);
    setUiError(null);
    try {
      await connectToRoom({
        providerUrl: providerUrlInput.trim(),
        roomId: roomIdInput.trim(),
        token: roomTokenInput.trim(),
        autoEnableMic: true,
        autoEnableCamera: false
      });
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Failed to join voice room");
    } finally {
      setCallBusy(false);
    }
  };

  const handleOpenAddAgent = () => {
    setEditingAgent(null);
    setAgentError(null);
    void providersQuery.refetch();
    setDrawerOpen(true);
  };

  const handleOpenEditAgent = (agent: AgentSession) => {
    setEditingAgent(agent);
    setAgentError(null);
    void providersQuery.refetch();
    setDrawerOpen(true);
  };

  const handleSubmitAgentConfig = async (
    values: Partial<AgentConfig>,
    mode: "create" | "update"
  ) => {
    if (!authToken || !effectiveRoomId) {
      setAgentError("Select or join an active room first.");
      return;
    }
    setAgentSubmitting(true);
    setAgentError(null);
    try {
      if (mode === "create") {
        await agentsApi.start(authToken, {
          room_id: effectiveRoomId,
          config: values
        });
      } else if (editingAgent) {
        await agentsApi.updateConfig(authToken, editingAgent.id, values);
      }
      await queryClient.invalidateQueries({ queryKey: ["room-agents"] });
      await agentsQuery.refetch();
      setDrawerOpen(false);
    } catch (err) {
      setAgentError(err instanceof ApiError ? err.message : "Failed to configure AI participant");
    } finally {
      setAgentSubmitting(false);
    }
  };

  const handleRemoveAgent = async (agent: AgentSession) => {
    if (!authToken) return;
    setUiError(null);
    try {
      await agentsApi.stop(authToken, {
        agent_id: agent.id,
        reason: "removed_by_developer"
      });
      await agentsQuery.refetch();
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to remove AI participant");
    }
  };

  const handleInterruptAgent = async (agent: AgentSession) => {
    if (!authToken) return;
    try {
      await agentsApi.interrupt(authToken, agent.id);
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to interrupt AI agent");
    }
  };

  const handleSendTurn = async (text: string) => {
    if (!authToken || !activeAgent) return;
    setTurnBusy(true);
    setUiError(null);
    try {
      await agentsApi.sendTurn(authToken, activeAgent.id, {
        text,
        speaker_id: snapshot.localParticipantId ?? (participantName || "developer"),
        language: String(activeAgent.config.language ?? "en")
      });
      await Promise.all([agentsQuery.refetch(), transcriptsQuery.refetch()]);
    } catch (err) {
      setUiError(err instanceof ApiError ? err.message : "Failed to process AI conversation turn");
    } finally {
      setTurnBusy(false);
    }
  };

  const handleEndSession = async () => {
    if (authToken && activeAgent && activeAgent.status === "active") {
      try {
        await agentsApi.stop(authToken, {
          agent_id: activeAgent.id,
          reason: "session_ended"
        });
      } catch {
        // Proceed with leaving media room
      }
    }
    await leaveRoom();
    void agentsQuery.refetch();
  };

  const aiParticipantIds = new Set(roomAgents.map((a) => a.participant_id));
  const humanParticipants = snapshot.participants.filter(
    (p) => !aiParticipantIds.has(p.participantId) && !p.externalUserId.startsWith("ai_agent_")
  );

  const mediaPhaseTone =
    snapshot.mediaPhase === "audio_flowing" || snapshot.mediaPhase === "connected_media_ready"
      ? "success"
      : snapshot.mediaPhase === "error"
        ? "danger"
        : snapshot.mediaPhase === "idle" || snapshot.mediaPhase === "disconnected"
          ? "neutral"
          : "warning";

  const mediaPhaseLabel =
    snapshot.mediaPhase === "audio_flowing"
      ? "Media Flowing (RTP Active)"
      : snapshot.mediaPhase === "connected_media_ready"
        ? "Transports Connected (Ready)"
        : snapshot.mediaPhase === "negotiating_transports"
          ? "Negotiating WebRTC"
          : snapshot.mediaPhase === "joining_room"
            ? "Joining Room"
            : snapshot.mediaPhase === "connecting_ws"
              ? "Connecting WS"
              : snapshot.mediaPhase === "error"
                ? "Error"
                : "Disconnected";

  const effectiveError = uiError ?? snapshot.errorMessage;
  const diag = snapshot.diagnostics;

  return (
    <div>
      <PageHeader
        title="Live Media & AI Playground"
        description="Real-time LiveKit Cloud audio, video, and screen-sharing rooms with configurable AI participants, live transcripts, and transport diagnostics."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={snapshot.wsState === "connected" ? "success" : "neutral"}>
              <StatusDot tone={snapshot.wsState === "connected" ? "success" : "neutral"} />
              WS: {snapshot.wsState}
            </Badge>
            <Badge tone={mediaPhaseTone}>
              <StatusDot tone={mediaPhaseTone === "neutral" ? "neutral" : mediaPhaseTone} />
              {mediaPhaseLabel}
            </Badge>
            {effectiveRoomId && (
              <Button
                size="sm"
                variant="primary"
                data-testid="header-add-ai-btn"
                disabled={activeAgent?.status === "active"}
                onClick={handleOpenAddAgent}
              >
                <Plus className="h-3.5 w-3.5" />
                Add AI Participant
              </Button>
            )}
          </div>
        }
      />

      {effectiveError && (
        <div className="mb-4" data-testid="voice-error-banner">
          <ErrorBanner message={effectiveError} onDismiss={() => setUiError(null)} />
        </div>
      )}

      {snapshot.wsState === "reconnecting" && (
        <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
          Connection interrupted — reconnecting to LiveKit Cloud automatically...
        </div>
      )}

      {autoplayBlocked && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          <span>
            Browser autoplay blocked remote audio playback. Click Enable Audio Playback to hear
            remote participants and AI responses.
          </span>
          <Button size="sm" variant="primary" onClick={() => void unlockAudioPlayback()}>
            <Volume2 className="h-3.5 w-3.5" />
            Enable Audio Playback
          </Button>
        </div>
      )}

      {/* Three-Column Responsive Desktop Layout (Sidebar in ConsoleLayout + Center Workspace + Collapsible Right Inspector) */}
      <div className="flex flex-col items-start gap-5 lg:flex-row">
        {/* Center Workspace */}
        <div className="min-w-0 flex-1 space-y-5 w-full">
          {/* Room Selector, Status & Join Strip */}
          <Card>
            <CardHeader
              title="Room Connection & Token Provisioning"
              description={
                snapshot.roomId
                  ? `Connected to ${selectedRoomObj?.external_name ?? snapshot.roomId} · Local Peer: ${
                      snapshot.localParticipantId ?? "—"
                    }`
                  : "Select or create a room, mint a participant JWT, and connect to start."
              }
              action={
                isJoined ? (
                  <div
                    data-testid="vp-rtp-counters"
                    className="flex items-center gap-2 font-mono text-[11px] text-zinc-400"
                  >
                    <span>TX {formatBytes(diag.bytesSent)}</span>
                    <span>·</span>
                    <span>RX {formatBytes(diag.bytesReceived)}</span>
                  </div>
                ) : null
              }
            />
            <div className="space-y-3.5 p-5">
              <div className="grid gap-3 md:grid-cols-3">
                <ProjectSelector value={projectId} onChange={setProjectId} />
                <Select
                  label="Room Selector"
                  data-testid="vp-room-selector"
                  value={selectedRoomObj ? selectedRoomObj.id : ""}
                  onChange={(e) => setRoomIdInput(e.target.value)}
                  disabled={isJoined}
                >
                  <option value="">Custom / Manual UUID</option>
                  {activeRooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.external_name || r.id.slice(0, 8)} ({r.active_participants}/{r.max_participants})
                    </option>
                  ))}
                </Select>
                <Input
                  label="Participant Name (Local)"
                  data-testid="vp-participant-name"
                  value={participantName}
                  onChange={(e) => setParticipantName(e.target.value)}
                  disabled={isJoined}
                />
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <Input
                  label="Room ID"
                  data-testid="vp-room-id"
                  placeholder="Room UUID"
                  value={roomIdInput}
                  onChange={(e) => setRoomIdInput(e.target.value)}
                  disabled={isJoined}
                  className="font-mono"
                />
                <Input
                  label="LiveKit Server URL (wss://...)"
                  value={providerUrlInput}
                  onChange={(e) => setProviderUrlInput(e.target.value)}
                  disabled={isJoined}
                  placeholder="wss://your-project.livekit.cloud"
                  className="font-mono"
                />
              </div>

              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-zinc-300">
                  Signed Room Access Token
                </span>
                <textarea
                  rows={2}
                  data-testid="vp-room-token"
                  value={roomTokenInput}
                  onChange={(e) => setRoomTokenInput(e.target.value)}
                  placeholder="Paste room access JWT or click Create Room & Mint Token"
                  disabled={isJoined}
                  className="w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 font-mono text-[11px] text-zinc-100 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
                />
              </label>

              {tokenIdentity.displayName && (
                <div className="text-[11px] text-zinc-400">
                  Token identity:{" "}
                  <span className="font-medium text-zinc-200">{tokenIdentity.displayName}</span> (
                  <span className="font-mono">{tokenIdentity.externalUserId}</span>)
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isJoined || !projectId}
                    loading={provisionBusy}
                    onClick={() => void handleCreateAndMintA()}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Create Room & Mint Token
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isJoined || !roomIdInput.trim()}
                    loading={provisionBusy}
                    onClick={() => void handleMintForSelected(false)}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    Mint Token for Room
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!isJoined ? (
                    <Button
                      variant="primary"
                      data-testid="vp-join-btn"
                      loading={callBusy}
                      disabled={!roomIdInput.trim() || !roomTokenInput.trim()}
                      onClick={() => void handleJoinCall()}
                    >
                      <Radio className="h-3.5 w-3.5" />
                      Join Media Room
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant={snapshot.isMuted ? "primary" : "secondary"}
                        data-testid="vp-mute-btn"
                        onClick={() => void toggleMute()}
                      >
                        {snapshot.isMuted ? (
                          <>
                            <MicOff className="h-3.5 w-3.5" />
                            Unmute
                          </>
                        ) : (
                          <>
                            <Mic className="h-3.5 w-3.5" />
                            Mute
                          </>
                        )}
                      </Button>

                      {snapshot.micEnabled ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void disableMic()}
                        >
                          Disable Mic
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void enableMic()}
                        >
                          Enable Mic
                        </Button>
                      )}

                      <Button
                        size="sm"
                        variant={snapshot.cameraEnabled ? "primary" : "secondary"}
                        onClick={() => void toggleCamera()}
                      >
                        {snapshot.cameraEnabled ? "Stop Camera" : "Start Camera"}
                      </Button>

                      <Button
                        size="sm"
                        variant={snapshot.screenShareEnabled ? "primary" : "secondary"}
                        onClick={() => void toggleScreenShare()}
                      >
                        {snapshot.screenShareEnabled ? "Stop Share" : "Share Screen"}
                      </Button>

                      <Button
                        size="sm"
                        variant="danger"
                        data-testid="vp-leave-btn"
                        onClick={() => void leaveRoom()}
                      >
                        <PhoneOff className="h-3.5 w-3.5" />
                        Leave
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </Card>

          {/* Live Video & Screen-Share Stage */}
          {isJoined && (
            <Card>
              <CardHeader
                title="Live Video & Screen Share Stage"
                description="Local camera/screen preview and subscribed remote video tracks."
              />
              <div className="grid gap-3 p-5 sm:grid-cols-2">
                <div className="relative aspect-video overflow-hidden rounded-lg border border-white/10 bg-zinc-950">
                  <video
                    ref={localVideoRef}
                    data-testid="vp-local-video"
                    autoPlay
                    muted
                    playsInline
                    className="h-full w-full object-cover"
                  />
                  {!snapshot.cameraEnabled && (
                    <div className="absolute inset-0 flex items-center justify-center text-xs text-zinc-500">
                      Local camera off
                    </div>
                  )}
                  <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
                    {snapshot.localDisplayName ?? (participantName || "You")} (local camera)
                  </span>
                </div>
                {snapshot.localScreenTrack && (
                  <div className="relative aspect-video overflow-hidden rounded-lg border border-violet-500/40 bg-zinc-950">
                    <video
                      ref={localScreenRef}
                      data-testid="vp-local-screen"
                      autoPlay
                      muted
                      playsInline
                      className="h-full w-full object-contain"
                    />
                    <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-violet-200">
                      Your screen share
                    </span>
                  </div>
                )}
                {snapshot.remoteVideoStreams.map((v) => (
                  <div
                    key={`${v.participantId}-${v.source}`}
                    data-testid={`vp-remote-video-${v.source}`}
                    className="relative aspect-video overflow-hidden rounded-lg border border-white/10 bg-zinc-950"
                  >
                    <video
                      autoPlay
                      playsInline
                      className={`h-full w-full ${
                        v.source === "screen_share" ? "object-contain" : "object-cover"
                      }`}
                      ref={(el) => {
                        if (el && el.srcObject !== v.stream) el.srcObject = v.stream;
                      }}
                    />
                    <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
                      {v.displayName} ({v.source})
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Human & AI Participants Grid */}
          <Card>
            <CardHeader
              title={`Room Participants (${snapshot.participants.length} Connected)`}
              description="Human WebRTC participants and server-side AI voice participants in this room."
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="vp-add-ai-btn"
                  disabled={!effectiveRoomId || activeAgent?.status === "active"}
                  onClick={handleOpenAddAgent}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add AI Participant
                </Button>
              }
            />
            <div className="space-y-4 p-5">
              {/* Human Participant Cards */}
              <div>
                <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Human Participants ({humanParticipants.length})
                </div>
                {humanParticipants.length === 0 ? (
                  <EmptyState
                    icon={<Users className="h-5 w-5" />}
                    title="No human participants connected"
                    description="Mint a token and click Join Voice Room to negotiate WebRTC transports."
                  />
                ) : (
                  <div className="space-y-2" data-testid="vp-participant-list">
                    {humanParticipants.map((p) => {
                      const level = p.isLocal
                        ? audioLevels.local ?? 0
                        : audioLevels[p.participantId] ?? 0;
                      const speaking =
                        !p.muted &&
                        (level > 0.05 ||
                          (p.speakingVolume !== undefined && p.speakingVolume > -55));
                      const hasRemoteAudio = snapshot.remoteStreams.some(
                        (r) => r.participantId === p.participantId
                      );

                      return (
                        <div
                          key={p.participantId}
                          data-testid={`vp-participant-${p.externalUserId}`}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/[0.08] bg-[#0d0e13] px-4 py-3"
                        >
                          <div className="flex items-center gap-3">
                            <div
                              className={`flex h-8 w-8 items-center justify-center rounded-full border ${
                                speaking
                                  ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                                  : "border-white/10 bg-zinc-900 text-zinc-400"
                              }`}
                            >
                              {p.muted ? (
                                <VolumeX className="h-4 w-4" />
                              ) : (
                                <Volume2 className="h-4 w-4" />
                              )}
                            </div>
                            <div>
                              <div className="flex items-center gap-2 text-xs font-medium text-white">
                                <span>{p.displayName}</span>
                                {p.isLocal && <Badge tone="accent">You</Badge>}
                                {!p.isLocal && hasRemoteAudio && (
                                  <Badge tone="info">Audio Subscribed</Badge>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-zinc-500">
                                {p.externalUserId} · {p.participantId.slice(0, 8)}…
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-3">
                            <AudioWaveform level={level} muted={p.muted} tone="emerald" />
                            <Badge tone={p.muted ? "warning" : "success"}>
                              {p.muted ? "Muted" : "Live"}
                            </Badge>
                            {!p.isLocal && authToken && (
                              <Button
                                size="sm"
                                variant="danger"
                                data-testid={`vp-kick-${p.externalUserId}`}
                                onClick={() => void handleKickHuman(p.externalUserId)}
                              >
                                <UserMinus className="h-3.5 w-3.5" />
                                Kick
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* AI Participant Cards */}
              <div>
                <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  AI Participants ({roomAgents.length})
                </div>
                {roomAgents.length === 0 ? (
                  <div className="rounded-md border border-dashed border-white/10 bg-[#0b0c10] px-4 py-3 text-xs text-zinc-500">
                    No AI participants in this room yet. Click{" "}
                    <span className="text-zinc-300">Add AI Participant</span> to attach Gemini
                    through the YourVideo AI runtime adapter.
                  </div>
                ) : (
                  <div className="space-y-2" data-testid="ai-participant-list">
                    {roomAgents.map((agent) => {
                      const rt = snapshot.aiStates[agent.id];
                      const stateKey =
                        rt?.state ??
                        agent.runtime_state ??
                        (agent.status === "stopped"
                          ? "disconnected"
                          : agent.status === "failed"
                            ? "failed"
                            : "connected");
                      const statusMeta =
                        AGENT_STATUS_TONES[stateKey] ?? AGENT_STATUS_TONES.disconnected;
                      const outputLevel =
                        audioLevels[agent.participant_id] ?? rt?.output_rms ?? 0;
                      const isSubscribed = snapshot.remoteStreams.some(
                        (r) => r.participantId === agent.participant_id
                      );

                      return (
                        <div
                          key={agent.id}
                          data-testid={`ai-participant-card-${agent.id}`}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/20 bg-[#0d1113] px-4 py-3"
                        >
                          <div className="flex items-center gap-3">
                            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/35 bg-emerald-500/10 text-emerald-400">
                              <Bot className="h-4 w-4" />
                            </div>
                            <div>
                              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-white">
                                <span>{String(agent.config.display_name ?? "AI Agent")}</span>
                                <Badge tone={statusMeta.tone} data-testid={`ai-card-state-${agent.id}`}>
                                  <StatusDot tone={statusMeta.dot} />
                                  {statusMeta.label}
                                </Badge>
                                {isSubscribed && <Badge tone="info">RTP Subscribed</Badge>}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] text-zinc-400">
                                {String(agent.config.llm_provider ?? "mock")} ·{" "}
                                {String(agent.config.model ?? "default")} · Voice:{" "}
                                {String(rt?.voice ?? agent.config.voice ?? "default")} (
                                {String(rt?.language ?? agent.config.language ?? "en")})
                              </div>
                              {agent.error_message && agent.status === "failed" && (
                                <div className="mt-1 text-[11px] text-red-400">
                                  {agent.error_message}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {agent.status === "active" && (
                              <AudioWaveform level={outputLevel} tone="cyan" />
                            )}
                            {agent.status === "active" && (
                              <>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => handleOpenEditAgent(agent)}
                                >
                                  <Settings2 className="h-3.5 w-3.5" />
                                  Configure
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={stateKey !== "speaking" && stateKey !== "thinking"}
                                  onClick={() => void handleInterruptAgent(agent)}
                                >
                                  <Hand className="h-3.5 w-3.5" />
                                  Interrupt
                                </Button>
                                <Button
                                  size="sm"
                                  variant="danger"
                                  data-testid={`remove-ai-btn-${agent.id}`}
                                  onClick={() => void handleRemoveAgent(agent)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Remove
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </Card>

          {/* Central Live Conversation Area */}
          <AIConversationPanel
            activeAgent={activeAgent}
            liveAiState={liveAiState}
            messages={conversationMessages}
            snapshot={snapshot}
            audioLevels={audioLevels}
            audioOutputs={audioOutputs}
            selectedOutputId={selectedOutputId}
            outputSelectionSupported={outputSelectionSupported}
            isJoined={isJoined}
            hasJoinedRoom={Boolean(effectiveRoomId)}
            turnBusy={turnBusy}
            onSelectOutputDevice={selectOutputDevice}
            onToggleMute={toggleMute}
            onSendTurn={handleSendTurn}
            onInterrupt={async () => {
              if (activeAgent) await handleInterruptAgent(activeAgent);
            }}
            onEndSession={handleEndSession}
            onOpenAddAgent={handleOpenAddAgent}
            languages={
              providersQuery.data?.languages ?? [
                { code: "en", bcp47: "en-US", label: "English (en-US)" },
                { code: "te", bcp47: "te-IN", label: "Telugu — తెలుగు (te-IN)" },
                { code: "hi", bcp47: "hi-IN", label: "Hindi — हिन्दी (hi-IN)" },
                { code: "es", bcp47: "es-ES", label: "Spanish (es-ES)" },
                { code: "fr", bcp47: "fr-FR", label: "French (fr-FR)" }
              ]
            }
            onChangeLanguage={async (langCode) => {
              if (!authToken || !activeAgent) return;
              try {
                await agentsApi.updateConfig(authToken, activeAgent.id, {
                  language: langCode
                });
                await agentsQuery.refetch();
              } catch (err) {
                setUiError(
                  err instanceof ApiError ? err.message : "Failed to switch AI language"
                );
              }
            }}
          />

          {/* Compact Collapsible Multi-User Lab (Preserves Two-Participant Bidirectional Audio Verification) */}
          <Card>
            <button
              type="button"
              onClick={() => setShowPeerLab((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left"
            >
              <div>
                <div className="text-xs font-semibold text-zinc-200">
                  Multi-User Bidirectional WebRTC Lab
                </div>
                <div className="text-[11px] text-zinc-500">
                  Mint an independent second browser participant token for 2-way human audio tests
                </div>
              </div>
              {showPeerLab ? (
                <ChevronUp className="h-4 w-4 text-zinc-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-zinc-400" />
              )}
            </button>

            {showPeerLab && (
              <div className="space-y-3 border-t border-white/[0.07] p-5 text-xs">
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <Input
                      label="Participant B Display Name"
                      value={peerBName}
                      onChange={(e) => setPeerBName(e.target.value)}
                    />
                  </div>
                  <Button
                    size="md"
                    variant="secondary"
                    disabled={!roomIdInput.trim() || !authToken}
                    loading={provisionBusy}
                    onClick={() => void handleMintForSelected(true)}
                  >
                    Mint Participant B
                  </Button>
                </div>

                {peerBUrl && (
                  <div className="space-y-2 rounded-md border border-white/10 bg-[#0b0c10] p-3">
                    <div className="font-medium text-emerald-400">
                      Extra Participant Ready (Unique Identity Issued)
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => window.open(peerBDemoUrl, "_blank", "noopener,noreferrer")}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        Open Client Demo (No Login)
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => window.open(peerBUrl, "_blank", "noopener,noreferrer")}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        Open Tab (Playground)
                      </Button>
                      <CopyButton value={peerBInviteCode} label="Copy Invite Code" />
                      <CopyButton value={peerBDemoUrl} label="Copy Demo Link" />
                      <CopyButton value={peerBToken} label="Copy Token" />
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>

        {/* Right Column: Collapsible Developer Inspector */}
        <aside
          className={`shrink-0 transition-all ${
            inspectorCollapsed ? "w-full lg:w-12" : "w-full lg:w-[360px]"
          }`}
        >
          <DeveloperInspector
            collapsed={inspectorCollapsed}
            onToggleCollapse={() => setInspectorCollapsed((c) => !c)}
            activeAgent={activeAgent}
            liveAiState={liveAiState}
            liveAiUsage={liveAiUsage}
            snapshot={snapshot}
            audioLevels={audioLevels}
            clientAudioPlayedMs={clientAudioPlayedMs}
            audioInputs={audioInputs}
            audioOutputs={audioOutputs}
            selectedInputId={selectedInputId}
            selectedOutputId={selectedOutputId}
            outputSelectionSupported={outputSelectionSupported}
            onSelectInput={selectInputDevice}
            onSelectOutput={selectOutputDevice}
            onProbeMic={probeMicrophone}
            onToggleMute={toggleMute}
            onClearEvents={clearEvents}
            onOpenEditConfig={() => {
              if (activeAgent) handleOpenEditAgent(activeAgent);
            }}
          />
        </aside>
      </div>

      {/* Right-Side AI Participant Configuration Drawer */}
      <AIConfigDrawer
        open={drawerOpen}
        catalog={providersQuery.data}
        catalogLoading={providersQuery.isLoading}
        editingAgent={editingAgent}
        submitting={agentSubmitting}
        errorMessage={agentError}
        onClose={() => setDrawerOpen(false)}
        onSubmit={handleSubmitAgentConfig}
      />
    </div>
  );
}
