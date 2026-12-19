import { useCallback, useEffect, useRef, useState } from "react";
import {
  YourVideoClient,
  YourVideoError,
  type ConnectionState,
  type MediaDeviceList,
  type NetworkQualityLevel,
  type ParticipantInfo,
  type RemoteTrackEvent
} from "@yourvideo/client-sdk";

interface MediaRoomProps {
  controlApiUrl: string;
  authToken: string;
  roomId: string;
  onRoomIdChange: (value: string) => void;
  providerUrl: string;
  onProviderUrlChange: (value: string) => void;
  token: string;
  onTokenChange: (value: string) => void;
  simulated: boolean;
  participantName: string;
  onParticipantNameChange: (value: string) => void;
  onQuickMintToken?: (roomId: string, participantName: string) => Promise<void>;
  canQuickMint: boolean;
}

interface AttachedTrackRef {
  mediaStreamTrack: MediaStreamTrack;
  stream: MediaStream | null;
  attach: (element?: HTMLMediaElement) => HTMLMediaElement;
  detach: (element?: HTMLMediaElement) => HTMLMediaElement[];
}

interface RemoteVideoTile extends AttachedTrackRef {
  key: string;
  participantId: string;
  displayName: string;
  source: string;
  muted: boolean;
}

function classifyDeviceError(err: unknown, kind: "camera" | "microphone"): string {
  const label = kind === "camera" ? "Camera" : "Microphone";
  const name = err instanceof DOMException || err instanceof Error ? err.name : "";
  const raw = err instanceof Error ? err.message : String(err);
  if (name === "NotAllowedError" || /permission denied/i.test(raw)) {
    return `${label} permission denied. Allow ${kind} access in browser site settings and retry.`;
  }
  if (name === "NotFoundError" || /not found/i.test(raw)) {
    return `No ${kind} device found. Connect a ${kind} and retry.`;
  }
  if (name === "NotReadableError" || /could not start|in use/i.test(raw)) {
    return `${label} is already in use by another app.`;
  }
  return raw || `${label} error`;
}

function getGridClass(count: number): string {
  if (count <= 1) return "grid-cols-1 max-w-2xl mx-auto";
  if (count <= 4) return "grid-cols-1 sm:grid-cols-2";
  if (count <= 6) return "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3";
  return "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function TrackVideo({
  entry,
  muted,
  objectFit,
  testId
}: {
  entry: AttachedTrackRef;
  muted: boolean;
  objectFit: "cover" | "contain";
  testId?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.muted = muted;
    el.playsInline = true;
    el.autoplay = true;

    try {
      entry.attach(el);
      void el.play().catch(() => {});
    } catch {
      const stream = entry.stream ?? new MediaStream([entry.mediaStreamTrack]);
      el.srcObject = stream;
      void el.play().catch(() => {});
    }
    return () => {
      try {
        entry.detach(el);
      } catch {
        el.srcObject = null;
      }
    };
  }, [entry, muted]);

  return (
    <video
      ref={ref}
      data-testid={testId}
      autoPlay
      muted={muted}
      playsInline
      className={`h-full w-full ${objectFit === "contain" ? "object-contain" : "object-cover"}`}
    />
  );
}

