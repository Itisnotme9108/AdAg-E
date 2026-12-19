import {
  CheckCircle2,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  ShieldCheck,
  Users,
  Volume2,
  VolumeX
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { Badge, Button, Card, ErrorBanner, Input, StatusDot } from "../../components/ui/Primitives";
import { ENV } from "../../config/env";
import { attachAudioLevelMonitor } from "../../services/mediasoup/audioMonitor";
import { VoiceEngine, type VoiceEngineSnapshot } from "../../services/mediasoup/voiceEngine";
import { decodeInviteCode, parseJwtClaims } from "../../utils/format";

export function ClientDemoPage() {
  const [searchParams] = useSearchParams();
  const engineRef = useRef<VoiceEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new VoiceEngine();
  }
  const engine = engineRef.current;

  const [snapshot, setSnapshot] = useState<VoiceEngineSnapshot>(() => engine.getSnapshot());
  const [audioLevels, setAudioLevels] = useState<Record<string, number>>({});
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const initialRoomId = searchParams.get("roomId") ?? "";
  const initialToken = searchParams.get("token") ?? "";
  const initialClaims = initialToken ? parseJwtClaims(initialToken) : null;

  const [roomOrInviteInput, setRoomOrInviteInput] = useState(initialRoomId);
  const [tokenInput, setTokenInput] = useState(initialToken);
  const [displayNameInput, setDisplayNameInput] = useState(
    initialClaims?.display_name ?? ""
  );
  const [joining, setJoining] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  const audioRefs = useRef<Map<string, HTMLAudioElement>>(new Map());
  const monitorCleanupsRef = useRef<Map<string, () => void>>(new Map());

  useEffect(() => {
    const unsub = engine.subscribe((next) => setSnapshot(next));
    return () => {
      unsub();
      for (const stop of monitorCleanupsRef.current.values()) {
        stop();
      }
      monitorCleanupsRef.current.clear();
      void engine.leave();
    };
  }, [engine]);

  // Monitor local microphone audio level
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

  // Monitor remote audio tracks and play via HTMLAudioElement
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
        if (el.srcObject !== entry.stream) {
          el.srcObject = entry.stream;
        }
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
      const claims = parseJwtClaims(decoded.token);
      if (claims?.display_name && !displayNameInput) {
        setDisplayNameInput(claims.display_name);
      }
    }
  };

  const handleCheckMic = useCallback(async () => {
    setUiError(null);
    await engine.probeMicrophonePermission();
  }, [engine]);

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    setUiError(null);

    let resolvedRoomId = roomOrInviteInput.trim();
    let resolvedToken = tokenInput.trim();

    const maybeInvite = decodeInviteCode(resolvedRoomId);
    if (maybeInvite) {
      resolvedRoomId = maybeInvite.roomId;
      resolvedToken = maybeInvite.token;
    }

    if (!resolvedRoomId) {
      setUiError("Please enter a Room ID or Invitation Code.");
      return;
    }
    if (!resolvedToken) {
      setUiError(
        "A signed room invitation token is required to join. Ask the room host for a Client Demo invitation link or code."
      );
      return;
    }

    setJoining(true);
    try {
      await engine.connect({
        signalingUrl: ENV.mediaWsUrl,
        roomId: resolvedRoomId,
        token: resolvedToken,
        iceServers: [{ urls: ["stun:127.0.0.1:3478"] }],
        autoEnableMic: true
      });
    } catch (err) {
      setUiError(err instanceof Error ? err.message : "Unable to join voice call.");
    } finally {
      setJoining(false);
    }
  };

  const handleLeave = async () => {
    await engine.leave();
    setAutoplayBlocked(false);
  };

  const handleUnlockPlayback = async () => {
    for (const el of audioRefs.current.values()) {
      await el.play();
    }
    setAutoplayBlocked(false);
  };

  const inCall =
    snapshot.wsState === "connected" &&
    snapshot.mediaPhase !== "disconnected" &&
    snapshot.mediaPhase !== "idle";

  const micStatus = snapshot.diagnostics.micPermission;
  const activeError = uiError ?? snapshot.errorMessage;

  const callBadge =
    snapshot.mediaPhase === "audio_flowing"
      ? { label: "Voice Connected", tone: "success" as const }
      : snapshot.mediaPhase === "connected_media_ready"
        ? { label: "Media Ready", tone: "success" as const }
        : snapshot.mediaPhase === "negotiating_transports" ||
            snapshot.mediaPhase === "joining_room" ||
            snapshot.mediaPhase === "connecting_ws"
          ? { label: "Connecting Audio...", tone: "warning" as const }
          : { label: "Disconnected", tone: "neutral" as const };

  return (
    <div className="flex min-h-screen flex-col bg-[#09090b] text-[#f4f4f6]">
      {/* Clean Minimal Customer Header */}
      <header className="border-b border-white/[0.07] bg-[#0c0d11]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between px-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md border border-violet-500/40 bg-violet-600/20 text-violet-300">
              <Radio className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">YourVoice</span>
          </div>

          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>Encrypted Real-Time Audio</span>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-4 py-10">
        {!inCall ? (
          <Card className="p-6 sm:p-8">
            <div className="mb-6">
              <Badge tone="accent" className="mb-3">
                Live Voice Experience
              </Badge>
              <h1 className="text-xl font-semibold tracking-tight text-white">
                Join a Real-Time Voice Room
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                YourVoice delivers low-latency Opus audio rooms powered by WebRTC SFU
                infrastructure. Enter your invitation code or room credentials below to test a
                live call.
              </p>
            </div>

            {activeError && (
              <div className="mb-5" data-testid="demo-error">
                <ErrorBanner message={activeError} onDismiss={() => setUiError(null)} />
              </div>
            )}

            <form onSubmit={(e) => void handleJoin(e)} className="space-y-4">
              <Input
                label="Room ID or Invitation Code"
                data-testid="demo-room-input"
                placeholder="Paste yv_inv_... code or Room ID"
                value={roomOrInviteInput}
                onChange={(e) => handleRoomOrInviteChange(e.target.value)}
                required
              />

              {!decodeInviteCode(roomOrInviteInput) && (
                <Input
                  label="Room Access Token"
                  data-testid="demo-token-input"
                  type="password"
                  placeholder="Provided in your room invitation link"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  required
                />
              )}

              <Input
                label="Display Name"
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
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleCheckMic()}
                >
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
                Join Voice Call
              </Button>
            </form>
          </Card>
        ) : (
          <Card className="p-6 sm:p-8">
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
              <div>
                <h1 className="text-lg font-semibold text-white">Active Voice Call</h1>
                <p className="mt-0.5 text-xs text-zinc-400">
                  Signed in as{" "}
                  <span className="font-medium text-zinc-200">
                    {snapshot.localDisplayName ?? (displayNameInput || "Guest")}
                  </span>
                </p>
              </div>
              <Badge tone={callBadge.tone} data-testid="demo-call-status">
                <StatusDot tone={callBadge.tone === "neutral" ? "neutral" : callBadge.tone} />
                {callBadge.label}
              </Badge>
            </div>

            {activeError && (
              <div className="mb-4">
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

            <div className="mb-6 space-y-2.5" data-testid="demo-participants">
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-400">
                <Users className="h-3.5 w-3.5" />
                <span>Participants ({snapshot.participants.length})</span>
              </div>

              {snapshot.participants.map((p) => {
                const level = p.isLocal
                  ? audioLevels.local ?? 0
                  : audioLevels[p.participantId] ?? 0;
                const speaking =
                  !p.muted &&
                  (level > 0.05 || (p.speakingVolume !== undefined && p.speakingVolume > -55));

                return (
                  <div
                    key={p.participantId}
                    data-testid={`demo-participant-${p.externalUserId}`}
                    className={`flex items-center justify-between rounded-lg border px-4 py-3 transition-colors ${
                      speaking
                        ? "border-emerald-500/40 bg-emerald-500/5"
                        : "border-white/[0.08] bg-[#0d0e13]"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className={`flex h-9 w-9 items-center justify-center rounded-full border text-xs font-semibold ${
                          speaking
                            ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                            : "border-white/10 bg-zinc-900 text-zinc-300"
                        }`}
                      >
                        {p.displayName.slice(0, 2).toUpperCase()}
                      </div>
                      <div>
                        <div className="flex items-center gap-2 text-sm font-medium text-white">
                          <span>{p.displayName}</span>
                          {p.isLocal && <Badge tone="accent">You</Badge>}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {p.muted ? "Microphone muted" : speaking ? "Speaking" : "Connected"}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <div className="h-2 w-20 overflow-hidden rounded-full bg-zinc-800">
                        <div
                          className="h-full bg-emerald-400 transition-all duration-100"
                          style={{
                            width: `${Math.round((p.muted ? 0 : Math.min(1, level)) * 100)}%`
                          }}
                        />
                      </div>
                      {p.muted ? (
                        <VolumeX className="h-4 w-4 text-amber-400" />
                      ) : (
                        <Volume2 className="h-4 w-4 text-emerald-400" />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 border-t border-white/[0.07] pt-5">
              <Button
                variant={snapshot.isMuted ? "primary" : "secondary"}
                data-testid="demo-mute-btn"
                onClick={() => void engine.setMuted(!snapshot.isMuted)}
              >
                {snapshot.isMuted ? (
                  <>
                    <MicOff className="h-4 w-4" />
                    Unmute Microphone
                  </>
                ) : (
                  <>
                    <Mic className="h-4 w-4" />
                    Mute Microphone
                  </>
                )}
              </Button>

              {!snapshot.micEnabled && (
                <Button variant="secondary" onClick={() => void engine.enableMicrophone()}>
                  Enable Microphone
                </Button>
              )}

              <Button
                variant="danger"
                data-testid="demo-leave-btn"
                onClick={() => void handleLeave()}
              >
                <PhoneOff className="h-4 w-4" />
                Leave Call
              </Button>
            </div>
          </Card>
        )}
      </main>

      {/* Remote Audio Playback Elements */}
      <div className="sr-only" aria-hidden="true">
        {snapshot.remoteStreams.map((entry) => (
          <audio
            key={entry.participantId}
            data-testid={`demo-remote-audio-${entry.participantId}`}
            autoPlay
            playsInline
            ref={(el) => {
              if (el) {
                audioRefs.current.set(entry.participantId, el);
                if (el.srcObject !== entry.stream) {
                  el.srcObject = entry.stream;
                }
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
