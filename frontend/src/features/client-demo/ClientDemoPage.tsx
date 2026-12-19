import {
  CheckCircle2,
  Mic,
  MicOff,
  Monitor,
  MonitorOff,
  PhoneOff,
  Radio,
  ShieldCheck,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { Badge, Button, Card, ErrorBanner, Input, StatusDot } from "../../components/ui/Primitives";
import { attachAudioLevelMonitor } from "../../services/media/audioMonitor";
import { MediaEngine, type MediaEngineSnapshot } from "../../services/media/mediaEngine";
import { decodeInviteCode, getTokenIdentity, parseJwtClaims } from "../../utils/format";

export function ClientDemoPage() {
  const [searchParams] = useSearchParams();
  const engineRef = useRef<MediaEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new MediaEngine();
  }
  const engine = engineRef.current;

  const [snapshot, setSnapshot] = useState<MediaEngineSnapshot>(() => engine.getSnapshot());
  const [audioLevels, setAudioLevels] = useState<Record<string, number>>({});
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState("");
  const [selectedCamId, setSelectedCamId] = useState("");

  const initialRoomId = searchParams.get("roomId") ?? "";
  const initialToken = searchParams.get("token") ?? "";
  const initialUrl = searchParams.get("url") ?? "";
  const initialIdentity = getTokenIdentity(initialToken ? parseJwtClaims(initialToken) : null);

  const [roomOrInviteInput, setRoomOrInviteInput] = useState(initialRoomId);
  const [providerUrlInput, setProviderUrlInput] = useState(initialUrl);
  const [tokenInput, setTokenInput] = useState(initialToken);
  const [displayNameInput, setDisplayNameInput] = useState(initialIdentity.displayName);
  const [joining, setJoining] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  const audioRefs = useRef<Map<string, HTMLAudioElement>>(new Map());
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const localScreenRef = useRef<HTMLVideoElement | null>(null);
  const monitorCleanupsRef = useRef<Map<string, () => void>>(new Map());

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === "audioinput");
      const cams = devices.filter((d) => d.kind === "videoinput");
      setAudioInputs(mics);
      setVideoInputs(cams);
      if (mics.length > 0) setSelectedMicId((prev) => prev || mics[0].deviceId);
      if (cams.length > 0) setSelectedCamId((prev) => prev || cams[0].deviceId);
    } catch {
      // Ignore enumerate failures before permission grant
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    const unsub = engine.subscribe((next) => setSnapshot(next));
    return () => {
      unsub();
      for (const stop of monitorCleanupsRef.current.values()) stop();
      monitorCleanupsRef.current.clear();
      void engine.leave();
    };
  }, [engine]);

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

  useEffect(() => {
    const prev = monitorCleanupsRef.current.get("local");
    prev?.();
    monitorCleanupsRef.current.delete("local");

    if (!snapshot.localTrack || snapshot.localTrack.readyState !== "live") {
      setAudioLevels((curr) => {
        if (curr.local === undefined) return curr;
        const next = { ...curr };
        delete next.local;
        return next;
      });
      return;
    }

    const stop = attachAudioLevelMonitor(snapshot.localTrack, (lvl) => {
      setAudioLevels((curr) => ({ ...curr, local: lvl }));
    });
    monitorCleanupsRef.current.set("local", stop);
    return () => stop();
  }, [snapshot.localTrack]);

  useEffect(() => {
    const activeIds = new Set(snapshot.remoteStreams.map((r) => r.participantId));
    for (const [pid, stop] of monitorCleanupsRef.current.entries()) {
      if (pid !== "local" && !activeIds.has(pid)) {
        stop();
        monitorCleanupsRef.current.delete(pid);
      }
    }

    for (const entry of snapshot.remoteStreams) {
      if (!monitorCleanupsRef.current.has(entry.participantId)) {
        const stop = attachAudioLevelMonitor(entry.track, (lvl) => {
          setAudioLevels((curr) => ({ ...curr, [entry.participantId]: lvl }));
        });
        monitorCleanupsRef.current.set(entry.participantId, stop);
      }
      const el = audioRefs.current.get(entry.participantId);
      if (el) {
        if (el.srcObject !== entry.stream) el.srcObject = entry.stream;
        void el
          .play()
          .then(() => setAutoplayBlocked(false))
          .catch((err: unknown) => {
            if (err instanceof DOMException && err.name === "NotAllowedError") {
              setAutoplayBlocked(true);
            }
          });
      }
    }
  }, [snapshot.remoteStreams]);

  const handleRoomOrInviteChange = (val: string) => {
    setRoomOrInviteInput(val);
    const decoded = decodeInviteCode(val);
    if (decoded) {
      setRoomOrInviteInput(decoded.roomId);
      setTokenInput(decoded.token);
      if (decoded.providerUrl) {
        setProviderUrlInput(decoded.providerUrl);
      }
      const identity = getTokenIdentity(parseJwtClaims(decoded.token));
      if (identity.displayName && !displayNameInput) {
        setDisplayNameInput(identity.displayName);
      }
    }
  };

  const handleCheckMic = useCallback(async () => {
    setUiError(null);
    const ok = await engine.probeMicrophonePermission(selectedMicId || undefined);
    if (ok) await refreshDevices();
  }, [engine, selectedMicId, refreshDevices]);

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    setUiError(null);

    let resolvedRoomId = roomOrInviteInput.trim();
    let resolvedToken = tokenInput.trim();
    let resolvedUrl = providerUrlInput.trim();

    const maybeInvite = decodeInviteCode(resolvedRoomId);
    if (maybeInvite) {
      resolvedRoomId = maybeInvite.roomId;
      resolvedToken = maybeInvite.token;
      if (maybeInvite.providerUrl) {
        resolvedUrl = maybeInvite.providerUrl;
        setProviderUrlInput(maybeInvite.providerUrl);
      }
    }

    if (!resolvedRoomId) {
      setUiError("Please enter a Room ID or Invitation Code.");
      return;
    }
    if (!resolvedUrl) {
      setUiError("Please enter the LiveKit provider URL (wss://...) returned when creating your token.");
      return;
    }
    if (!resolvedToken) {
      setUiError("A signed room access token is required to join.");
      return;
    }

    setJoining(true);
    try {
      await engine.connect({
        providerUrl: resolvedUrl,
        roomId: resolvedRoomId,
        token: resolvedToken,
        autoEnableMic: true,
        autoEnableCamera: false,
        micDeviceId: selectedMicId || undefined,
        cameraDeviceId: selectedCamId || undefined
      });
      await refreshDevices();
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Unable to join room.");
    } finally {
      setJoining(false);
    }
  };

  const handleToggleScreenShare = async () => {
    setUiError(null);
    try {
      await engine.setScreenShareEnabled(!snapshot.screenShareEnabled);
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Screen sharing permission denied or unavailable.");
    }
  };

  const handleToggleCamera = async () => {
    setUiError(null);
    try {
      await engine.setCameraEnabled(!snapshot.cameraEnabled, selectedCamId || undefined);
      await refreshDevices();
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Camera permission denied or unavailable.");
    }
  };

  const handleLeave = async () => {
    await engine.leave();
    setAutoplayBlocked(false);
  };

  const handleUnlockPlayback = async () => {
    for (const el of audioRefs.current.values()) await el.play();
    setAutoplayBlocked(false);
  };

  const inCall = snapshot.wsState === "connected" || snapshot.wsState === "reconnecting";
  const micStatus = snapshot.diagnostics.micPermission;
  const activeError = uiError ?? snapshot.errorMessage;
  const prefilledFromInvite = Boolean(initialRoomId && initialToken && initialUrl);

  return (
    <div className="flex min-h-screen flex-col bg-[#09090b] text-[#f4f4f6]">
      <header className="border-b border-white/[0.07] bg-[#0c0d11]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between px-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md border border-violet-500/40 bg-violet-600/20 text-violet-300">
              <Radio className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">YourVideo</span>
          </div>

          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>Encrypted Real-Time Audio &amp; Video</span>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center px-4 py-10">
        {!inCall ? (
          <Card className="p-6 sm:p-8">
            <div className="mb-6">
              <Badge tone="accent" className="mb-3">
                Live Media Experience
              </Badge>
              <h1 className="text-xl font-semibold tracking-tight text-white">
                Join a Real-Time Audio/Video Room
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                YourVideo delivers low-latency WebRTC audio, video, and screen sharing powered by
                LiveKit Cloud. Enter your room credentials below to join.
              </p>
            </div>

            {prefilledFromInvite && (
              <div className="mb-5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
                Invitation loaded from link
                {initialIdentity.displayName ? ` for ${initialIdentity.displayName}` : ""}. No
                developer login is required — click Join Room to connect.
              </div>
            )}

            {activeError && (
              <div className="mb-5" data-testid="demo-error">
                <ErrorBanner message={activeError} onDismiss={() => setUiError(null)} />
              </div>
            )}

            <form onSubmit={(e) => void handleJoin(e)} className="space-y-4">
              <Input
                label="Room ID or Invitation Code"
                data-testid="demo-room-input"
                placeholder="Paste room ID or invitation code"
                value={roomOrInviteInput}
                onChange={(e) => handleRoomOrInviteChange(e.target.value)}
                required
              />

              <Input
                label="LiveKit Server URL (wss://...)"
                data-testid="demo-url-input"
                placeholder="wss://your-project.livekit.cloud"
                value={providerUrlInput}
                onChange={(e) => setProviderUrlInput(e.target.value)}
                required
              />

              <Input
                label="Participant Access Token"
                data-testid="demo-token-input"
                type="password"
                placeholder="Provided by YourVideo backend"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                required
              />

              <Input
                label="Display Name (alias)"
                data-testid="demo-display-name"
                placeholder="How other participants see you"
                value={displayNameInput}
                onChange={(e) => setDisplayNameInput(e.target.value)}
              />

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-white/[0.08] bg-[#0d0e13] px-4 py-3 text-xs">
                <div className="flex items-center gap-2">
                  <Mic className="h-4 w-4 text-zinc-400" />
                  <span className="text-zinc-300">Microphone Permission:</span>
                  <Badge
                    tone={
                      micStatus === "granted"
                        ? "success"
                        : micStatus === "denied" || micStatus === "unavailable"
                          ? "danger"
                          : "neutral"
                    }
                  >
                    {micStatus}
                  </Badge>
                </div>
                <Button type="button" size="sm" variant="secondary" onClick={() => void handleCheckMic()}>
                  {micStatus === "granted" ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                      Mic Ready
                    </>
                  ) : (
                    "Check Microphone"
                  )}
                </Button>
              </div>

              <Button
                type="submit"
                variant="primary"
                data-testid="demo-join-btn"
                loading={joining}
                className="w-full py-2.5 text-sm"
              >
                Join Room
              </Button>
            </form>
          </Card>
        ) : (
          <Card className="p-6 sm:p-8">
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
              <div>
                <h1 className="text-lg font-semibold text-white">Active Session</h1>
                <p className="mt-0.5 text-xs text-zinc-400">
                  Signed in as{" "}
                  <span className="font-medium text-zinc-200">
                    {snapshot.localDisplayName ?? (displayNameInput || "Guest")}
                  </span>
                </p>
              </div>
              <Badge
                tone={snapshot.wsState === "reconnecting" ? "warning" : "success"}
                data-testid="demo-call-status"
              >
                <StatusDot tone={snapshot.wsState === "reconnecting" ? "warning" : "success"} />
                {snapshot.wsState === "reconnecting" ? "Reconnecting..." : "Connected"}
              </Badge>
            </div>

            {snapshot.wsState === "reconnecting" && (
              <div className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
                Connection interrupted — reconnecting to LiveKit Cloud automatically...
              </div>
            )}

            {activeError && (
              <div className="mb-4" data-testid="demo-call-error">
                <ErrorBanner message={activeError} onDismiss={() => setUiError(null)} />
              </div>
            )}

            {autoplayBlocked && (
              <div className="mb-4 flex items-center justify-between rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
                <span>Click to enable audio playback in your browser.</span>
                <Button size="sm" variant="primary" onClick={() => void handleUnlockPlayback()}>
                  Enable Audio
                </Button>
              </div>
            )}

            {/* Video Grid */}
            <div className="mb-6 grid gap-3 sm:grid-cols-2">
              <div className="relative aspect-video overflow-hidden rounded-lg border border-white/10 bg-zinc-950">
                <video
                  ref={localVideoRef}
                  data-testid="demo-local-video"
                  autoPlay
                  muted
                  playsInline
                  className="h-full w-full object-cover"
                />
                {!snapshot.cameraEnabled && (
                  <div className="absolute inset-0 flex items-center justify-center text-xs text-zinc-500">
                    Camera Off (You)
                  </div>
                )}
                <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 text-[11px] text-white">
                  {snapshot.localDisplayName ?? (displayNameInput || "You")} (local camera)
                </span>
              </div>
              {snapshot.localScreenTrack && (
                <div className="relative aspect-video overflow-hidden rounded-lg border border-violet-500/40 bg-zinc-950">
                  <video
                    ref={localScreenRef}
                    data-testid="demo-local-screen"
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
                  data-testid={`demo-remote-video-${v.source}`}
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

            <div className="mb-6 grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs text-zinc-400">
                <span>Microphone Device</span>
                <select
                  value={selectedMicId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedMicId(id);
                    if (id) void engine.switchInputDevice(id);
                  }}
                  className="w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 text-xs text-zinc-100"
                >
                  {audioInputs.length === 0 ? (
                    <option value="">Default Microphone</option>
                  ) : (
                    audioInputs.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Microphone ${i + 1}`}
                      </option>
                    ))
                  )}
                </select>
              </label>
              <label className="block space-y-1 text-xs text-zinc-400">
                <span>Camera Device</span>
                <select
                  value={selectedCamId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedCamId(id);
                    if (id) void engine.switchVideoDevice(id);
                  }}
                  className="w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 text-xs text-zinc-100"
                >
                  {videoInputs.length === 0 ? (
                    <option value="">Default Camera</option>
                  ) : (
                    videoInputs.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Camera ${i + 1}`}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </div>

            <div className="mb-6 space-y-2.5" data-testid="demo-participants">
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-400">
                <Users className="h-3.5 w-3.5" />
                <span>Participants ({snapshot.participants.length})</span>
              </div>

              {snapshot.participants.map((p) => {
                const level = p.isLocal
                  ? audioLevels.local ?? 0
                  : audioLevels[p.participantId] ?? 0;
                const speaking = !p.muted && level > 0.05;

                return (
                  <div
                    key={p.participantId}
                    className="flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#0d0e13] px-4 py-3"
                  >
                    <div className="text-sm font-medium text-white">
                      {p.displayName} {p.isLocal && <Badge tone="accent">You</Badge>}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[11px] text-zinc-500">
                        {p.connectionQuality}
                      </span>
                      {p.muted ? (
                        <VolumeX className="h-4 w-4 text-amber-400" />
                      ) : (
                        <Volume2
                          className={`h-4 w-4 ${speaking ? "text-emerald-400" : "text-zinc-400"}`}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 border-t border-white/[0.07] pt-5">
              <Button
                data-testid="demo-mic-btn"
                variant={snapshot.isMuted ? "primary" : "secondary"}
                onClick={() => void engine.setMuted(!snapshot.isMuted)}
              >
                {snapshot.isMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                {snapshot.isMuted ? "Unmute Mic" : "Mute Mic"}
              </Button>

              <Button
                data-testid="demo-cam-btn"
                variant={snapshot.cameraEnabled ? "secondary" : "primary"}
                onClick={() => void handleToggleCamera()}
              >
                {snapshot.cameraEnabled ? (
                  <Video className="h-4 w-4" />
                ) : (
                  <VideoOff className="h-4 w-4" />
                )}
                {snapshot.cameraEnabled ? "Stop Camera" : "Start Camera"}
              </Button>

              <Button
                data-testid="demo-screen-btn"
                variant={snapshot.screenShareEnabled ? "primary" : "secondary"}
                onClick={() => void handleToggleScreenShare()}
              >
                {snapshot.screenShareEnabled ? (
                  <MonitorOff className="h-4 w-4" />
                ) : (
                  <Monitor className="h-4 w-4" />
                )}
                {snapshot.screenShareEnabled ? "Stop Share" : "Share Screen"}
              </Button>

              <Button
                data-testid="demo-leave-btn"
                variant="danger"
                onClick={() => void handleLeave()}
              >
                <PhoneOff className="h-4 w-4" />
                Leave Room
              </Button>
            </div>
          </Card>
        )}
      </main>

      <div className="sr-only" aria-hidden="true">
        {snapshot.remoteStreams.map((entry) => (
          <audio
            key={entry.participantId}
            autoPlay
            playsInline
            ref={(el) => {
              if (el) {
                audioRefs.current.set(entry.participantId, el);
                if (el.srcObject !== entry.stream) el.srcObject = entry.stream;
              } else {
                audioRefs.current.delete(entry.participantId);
              }
            }}
          />
        ))}
      </div>
    </div>
  );
}