export function MediaRoom({
  controlApiUrl,
  authToken,
  roomId,
  onRoomIdChange,
  providerUrl,
  onProviderUrlChange,
  token,
  onTokenChange,
  simulated,
  participantName,
  onParticipantNameChange,
  onQuickMintToken,
  canQuickMint
}: MediaRoomProps) {
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [networkQuality, setNetworkQuality] = useState<NetworkQualityLevel>("unknown");
  const [reconnecting, setReconnecting] = useState(false);
  const [participants, setParticipants] = useState<ParticipantInfo[]>([]);
  const [micEnabled, setMicEnabled] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [screenShareEnabled, setScreenShareEnabled] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceList>({
    audioInputs: [],
    videoInputs: [],
    audioOutputs: []
  });
  const [selectedMic, setSelectedMic] = useState("");
  const [selectedCam, setSelectedCam] = useState("");
  const [localCameraTrack, setLocalCameraTrack] = useState<AttachedTrackRef | null>(null);
  const [localScreenTrack, setLocalScreenTrack] = useState<AttachedTrackRef | null>(null);
  const [remoteVideos, setRemoteVideos] = useState<RemoteVideoTile[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clientRef = useRef<YourVideoClient | null>(null);
  const remoteAudioContainerRef = useRef<HTMLDivElement | null>(null);
  const localCamEndedCleanup = useRef<(() => void) | null>(null);

  const clearLocalCamWatcher = () => {
    localCamEndedCleanup.current?.();
    localCamEndedCleanup.current = null;
  };

  const refreshDevices = useCallback(async () => {
    const client = clientRef.current ?? new YourVideoClient();
    const list = await client.listDevices();
    setDevices(list);
    setSelectedMic((prev) => prev || list.audioInputs[0]?.deviceId || "");
    setSelectedCam((prev) => prev || list.videoInputs[0]?.deviceId || "");
  }, []);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    return () => {
      clearLocalCamWatcher();
      void clientRef.current?.leave();
    };
  }, []);

  const handleJoin = async () => {
    setErrorMessage(null);
    if (!roomId.trim() || !token.trim() || !providerUrl.trim()) {
      setErrorMessage("Room ID, Provider URL, and signed Participant Token are required.");
      return;
    }

    setBusy(true);
    try {
      if (clientRef.current) {
        await clientRef.current.leave();
        clientRef.current = null;
      }
      clearLocalCamWatcher();
      setLocalCameraTrack(null);
      setLocalScreenTrack(null);
      setRemoteVideos([]);

      const client = new YourVideoClient();
      clientRef.current = client;

      const syncParticipants = () => {
        if (clientRef.current !== client) return;
        setParticipants(client.getParticipants());
      };

      const logEvent = (event: string, detail?: Record<string, unknown>) => {
        console.info(
          "[YourVideo:playground]",
          JSON.stringify({ event, roomId: roomId.trim(), ...(detail ?? {}) })
        );
      };

      client.on("connectionStateChanged", (state) => {
        if (clientRef.current !== client) return;
        setConnectionState(state);
        syncParticipants();
      });
      client.on("reconnecting", () => {
        if (clientRef.current !== client) return;
        setReconnecting(true);
        logEvent("connection.reconnecting");
      });
      client.on("reconnected", () => {
        if (clientRef.current !== client) return;
        setReconnecting(false);
        logEvent("connection.reconnected");
        syncParticipants();
      });
      client.on("connectionQualityChanged", (evt) => {
        if (clientRef.current !== client) return;
        if (evt.isLocal) setNetworkQuality(evt.quality);
        syncParticipants();
      });
      client.on("participantJoined", (p) => {
        if (clientRef.current !== client) return;
        logEvent("participant.joined", { participantId: p.participantId });
        syncParticipants();
      });
      client.on("participantLeft", ({ participantId }) => {
        if (clientRef.current !== client) return;
        setRemoteVideos((prev) => prev.filter((t) => t.participantId !== participantId));
        logEvent("participant.left", { participantId });
        syncParticipants();
      });
      client.on("trackMuted", (evt) => {
        if (clientRef.current !== client) return;
        if (evt.kind === "video") {
          setRemoteVideos((prev) =>
            prev.map((t) =>
              t.participantId === evt.participantId && t.source === evt.source
                ? { ...t, muted: true }
                : t
            )
          );
        }
        syncParticipants();
      });
      client.on("trackUnmuted", (evt) => {
        if (clientRef.current !== client) return;
        if (evt.kind === "video") {
          setRemoteVideos((prev) =>
            prev.map((t) =>
              t.participantId === evt.participantId && t.source === evt.source
                ? { ...t, muted: false }
                : t
            )
          );
        }
        syncParticipants();
      });
      client.on("activeSpeakersChanged", syncParticipants);

      client.on("localTrackPublished", (evt) => {
        if (clientRef.current !== client) return;
        const trackEntry: AttachedTrackRef = {
          mediaStreamTrack: evt.mediaStreamTrack,
          stream: evt.mediaStreamTrack ? new MediaStream([evt.mediaStreamTrack]) : null,
          attach: evt.attach,
          detach: evt.detach
        };
        if (evt.kind === "video" && evt.source === "camera") {
          setLocalCameraTrack(trackEntry);
          setCameraEnabled(true);
          clearLocalCamWatcher();
          const mTrack = evt.mediaStreamTrack;
          if (mTrack) {
            const onEnded = () => {
              if (clientRef.current !== client) return;
              setLocalCameraTrack(null);
              setCameraEnabled(false);
              setErrorMessage(
                "Camera disconnected or permission revoked. Reconnect and click Turn On Camera."
              );
              logEvent("device.camera_ended");
            };
            mTrack.addEventListener("ended", onEnded);
            localCamEndedCleanup.current = () => mTrack.removeEventListener("ended", onEnded);
          }
          logEvent("local_track.camera_published");
        } else if (evt.kind === "video" && evt.source === "screen_share") {
          setLocalScreenTrack(trackEntry);
          setScreenShareEnabled(true);
          logEvent("local_track.screen_published");
        } else if (evt.kind === "audio" && evt.source === "microphone") {
          setMicEnabled(true);
          logEvent("local_track.mic_published");
        }
        syncParticipants();
      });

      client.on("localTrackUnpublished", (evt) => {
        if (clientRef.current !== client) return;
        if (evt.kind === "video" && evt.source === "camera") {
          clearLocalCamWatcher();
          setLocalCameraTrack(null);
          setCameraEnabled(false);
          logEvent("local_track.camera_unpublished");
        } else if (evt.kind === "video" && evt.source === "screen_share") {
          setLocalScreenTrack(null);
          setScreenShareEnabled(false);
          logEvent("local_track.screen_unpublished");
        } else if (evt.kind === "audio" && evt.source === "microphone") {
          setMicEnabled(false);
        }
        syncParticipants();
      });

      client.on("trackSubscribed", (evt: RemoteTrackEvent) => {
        if (clientRef.current !== client) return;
        if (evt.kind === "audio") {
          const el = evt.attach();
          el.dataset.trackSid = evt.trackSid;
          remoteAudioContainerRef.current?.appendChild(el);
        } else if (evt.kind === "video") {
          const key = `${evt.participantId}:${evt.source}`;
          setRemoteVideos((prev) => [
            ...prev.filter((t) => t.key !== key),
            {
              key,
              participantId: evt.participantId,
              displayName: evt.participantName,
              source: evt.source,
              muted: evt.muted,
              mediaStreamTrack: evt.mediaStreamTrack,
              stream: evt.stream,
              attach: evt.attach,
              detach: evt.detach
            }
          ]);
        }
        logEvent("track.subscribed", {
          participantId: evt.participantId,
          kind: evt.kind,
          source: evt.source
        });
        syncParticipants();
      });

      client.on("trackUnsubscribed", ({ trackSid, participantId, source, kind }) => {
        if (clientRef.current !== client) return;
        if (kind === "audio") {
          const nodes = remoteAudioContainerRef.current?.querySelectorAll(
            `[data-track-sid="${trackSid}"]`
          );
          nodes?.forEach((n) => n.remove());
        } else {
          setRemoteVideos((prev) =>
            prev.filter((t) => t.key !== `${participantId}:${source}`)
          );
        }
        logEvent("track.unsubscribed", { participantId, kind, source });
        syncParticipants();
      });

      client.on("disconnected", ({ reason }) => {
        if (clientRef.current !== client) return;
        clearLocalCamWatcher();
        setLocalCameraTrack(null);
        setLocalScreenTrack(null);
        setRemoteVideos([]);
        setParticipants([]);
        setMicEnabled(false);
        setCameraEnabled(false);
        setScreenShareEnabled(false);
        setReconnecting(false);
        if (reason && !/client/i.test(reason)) {
          setErrorMessage(`Disconnected: ${reason}`);
        }
      });

      client.on("error", (err) => {
        if (clientRef.current !== client) return;
        setErrorMessage(`${err.code}: ${err.message}`);
      });

      await client.connect({
        url: providerUrl.trim(),
        token: token.trim(),
        roomId: roomId.trim(),
        autoSubscribe: true
      });
      syncParticipants();

      // Auto-enable microphone and camera independently without failing room join
      const deviceErrors: string[] = [];
      try {
        await client.setMicrophoneEnabled(true, selectedMic || undefined);
        setMicEnabled(true);
      } catch (micErr) {
        setMicEnabled(false);
        deviceErrors.push(classifyDeviceError(micErr, "microphone"));
      }
      try {
        await client.setCameraEnabled(true, selectedCam || undefined);
        setCameraEnabled(true);
      } catch (camErr) {
        setCameraEnabled(false);
        deviceErrors.push(classifyDeviceError(camErr, "camera"));
      }
      if (deviceErrors.length > 0) {
        setErrorMessage(deviceErrors.join(" "));
      }
      syncParticipants();
      await refreshDevices();
    } catch (err) {
      setErrorMessage(
        err instanceof YourVideoError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err)
      );
      setConnectionState("error");
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    setBusy(true);
    try {
      clearLocalCamWatcher();
      await clientRef.current?.leave();
    } finally {
      clientRef.current = null;
      setLocalCameraTrack(null);
      setLocalScreenTrack(null);
      setRemoteVideos([]);
      setParticipants([]);
      setMicEnabled(false);
      setCameraEnabled(false);
      setScreenShareEnabled(false);
      setConnectionState("disconnected");
      setBusy(false);
    }
  };

  const toggleMic = async () => {
    const client = clientRef.current;
    if (!client) return;
    setErrorMessage(null);
    try {
      const next = !micEnabled;
      await client.setMicrophoneEnabled(next, selectedMic || undefined);
      setMicEnabled(next);
      setParticipants(client.getParticipants());
    } catch (err) {
      setErrorMessage(classifyDeviceError(err, "microphone"));
    }
  };

  const toggleCamera = async () => {
    const client = clientRef.current;
    if (!client) return;
    setErrorMessage(null);
    try {
      const next = !cameraEnabled;
      await client.setCameraEnabled(next, selectedCam || undefined);
      setCameraEnabled(next);
      if (!next) {
        clearLocalCamWatcher();
        setLocalCameraTrack(null);
      }
      setParticipants(client.getParticipants());
    } catch (err) {
      setCameraEnabled(false);
      setErrorMessage(classifyDeviceError(err, "camera"));
    }
  };

  const toggleScreenShare = async () => {
    const client = clientRef.current;
    if (!client) return;
    setErrorMessage(null);
    try {
      const next = !screenShareEnabled;
      await client.setScreenShareEnabled(next);
      setScreenShareEnabled(next);
      if (!next) setLocalScreenTrack(null);
      setParticipants(client.getParticipants());
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleKick = async (externalUserId: string) => {
    if (!authToken || !roomId) return;
    try {
      const resp = await fetch(
        `${controlApiUrl}/v1/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(
          externalUserId
        )}/kick`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`
          },
          body: JSON.stringify({ reason: "kicked_from_playground" })
        }
      );
      if (!resp.ok) {
        setErrorMessage(`Kick failed (${resp.status}): ${await resp.text()}`);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const connected = connectionState === "connected" || connectionState === "reconnecting";
  const remoteParticipants = participants.filter((p) => !p.isLocal);
  const remoteCameraByPid = new Map<string, RemoteVideoTile>();
  const remoteScreenTiles: RemoteVideoTile[] = [];
  for (const tile of remoteVideos) {
    if (tile.source === "screen_share") {
      remoteScreenTiles.push(tile);
    } else if (tile.source === "camera") {
      remoteCameraByPid.set(tile.participantId, tile);
    }
  }
  const tileCount = connected ? 1 + remoteParticipants.length : 1;

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Audio / Video Room Console</h2>
          <p className="text-xs text-slate-400">
            LiveKit Cloud WebRTC media via <code>@yourvideo/client-sdk</code> (auto-starts camera &amp; mic on join)
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            data-testid="network-quality"
            className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-mono text-slate-300"
          >
            quality: {networkQuality}
          </span>
          <span
            data-testid="connection-state"
            className={`rounded-full border px-3 py-1 text-xs font-medium ${
              connectionState === "connected"
                ? "border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                : connectionState === "reconnecting" || connectionState === "connecting"
                  ? "border-amber-500/40 bg-amber-500/20 text-amber-300"
                  : connectionState === "error"
                    ? "border-rose-500/40 bg-rose-500/20 text-rose-300"
                    : "border-slate-700 bg-slate-800 text-slate-300"
            }`}
          >
            {connectionState}
          </span>
        </div>
      </div>

      {simulated && (
        <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          Backend is running with <code>MEDIA_PROVIDER=mock</code> (simulated token). Configure{" "}
          <code>LIVEKIT_URL</code>, <code>LIVEKIT_API_KEY</code>, and{" "}
          <code>LIVEKIT_API_SECRET</code> on the backend for real LiveKit Cloud WebRTC media.
        </div>
      )}

      {reconnecting && (
        <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          Connection interrupted — reconnecting automatically...
        </div>
      )}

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
            placeholder="YourVideo room UUID"
            disabled={connected}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300">
          Participant Display Alias
          <input
            data-testid="participant-name-input"
            type="text"
            value={participantName}
            onChange={(e) => onParticipantNameChange(e.target.value)}
            placeholder="Guest"
            disabled={connected}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300 sm:col-span-2">
          LiveKit Provider URL (wss://...)
          <input
            data-testid="provider-url-input"
            type="text"
            value={providerUrl}
            onChange={(e) => onProviderUrlChange(e.target.value)}
            placeholder="wss://your-project.livekit.cloud"
            disabled={connected}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block text-xs text-slate-300 sm:col-span-2">
          Short-Lived Participant Token
          <div className="mt-1 flex gap-2">
            <input
              data-testid="token-input"
              type="text"
              value={token}
              onChange={(e) => onTokenChange(e.target.value)}
              placeholder="Paste backend-issued participant access token"
              disabled={connected}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-indigo-500 focus:outline-none disabled:opacity-60"
            />
            {canQuickMint && onQuickMintToken && (
              <button
                type="button"
                data-testid="mint-token-btn"
                disabled={!roomId.trim() || connected}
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
          Microphone Device
          <select
            value={selectedMic}
            onChange={(e) => {
              setSelectedMic(e.target.value);
              if (connected && clientRef.current) {
                void clientRef.current.switchDevice("audioinput", e.target.value);
              }
            }}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            {devices.audioInputs.length === 0 ? (
              <option value="">Default Microphone</option>
            ) : (
              devices.audioInputs.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Microphone ${i + 1}`}
                </option>
              ))
            )}
          </select>
        </label>

        <label className="block text-xs text-slate-300">
          Camera Device
          <select
            value={selectedCam}
            onChange={(e) => {
              setSelectedCam(e.target.value);
              if (connected && clientRef.current) {
                void clientRef.current.switchDevice("videoinput", e.target.value);
              }
            }}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            {devices.videoInputs.length === 0 ? (
              <option value="">Default Camera</option>
            ) : (
              devices.videoInputs.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Camera ${i + 1}`}
                </option>
              ))
            )}
          </select>
        </label>
      </div>

      {/* Controls */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!connected ? (
          <button
            type="button"
            data-testid="join-btn"
            disabled={busy}
            onClick={() => void handleJoin()}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {busy ? "Joining..." : "Join Room"}
          </button>
        ) : (
          <>
            <button
              type="button"
              data-testid="mic-btn"
              onClick={() => void toggleMic()}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                micEnabled ? "bg-emerald-600 text-white" : "bg-slate-700 text-slate-100"
              }`}
            >
              {micEnabled ? "Mute Mic" : "Unmute Mic"}
            </button>
            <button
              type="button"
              data-testid="cam-btn"
              onClick={() => void toggleCamera()}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                cameraEnabled ? "bg-emerald-600 text-white" : "bg-slate-700 text-slate-100"
              }`}
            >
              {cameraEnabled ? "Turn Off Camera" : "Turn On Camera"}
            </button>
            <button
              type="button"
              data-testid="screen-btn"
              onClick={() => void toggleScreenShare()}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                screenShareEnabled ? "bg-indigo-600 text-white" : "bg-slate-700 text-slate-100"
              }`}
            >
              {screenShareEnabled ? "Stop Screen Share" : "Share Screen"}
            </button>
            <button
              type="button"
              data-testid="leave-btn"
              disabled={busy}
              onClick={() => void handleLeave()}
              className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            >
              Leave Room
            </button>
          </>
        )}
      </div>

      {/* Screen-Share Presentation Strip */}
      {(localScreenTrack || remoteScreenTiles.length > 0) && (
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          {localScreenTrack && (
            <div className="relative aspect-video overflow-hidden rounded-lg border border-indigo-500/40 bg-slate-950">
              <TrackVideo
                entry={localScreenTrack}
                muted
                objectFit="contain"
                testId="local-screen-video"
              />
              <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-indigo-200">
                Your screen share
              </span>
            </div>
          )}
          {remoteScreenTiles.map((tile) => (
            <div
              key={tile.key}
              data-testid="remote-screen-tile"
              className="relative aspect-video overflow-hidden rounded-lg border border-indigo-500/30 bg-slate-950"
            >
              <TrackVideo entry={tile} muted={false} objectFit="contain" />
              <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
                {tile.displayName} (screen_share)
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Responsive Participant-Synced Video Grid */}
      <div className={`mt-5 grid gap-3 ${getGridClass(tileCount)}`} data-testid="video-grid">
        <div className="relative aspect-video overflow-hidden rounded-lg border border-indigo-500/30 bg-slate-950">
          {cameraEnabled && localCameraTrack ? (
            <TrackVideo
              entry={localCameraTrack}
              muted
              objectFit="cover"
              testId="local-video"
            />
          ) : (
            <div
              data-testid="local-camera-off"
              className="flex h-full w-full flex-col items-center justify-center gap-2 text-slate-400"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full border border-slate-700 bg-slate-900 text-sm font-semibold text-slate-200">
                {getInitials(participantName || "You")}
              </div>
              <span className="text-xs text-slate-500">Camera Off (You)</span>
            </div>
          )}
          <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
            {participantName || "You"} (local) {!micEnabled && connected ? "· muted" : ""}
          </span>
        </div>

        {remoteParticipants.map((p) => {
          const cam = remoteCameraByPid.get(p.participantId);
          const hasLiveCam = Boolean(
            cam && p.videoEnabled && !cam.muted && cam.mediaStreamTrack?.readyState === "live"
          );
          return (
            <div
              key={p.participantId}
              data-testid={hasLiveCam ? "remote-video-tile" : `remote-camera-off-${p.identity}`}
              className="relative aspect-video overflow-hidden rounded-lg border border-slate-800 bg-slate-950"
            >
              {hasLiveCam && cam ? (
                <TrackVideo entry={cam} muted={false} objectFit="cover" />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-slate-400">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full border border-slate-700 bg-slate-900 text-sm font-semibold text-slate-200">
                    {getInitials(p.displayName)}
                  </div>
                  <span className="text-xs text-slate-500">Camera Off</span>
                </div>
              )}
              <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
                {p.displayName} (camera){!p.audioEnabled ? " · muted" : ""}
              </span>
            </div>
          );
        })}
      </div>

      {/* Participant List */}
      <div className="mt-5">
        <h3 className="mb-2 text-sm font-medium text-slate-200">
          Participants ({participants.length})
        </h3>
        {participants.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-800 p-3 text-xs text-slate-500">
            Not connected to a room yet.
          </p>
        ) : (
          <div className="space-y-2">
            {participants.map((p) => (
              <div
                key={p.participantId}
                className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-medium text-white">{p.displayName}</span>
                  {p.isLocal && <span className="ml-1.5 text-indigo-400">(You)</span>}
                  <div className="font-mono text-[10px] text-slate-500">
                    {p.identity} · mic:{p.audioEnabled ? "on" : "off"} · cam:
                    {p.videoEnabled ? "on" : "off"} · screen:
                    {p.screenShareEnabled ? "on" : "off"} · {p.connectionQuality}
                  </div>
                </div>
                {!p.isLocal && canQuickMint && (
                  <button
                    type="button"
                    onClick={() => void handleKick(p.identity)}
                    className="rounded bg-rose-600/20 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-600/30"
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div ref={remoteAudioContainerRef} className="sr-only" aria-hidden="true" />
    </section>
  );
}
