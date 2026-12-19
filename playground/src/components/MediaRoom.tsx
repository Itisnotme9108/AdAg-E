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

interface RemoteVideoTile {
  key: string;
  participantId: string;
  displayName: string;
  source: string;
  stream: MediaStream;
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
  const [remoteVideos, setRemoteVideos] = useState<RemoteVideoTile[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clientRef = useRef<YourVideoClient | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const localScreenRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioContainerRef = useRef<HTMLDivElement | null>(null);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);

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
      const client = new YourVideoClient();
      clientRef.current = client;

      const syncParticipants = () => {
        setParticipants(client.getParticipants());
      };

      client.on("connectionStateChanged", (state) => {
        setConnectionState(state);
        syncParticipants();
      });
      client.on("reconnecting", () => setReconnecting(true));
      client.on("reconnected", () => {
        setReconnecting(false);
        syncParticipants();
      });
      client.on("connectionQualityChanged", (evt) => {
        if (evt.isLocal) setNetworkQuality(evt.quality);
        syncParticipants();
      });
      client.on("participantJoined", syncParticipants);
      client.on("participantLeft", ({ participantId }) => {
        setRemoteVideos((prev) => prev.filter((t) => t.participantId !== participantId));
        syncParticipants();
      });
      client.on("trackMuted", syncParticipants);
      client.on("trackUnmuted", syncParticipants);
      client.on("activeSpeakersChanged", syncParticipants);

      client.on("localTrackPublished", (evt) => {
        if (evt.kind === "video" && evt.source === "camera" && localVideoRef.current) {
          localVideoRef.current.srcObject = new MediaStream([evt.mediaStreamTrack]);
          void localVideoRef.current.play().catch(() => {});
        } else if (evt.kind === "video" && evt.source === "screen_share") {
          setLocalScreenStream(new MediaStream([evt.mediaStreamTrack]));
        }
        syncParticipants();
      });
      client.on("localTrackUnpublished", (evt) => {
        if (evt.kind === "video" && evt.source === "camera" && localVideoRef.current) {
          localVideoRef.current.srcObject = null;
        } else if (evt.kind === "video" && evt.source === "screen_share") {
          setLocalScreenStream(null);
        }
        syncParticipants();
      });

      client.on("trackSubscribed", (evt: RemoteTrackEvent) => {
        if (evt.kind === "audio") {
          const el = evt.attach();
          el.dataset.trackSid = evt.trackSid;
          remoteAudioContainerRef.current?.appendChild(el);
        } else if (evt.kind === "video" && evt.stream) {
          const key = `${evt.participantId}:${evt.source}`;
          setRemoteVideos((prev) => [
            ...prev.filter((t) => t.key !== key),
            {
              key,
              participantId: evt.participantId,
              displayName: evt.participantName,
              source: evt.source,
              stream: evt.stream!
            }
          ]);
        }
        syncParticipants();
      });

      client.on("trackUnsubscribed", ({ trackSid, participantId, source, kind }) => {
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
        syncParticipants();
      });

      client.on("disconnected", ({ reason }) => {
        setRemoteVideos([]);
        setLocalScreenStream(null);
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
        setErrorMessage(`${err.code}: ${err.message}`);
      });

      await client.connect({
        url: providerUrl.trim(),
        token: token.trim(),
        roomId: roomId.trim()
      });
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
      await clientRef.current?.leave();
    } finally {
      clientRef.current = null;
      if (localVideoRef.current) localVideoRef.current.srcObject = null;
      if (localScreenRef.current) localScreenRef.current.srcObject = null;
      setLocalScreenStream(null);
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
      setErrorMessage(err instanceof Error ? err.message : String(err));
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
      setParticipants(client.getParticipants());
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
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

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Audio / Video Room Console</h2>
          <p className="text-xs text-slate-400">
            LiveKit Cloud WebRTC media via <code>@yourvideo/client-sdk</code>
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
              {micEnabled ? "Mute Mic" : "Enable Mic"}
            </button>
            <button
              type="button"
              data-testid="cam-btn"
              onClick={() => void toggleCamera()}
              className={`rounded-lg px-3 py-2 text-xs font-semibold ${
                cameraEnabled ? "bg-emerald-600 text-white" : "bg-slate-700 text-slate-100"
              }`}
            >
              {cameraEnabled ? "Stop Camera" : "Enable Camera"}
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

      {/* Video Grid */}
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        <div className="relative aspect-video overflow-hidden rounded-lg border border-slate-800 bg-slate-950">
          <video
            ref={localVideoRef}
            data-testid="local-video"
            autoPlay
            muted
            playsInline
            className="h-full w-full object-cover"
          />
          <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
            {participantName || "You"} (local) {!cameraEnabled && "· camera off"}
          </span>
        </div>

        {localScreenStream && (
          <div className="relative aspect-video overflow-hidden rounded-lg border border-indigo-500/40 bg-slate-950">
            <video
              ref={(el) => {
                localScreenRef.current = el;
                if (el && el.srcObject !== localScreenStream) el.srcObject = localScreenStream;
              }}
              data-testid="local-screen-video"
              autoPlay
              muted
              playsInline
              className="h-full w-full object-contain"
            />
            <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-indigo-200">
              Your screen share
            </span>
          </div>
        )}

        {remoteVideos.map((tile) => (
          <div
            key={tile.key}
            className="relative aspect-video overflow-hidden rounded-lg border border-slate-800 bg-slate-950"
          >
            <video
              autoPlay
              playsInline
              className="h-full w-full object-cover"
              ref={(el) => {
                if (el && el.srcObject !== tile.stream) el.srcObject = tile.stream;
              }}
            />
            <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
              {tile.displayName} ({tile.source})
            </span>
          </div>
        ))}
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
