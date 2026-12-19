import { useCallback, useEffect, useRef, useState } from "react";
import {
  YourVoiceClient,
  YourVoiceError,
  type ConnectionState,
  type ConnectionStatsSnapshot,
  type ParticipantInfo
} from "@yourvoice/client-sdk";
import { attachAudioLevelMonitor } from "../utils/audioMonitor";

interface RemoteAudioEntry {
  participantId: string;
  stream: MediaStream;
}

interface VoiceRoomProps {
  controlApiUrl: string;
  defaultSignalingUrl: string;
  roomId: string;
  onRoomIdChange: (value: string) => void;
  token: string;
  onTokenChange: (value: string) => void;
  participantName: string;
  onParticipantNameChange: (value: string) => void;
  iceServers: RTCIceServer[];
  onQuickMintToken?: (roomId: string, participantName: string) => Promise<void>;
  canQuickMint: boolean;
}

export function VoiceRoom({
  defaultSignalingUrl,
  roomId,
  onRoomIdChange,
  token,
  onTokenChange,
  participantName,
  onParticipantNameChange,
  iceServers,
  onQuickMintToken,
  canQuickMint
}: VoiceRoomProps) {
  const [signalingUrl, setSignalingUrl] = useState(defaultSignalingUrl);
  const [iceServersJson, setIceServersJson] = useState("");
  const [forceRelay, setForceRelay] = useState(() => {
    if (typeof window === "undefined") return false;
    return new URLSearchParams(window.location.search).get("relay") === "1";
  });
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("disconnected");
  const [participants, setParticipants] = useState<ParticipantInfo[]>([]);
  const [micPermission, setMicPermission] = useState<
    "unknown" | "granted" | "denied"
  >("unknown");
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [isMuted, setIsMuted] = useState(false);
  const [speakingMap, setSpeakingMap] = useState<Record<string, number>>({});
  const [remoteAudios, setRemoteAudios] = useState<RemoteAudioEntry[]>([]);
  const [stats, setStats] = useState<ConnectionStatsSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clientRef = useRef<YourVoiceClient | null>(null);
  const levelCleanupsRef = useRef<Map<string, () => void>>(new Map());
  const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === "audioinput");
      setAudioInputs(inputs);
      if (inputs.length > 0 && !selectedDeviceId) {
        setSelectedDeviceId(inputs[0].deviceId);
      }
    } catch {
      // Ignore enumerateDevices errors when permission not yet granted
    }
  }, [selectedDeviceId]);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  const stopAllMonitors = useCallback(() => {
    for (const stop of levelCleanupsRef.current.values()) {
      stop();
    }
    levelCleanupsRef.current.clear();
    setSpeakingMap({});
  }, []);

  useEffect(() => {
    return () => {
      stopAllMonitors();
      void clientRef.current?.leave();
    };
  }, [stopAllMonitors]);

  // Periodically poll WebRTC RTP stats while connected
  useEffect(() => {
    if (connectionState !== "connected") {
      setStats(null);
      return;
    }
    const timer = window.setInterval(() => {
      const client = clientRef.current;
      if (!client) return;
      void client
        .getConnectionStats()
        .then((snap) => setStats(snap))
        .catch(() => {});
    }, 1000);
    return () => window.clearInterval(timer);
  }, [connectionState]);

  // Attach MediaStream to <audio> elements
  useEffect(() => {
    for (const entry of remoteAudios) {
      const el = audioElementsRef.current.get(entry.participantId);
      if (el && el.srcObject !== entry.stream) {
        el.srcObject = entry.stream;
        void el.play().catch(() => {});
      }
    }
  }, [remoteAudios]);

  const requestMicrophone = async () => {
    setErrorMessage(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: selectedDeviceId ? { deviceId: { exact: selectedDeviceId } } : true,
        video: false
      });
      stream.getTracks().forEach((t) => t.stop());
      setMicPermission("granted");
      await refreshDevices();
    } catch (err) {
      setMicPermission("denied");
      setErrorMessage(
        err instanceof Error ? err.message : "Microphone permission denied"
      );
    }
  };

  const handleDeviceChange = async (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    if (clientRef.current && connectionState === "connected") {
      try {
        const track = await clientRef.current.enableMicrophone(deviceId || undefined);
        levelCleanupsRef.current.get("local")?.();
        const stop = attachAudioLevelMonitor(track, (level) => {
          setSpeakingMap((prev) => ({ ...prev, local: level }));
        });
        levelCleanupsRef.current.set("local", stop);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleJoin = async () => {
    setErrorMessage(null);
    if (!roomId.trim()) {
      setErrorMessage("Room ID is required.");
      return;
    }
    if (!token.trim()) {
      setErrorMessage("Signed access token is required.");
      return;
    }

    setBusy(true);
    try {
      let effectiveIceServers = iceServers;
      if (iceServersJson.trim()) {
        effectiveIceServers = JSON.parse(iceServersJson.trim()) as RTCIceServer[];
      }
      const iceTransportPolicy: RTCIceTransportPolicy | undefined = forceRelay
        ? "relay"
        : undefined;

      const client = new YourVoiceClient({
        signalingUrl: signalingUrl.trim(),
        iceServers: effectiveIceServers,
        ...(iceTransportPolicy ? { iceTransportPolicy } : {})
      });
      clientRef.current = client;

      const syncParticipants = () => {
        setParticipants(client.getParticipants());
      };

      client.on("connectionStateChanged", (state) => {
        setConnectionState(state);
        syncParticipants();
      });

      client.on("participantJoined", syncParticipants);
      client.on("participantLeft", ({ participantId }) => {
        levelCleanupsRef.current.get(participantId)?.();
        levelCleanupsRef.current.delete(participantId);
        setRemoteAudios((prev) =>
          prev.filter((r) => r.participantId !== participantId)
        );
        syncParticipants();
      });
      client.on("participantMuted", syncParticipants);
      client.on("participantUnmuted", syncParticipants);

      client.on("trackSubscribed", ({ participantId, track, stream }) => {
        setRemoteAudios((prev) => [
          ...prev.filter((r) => r.participantId !== participantId),
          { participantId, stream }
        ]);
        levelCleanupsRef.current.get(participantId)?.();
        const stop = attachAudioLevelMonitor(track, (level) => {
          setSpeakingMap((prev) => ({ ...prev, [participantId]: level }));
        });
        levelCleanupsRef.current.set(participantId, stop);
        syncParticipants();
      });

      client.on("trackUnsubscribed", ({ participantId }) => {
        levelCleanupsRef.current.get(participantId)?.();
        levelCleanupsRef.current.delete(participantId);
        setRemoteAudios((prev) =>
          prev.filter((r) => r.participantId !== participantId)
        );
      });

      client.on("roomClosed", ({ reason }) => {
        stopAllMonitors();
        setRemoteAudios([]);
        setParticipants([]);
        setIsMuted(false);
        setErrorMessage(`Room closed: ${reason}`);
      });

      client.on("error", (err) => {
        setErrorMessage(`${err.code}: ${err.message}`);
      });

      await client.connect({
        roomId: roomId.trim(),
        token: token.trim(),
        signalingUrl: signalingUrl.trim(),
        iceServers: effectiveIceServers,
        ...(iceTransportPolicy ? { iceTransportPolicy } : {})
      });

      const localTrack = await client.enableMicrophone(
        selectedDeviceId || undefined
      );
      setMicPermission("granted");
      await refreshDevices();

      const stopLocal = attachAudioLevelMonitor(localTrack, (level) => {
        setSpeakingMap((prev) => ({ ...prev, local: level }));
      });
      levelCleanupsRef.current.set("local", stopLocal);

      await client.publishAudio(localTrack);
      setIsMuted(false);
      syncParticipants();
    } catch (err) {
      const msg =
        err instanceof YourVoiceError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      setErrorMessage(msg);
      setConnectionState("error");
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    setBusy(true);
    try {
      await clientRef.current?.leave();
    } finally {
      clientRef.current = null;
      stopAllMonitors();
      setRemoteAudios([]);
      setParticipants([]);
      setIsMuted(false);
      setConnectionState("disconnected");
      setBusy(false);
    }
  };

  const handleToggleMute = async () => {
    const client = clientRef.current;
    if (!client) return;
    setErrorMessage(null);
    try {
      if (isMuted) {
        await client.unmute();
        setIsMuted(false);
      } else {
        await client.mute();
        setIsMuted(true);
      }
      setParticipants(client.getParticipants());
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Voice Room Console</h2>
          <p className="text-xs text-slate-400">
            Audio-only WebRTC SFU session via @yourvoice/client-sdk
          </p>
        </div>
        <span
          data-testid="connection-state"
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            connectionState === "connected"
              ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
              : connectionState === "connecting"
                ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                : connectionState === "error"
                  ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                  : "bg-slate-800 text-slate-300 border border-slate-700"
          }`}
        >
          {connectionState}
        </span>
      </div>

      {errorMessage && (
        <div
          data-testid="error-banner"
          className="mb-4 rounded-lg border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-sm text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-xs text-slate-300">
          Room ID
          <input
            data-testid="room-id-input"
            type="text"
            value={roomId}
            onChange={(e) => onRoomIdChange(e.target.value)}
            placeholder="UUID of room"
            disabled={connectionState === "connected"}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300">
          Participant Name
          <input
            data-testid="participant-name-input"
            type="text"
            value={participantName}
            onChange={(e) => onParticipantNameChange(e.target.value)}
            placeholder="Alice"
            disabled={connectionState === "connected"}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300 sm:col-span-2">
          Signed Room Access Token
          <div className="mt-1 flex gap-2">
            <input
              data-testid="token-input"
              type="text"
              value={token}
              onChange={(e) => onTokenChange(e.target.value)}
              placeholder="Paste signed JWT room access token"
              disabled={connectionState === "connected"}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
            />
            {canQuickMint && onQuickMintToken && (
              <button
                type="button"
                data-testid="mint-token-btn"
                disabled={!roomId.trim() || connectionState === "connected"}
                onClick={() =>
                  void onQuickMintToken(roomId.trim(), participantName.trim() || "Guest")
                }
                className="shrink-0 rounded-lg border border-indigo-500/40 bg-indigo-600/20 px-3 py-2 text-xs font-medium text-indigo-200 hover:bg-indigo-600/30 disabled:opacity-40"
              >
                Mint Token
              </button>
            )}
          </div>
        </label>

        <label className="block text-xs text-slate-300">
          Signaling URL
          <input
            data-testid="signaling-url-input"
            type="text"
            value={signalingUrl}
            onChange={(e) => setSignalingUrl(e.target.value)}
            disabled={connectionState === "connected"}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300">
          Microphone Input
          <select
            data-testid="audio-input-select"
            value={selectedDeviceId}
            onChange={(e) => void handleDeviceChange(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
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
          </select>
        </label>

        <label className="block text-xs text-slate-300 sm:col-span-2">
          ICE Servers JSON Override (optional, defaults to Control Plane STUN/TURN)
          <input
            data-testid="ice-servers-input"
            type="text"
            value={iceServersJson}
            onChange={(e) => setIceServersJson(e.target.value)}
            placeholder='[{"urls":["turn:host:3478?transport=udp"],"username":"...","credential":"..."}]'
            disabled={connectionState === "connected"}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <input
          id="force-relay-checkbox"
          data-testid="force-relay-checkbox"
          type="checkbox"
          checked={forceRelay}
          disabled={connectionState === "connected"}
          onChange={(e) => setForceRelay(e.target.checked)}
          className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-600"
        />
        <label htmlFor="force-relay-checkbox" className="text-xs text-slate-300">
          Force TURN Relay (<code>iceTransportPolicy: &quot;relay&quot;</code>)
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="request-mic-btn"
          onClick={() => void requestMicrophone()}
          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
        >
          Mic Permission: {micPermission}
        </button>

        {connectionState !== "connected" ? (
          <button
            type="button"
            data-testid="join-btn"
            disabled={busy}
            onClick={() => void handleJoin()}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {busy ? "Joining..." : "Join Audio Room"}
          </button>
        ) : (
          <>
            <button
              type="button"
              data-testid="mute-btn"
              onClick={() => void handleToggleMute()}
              className={`rounded-lg px-4 py-2 text-sm font-semibold ${
                isMuted
                  ? "bg-amber-600 text-white hover:bg-amber-500"
                  : "bg-slate-700 text-slate-100 hover:bg-slate-600"
              }`}
            >
              {isMuted ? "Unmute Mic" : "Mute Mic"}
            </button>
            <button
              type="button"
              data-testid="leave-btn"
              disabled={busy}
              onClick={() => void handleLeave()}
              className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            >
              Leave Room
            </button>
          </>
        )}
      </div>

      {/* Participants & Speaking Indicators */}
      <div className="mt-6">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-sm font-medium text-slate-200">
            Participants ({participants.length})
          </h3>
          {stats && (
            <div
              data-testid="rtp-stats"
              className="font-mono text-[11px] text-slate-400"
            >
              ICE: {stats.sendIceState ?? "-"}/{stats.recvIceState ?? "-"} · TX{" "}
              {stats.bytesSent}B · RX {stats.bytesReceived}B
            </div>
          )}
        </div>

        <div data-testid="participant-list" className="space-y-2">
          {participants.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-800 p-3 text-xs text-slate-500">
              Not in a room yet. Join a room to see active audio participants.
            </p>
          ) : (
            participants.map((p) => {
              const levelKey = p.isLocal ? "local" : p.participantId;
              const level = speakingMap[levelKey] ?? 0;
              const speaking = !p.muted && level > 0.06;

              return (
                <div
                  key={p.participantId}
                  data-testid={`participant-${p.externalUserId}`}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2"
                >
                  <div className="flex items-center gap-3">
                    <span
                      data-testid={`speaking-dot-${p.externalUserId}`}
                      className={`h-2.5 w-2.5 rounded-full transition-colors ${
                        speaking
                          ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
                          : "bg-slate-600"
                      }`}
                    />
                    <div>
                      <div className="text-sm font-medium text-white">
                        {p.displayName}{" "}
                        {p.isLocal && (
                          <span className="ml-1 text-xs text-indigo-400">(You)</span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        {p.externalUserId}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <div className="h-2 w-20 overflow-hidden rounded-full bg-slate-800">
                      <div
                        className="h-full bg-emerald-400 transition-all duration-100"
                        style={{ width: `${Math.round((p.muted ? 0 : level) * 100)}%` }}
                      />
                    </div>
                    <span
                      data-testid={`mute-badge-${p.externalUserId}`}
                      className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                        p.muted
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-emerald-500/15 text-emerald-300"
                      }`}
                    >
                      {p.muted ? "Muted" : "Live"}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Hidden HTML5 Audio Playback Elements for Remote Participants */}
      <div className="sr-only" aria-hidden="true">
        {remoteAudios.map((entry) => (
          <audio
            key={entry.participantId}
            data-testid={`remote-audio-${entry.participantId}`}
            autoPlay
            playsInline
            ref={(el) => {
              if (el) {
                audioElementsRef.current.set(entry.participantId, el);
                if (el.srcObject !== entry.stream) {
                  el.srcObject = entry.stream;
                }
              } else {
                audioElementsRef.current.delete(entry.participantId);
              }
            }}
          />
        ))}
      </div>
    </section>
  );
}
