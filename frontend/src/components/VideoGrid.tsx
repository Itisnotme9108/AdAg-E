import { Mic, MicOff, Monitor, VideoOff } from "lucide-react";
import { useEffect, useRef } from "react";
import type { LocalTrack, RemoteTrack } from "livekit-client";
import type { EngineParticipant, RemoteMediaStreamEntry } from "../services/media/mediaEngine";

type AttachableTrack = LocalTrack | RemoteTrack;

function AttachedVideo({
  lkTrack,
  mediaTrack,
  stream,
  muted,
  objectFit,
  testId
}: {
  lkTrack?: AttachableTrack | null;
  mediaTrack?: MediaStreamTrack | null;
  stream?: MediaStream | null;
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

    if (lkTrack && typeof lkTrack.attach === "function") {
      lkTrack.attach(el);
      void el.play().catch(() => {});
      return () => {
        try {
          lkTrack.detach(el);
        } catch {
          el.srcObject = null;
        }
      };
    }

    if (stream) {
      el.srcObject = stream;
      void el.play().catch(() => {});
      return () => {
        if (el.srcObject === stream) el.srcObject = null;
      };
    }

    if (mediaTrack) {
      const created = new MediaStream([mediaTrack]);
      el.srcObject = created;
      void el.play().catch(() => {});
      return () => {
        if (el.srcObject === created) el.srcObject = null;
      };
    }

    el.srcObject = null;
    return undefined;
  }, [lkTrack, mediaTrack, stream, muted]);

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

export interface VideoGridProps {
  participants: EngineParticipant[];
  localVideoTrack: MediaStreamTrack | null;
  localLkVideoTrack?: LocalTrack | null;
  localScreenTrack: MediaStreamTrack | null;
  localLkScreenTrack?: LocalTrack | null;
  remoteVideoStreams: RemoteMediaStreamEntry[];
  localDisplayNameFallback: string;
  cameraEnabled: boolean;
  testIdPrefix: string;
}

export function VideoGrid({
  participants,
  localVideoTrack,
  localLkVideoTrack,
  localScreenTrack,
  localLkScreenTrack,
  remoteVideoStreams,
  localDisplayNameFallback,
  cameraEnabled,
  testIdPrefix
}: VideoGridProps) {
  const localParticipant = participants.find((p) => p.isLocal) ?? null;
  const remoteParticipants = participants.filter((p) => !p.isLocal);

  const remoteCameraByPid = new Map<string, RemoteMediaStreamEntry>();
  const remoteScreens: RemoteMediaStreamEntry[] = [];
  for (const entry of remoteVideoStreams) {
    if (entry.source === "screen_share") {
      remoteScreens.push(entry);
    } else if (entry.source === "camera") {
      remoteCameraByPid.set(entry.participantId, entry);
    }
  }

  const totalCameraTiles = 1 + remoteParticipants.length;

  return (
    <div className="space-y-4">
      {(localScreenTrack || remoteScreens.length > 0) && (
        <div
          className={`grid gap-3 ${
            (localScreenTrack ? 1 : 0) + remoteScreens.length > 1
              ? "grid-cols-1 lg:grid-cols-2"
              : "grid-cols-1"
          }`}
        >
          {localScreenTrack && (
            <div className="relative aspect-video overflow-hidden rounded-lg border border-violet-500/40 bg-zinc-950">
              <AttachedVideo
                lkTrack={localLkScreenTrack}
                mediaTrack={localScreenTrack}
                muted
                objectFit="contain"
                testId={`${testIdPrefix}-local-screen`}
              />
              <span className="absolute bottom-2 left-2 inline-flex items-center gap-1.5 rounded bg-black/75 px-2 py-0.5 text-[11px] text-violet-200">
                <Monitor className="h-3 w-3" />
                Your screen share
              </span>
            </div>
          )}
          {remoteScreens.map((screen) => (
            <div
              key={`${screen.participantId}:screen_share`}
              data-testid={`${testIdPrefix}-remote-video-screen_share`}
              className="relative aspect-video overflow-hidden rounded-lg border border-violet-500/30 bg-zinc-950"
            >
              <AttachedVideo
                lkTrack={screen.lkTrack}
                mediaTrack={screen.track}
                stream={screen.stream}
                muted={false}
                objectFit="contain"
              />
              <span className="absolute bottom-2 left-2 inline-flex items-center gap-1.5 rounded bg-black/75 px-2 py-0.5 text-[11px] text-white">
                <Monitor className="h-3 w-3 text-violet-300" />
                {screen.displayName} (screen_share)
              </span>
            </div>
          ))}
        </div>
      )}

      <div
        data-testid={`${testIdPrefix}-video-grid`}
        className={`grid gap-3 ${getGridClass(totalCameraTiles)}`}
      >
        {/* Local Participant Tile */}
        <div
          data-testid={`${testIdPrefix}-tile-local`}
          className="relative aspect-video overflow-hidden rounded-lg border border-violet-500/30 bg-zinc-950"
        >
          {cameraEnabled && (localVideoTrack || localLkVideoTrack) ? (
            <AttachedVideo
              lkTrack={localLkVideoTrack}
              mediaTrack={localVideoTrack}
              muted
              objectFit="cover"
              testId={`${testIdPrefix}-local-video`}
            />
          ) : (
            <div
              data-testid={`${testIdPrefix}-camera-off-local`}
              className="flex h-full w-full flex-col items-center justify-center gap-2 bg-zinc-950 text-zinc-400"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full border border-white/10 bg-zinc-900 text-sm font-semibold text-zinc-200">
                {getInitials(localParticipant?.displayName ?? localDisplayNameFallback)}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                <VideoOff className="h-3.5 w-3.5" />
                <span>Camera Off (You)</span>
              </div>
            </div>
          )}

          <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2">
            <span className="truncate rounded bg-black/75 px-2 py-0.5 text-[11px] text-white">
              {localParticipant?.displayName ?? localDisplayNameFallback} (You)
            </span>
            <span
              className={`inline-flex items-center rounded p-1 ${
                localParticipant?.muted !== false
                  ? "bg-amber-500/20 text-amber-300"
                  : "bg-emerald-500/20 text-emerald-300"
              }`}
              title={localParticipant?.muted !== false ? "Microphone muted" : "Microphone live"}
            >
              {localParticipant?.muted !== false ? (
                <MicOff className="h-3 w-3" />
              ) : (
                <Mic className="h-3 w-3" />
              )}
            </span>
          </div>
        </div>

        {/* Remote Participant Tiles — 1:1 synced with connected remote participants */}
        {remoteParticipants.map((p) => {
          const cam = remoteCameraByPid.get(p.participantId);
          const hasLiveCamera = Boolean(
            cam && p.cameraEnabled && !cam.muted && cam.track.readyState === "live"
          );

          return (
            <div
              key={p.participantId}
              data-testid={
                hasLiveCamera
                  ? `${testIdPrefix}-remote-video-camera`
                  : `${testIdPrefix}-tile-remote-${p.externalUserId}`
              }
              data-participant-id={p.externalUserId}
              className="relative aspect-video overflow-hidden rounded-lg border border-white/10 bg-zinc-950"
            >
              {hasLiveCamera && cam ? (
                <AttachedVideo
                  lkTrack={cam.lkTrack}
                  mediaTrack={cam.track}
                  stream={cam.stream}
                  muted={false}
                  objectFit="cover"
                  testId={`${testIdPrefix}-remote-video-el-${p.externalUserId}`}
                />
              ) : (
                <div
                  data-testid={`${testIdPrefix}-camera-off-${p.externalUserId}`}
                  className="flex h-full w-full flex-col items-center justify-center gap-2 bg-zinc-950 text-zinc-400"
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded-full border border-white/10 bg-zinc-900 text-sm font-semibold text-zinc-200">
                    {getInitials(p.displayName)}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                    <VideoOff className="h-3.5 w-3.5" />
                    <span>Camera Off</span>
                  </div>
                </div>
              )}

              <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2">
                <span className="truncate rounded bg-black/75 px-2 py-0.5 text-[11px] text-white">
                  {p.displayName}
                </span>
                <div className="flex items-center gap-1.5">
                  {p.connectionQuality !== "unknown" && (
                    <span className="rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      {p.connectionQuality}
                    </span>
                  )}
                  <span
                    className={`inline-flex items-center rounded p-1 ${
                      p.muted
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-emerald-500/20 text-emerald-300"
                    }`}
                    title={p.muted ? "Microphone muted" : "Microphone live"}
                  >
                    {p.muted ? <MicOff className="h-3 w-3" /> : <Mic className="h-3 w-3" />}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
