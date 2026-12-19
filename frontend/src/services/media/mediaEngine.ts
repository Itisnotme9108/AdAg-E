import {
  ConnectionQuality,
  ConnectionState as LkConnectionState,
  Room,
  RoomEvent,
  Track,
  type LocalTrack,
  type LocalTrackPublication,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication
} from "livekit-client";
import type {
  AgentLiveTranscriptEvent,
  AgentRuntimeStateEvent,
  AgentUsageEvent
} from "../../types/api";

export type EventSeverity = "info" | "success" | "warn" | "error";

export interface MediaEventLog {
  id: string;
  timestamp: string;
  event: string;
  severity: EventSeverity;
  message: string;
}

export interface EngineParticipant {
  participantId: string;
  externalUserId: string;
  displayName: string;
  muted: boolean;
  cameraEnabled: boolean;
  screenShareEnabled: boolean;
  isLocal: boolean;
  speakingVolume?: number;
  connectionQuality: string;
}

export interface RemoteMediaStreamEntry {
  participantId: string;
  displayName: string;
  kind: "audio" | "video";
  source: string;
  track: MediaStreamTrack;
  lkTrack?: RemoteTrack;
  muted: boolean;
  stream: MediaStream;
}

export interface MediaDiagnostics {
  wsState: "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
  mediaPhase:
    | "idle"
    | "connecting_ws"
    | "joining_room"
    | "negotiating_transports"
    | "connected_media_ready"
    | "audio_flowing"
    | "disconnected"
    | "error";
  connectionQuality: string;
  sendTransportState: string;
  recvTransportState: string;
  sendIceState: string;
  recvIceState: string;
  sendDtlsState: string;
  recvDtlsState: string;
  producerState: string;
  consumerCount: number;
  micPermission: "unknown" | "granted" | "denied" | "unavailable";
  cameraPermission: "unknown" | "granted" | "denied" | "unavailable";
  localTrackState: string;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
  rttMs: number | null;
  packetLossRatio: number | null;
  jitterMs: number | null;
  bitrateSentKbps: number | null;
  bitrateReceivedKbps: number | null;
}

export interface MediaConnectParams {
  providerUrl: string;
  roomId: string;
  token: string;
  autoEnableMic?: boolean;
  autoEnableCamera?: boolean;
  micDeviceId?: string;
  cameraDeviceId?: string;
}

export interface MediaEngineSnapshot {
  wsState: "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
  mediaPhase: MediaDiagnostics["mediaPhase"];
  roomId: string | null;
  providerUrl: string | null;
  localParticipantId: string | null;
  localDisplayName: string | null;
  participants: EngineParticipant[];
  remoteStreams: RemoteMediaStreamEntry[];
  remoteVideoStreams: RemoteMediaStreamEntry[];
  localTrack: MediaStreamTrack | null;
  localVideoTrack: MediaStreamTrack | null;
  localScreenTrack: MediaStreamTrack | null;
  localLkVideoTrack: LocalTrack | null;
  localLkScreenTrack: LocalTrack | null;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenShareEnabled: boolean;
  isMuted: boolean;
  cameraError: string | null;
  micError: string | null;
  errorMessage: string | null;
  events: MediaEventLog[];
  diagnostics: MediaDiagnostics;
  aiStates: Record<string, AgentRuntimeStateEvent>;
  aiTranscripts: AgentLiveTranscriptEvent[];
  aiUsage: Record<string, AgentUsageEvent>;
}

type Listener = (snapshot: MediaEngineSnapshot) => void;

function mapLkState(state: LkConnectionState): MediaEngineSnapshot["wsState"] {
  switch (state) {
    case LkConnectionState.Connected:
      return "connected";
    case LkConnectionState.Connecting:
      return "connecting";
    case LkConnectionState.Reconnecting:
    case LkConnectionState.SignalReconnecting:
      return "reconnecting";
    default:
      return "disconnected";
  }
}

function mapQuality(q: ConnectionQuality | undefined): string {
  switch (q) {
    case ConnectionQuality.Excellent:
      return "excellent";
    case ConnectionQuality.Good:
      return "good";
    case ConnectionQuality.Poor:
      return "poor";
    case ConnectionQuality.Lost:
      return "lost";
    default:
      return "unknown";
  }
}

function classifyMediaError(
  err: unknown,
  deviceKind: "camera" | "microphone"
): { permission: MediaDiagnostics["micPermission"]; message: string; isConstraintError: boolean } {
  const label = deviceKind === "camera" ? "Camera" : "Microphone";
  const name = err instanceof DOMException || err instanceof Error ? err.name : "";
  const raw = err instanceof Error ? err.message : String(err);

  if (name === "NotAllowedError" || name === "PermissionDeniedError" || /permission denied/i.test(raw)) {
    return {
      permission: "denied",
      message: `${label} permission denied. Allow ${deviceKind} access in your browser site settings and click ${
        deviceKind === "camera" ? "Turn On Camera" : "Unmute Mic"
      }.`,
      isConstraintError: false
    };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || /no .*found|requested device not found/i.test(raw)) {
    return {
      permission: "unavailable",
      message: `No ${deviceKind} device found. Connect a ${deviceKind} and try again.`,
      isConstraintError: true
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError" || /could not start|in use/i.test(raw)) {
    return {
      permission: "denied",
      message: `${label} is already in use by another application or could not start. Close other apps using it and retry.`,
      isConstraintError: false
    };
  }
  if (name === "OverconstrainedError") {
    return {
      permission: "unavailable",
      message: `Selected ${deviceKind} device is disconnected or unsupported. Falling back or pick another device.`,
      isConstraintError: true
    };
  }
  return {
    permission: "denied",
    message: raw || `${label} failed to start.`,
    isConstraintError: false
  };
}

export class MediaEngine {
  private room: Room | null = null;
  private listeners = new Set<Listener>();
  private eventSeq = 0;

  private wsState: MediaEngineSnapshot["wsState"] = "disconnected";
  private mediaPhase: MediaDiagnostics["mediaPhase"] = "idle";
  private roomId: string | null = null;
  private providerUrl: string | null = null;
  private errorMessage: string | null = null;
  private cameraError: string | null = null;
  private micError: string | null = null;
  private micPermission: MediaDiagnostics["micPermission"] = "unknown";
  private cameraPermission: MediaDiagnostics["cameraPermission"] = "unknown";
  private events: MediaEventLog[] = [];
  private remoteAudio = new Map<string, RemoteMediaStreamEntry>();
  private remoteVideo = new Map<string, RemoteMediaStreamEntry>();
  private localAudioTrack: MediaStreamTrack | null = null;
  private localVideoTrack: MediaStreamTrack | null = null;
  private localScreenTrack: MediaStreamTrack | null = null;
  private localLkVideoTrack: LocalTrack | null = null;
  private localLkScreenTrack: LocalTrack | null = null;
  private trackEndedCleanups = new Map<string, () => void>();

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private pushEvent(event: string, severity: EventSeverity, message: string): void {
    this.eventSeq += 1;
    const entry: MediaEventLog = {
      id: `ev_${this.eventSeq}_${Date.now()}`,
      timestamp: new Date().toISOString(),
      event,
      severity,
      message
    };
    this.events = [...this.events.slice(-199), entry];
    // Structured diagnostic log — never includes tokens, URLs, or secrets
    console.info(
      "[YourVideo:media]",
      JSON.stringify({ event, severity, message, roomId: this.roomId })
    );
  }

  private watchLocalTrackEnded(
    source: "microphone" | "camera" | "screen_share",
    mTrack: MediaStreamTrack | null
  ): void {
    const prev = this.trackEndedCleanups.get(source);
    prev?.();
    this.trackEndedCleanups.delete(source);
    if (!mTrack) return;
    const onEnded = () => {
      if (source === "camera") {
        this.localVideoTrack = null;
        this.localLkVideoTrack = null;
        this.cameraPermission = "unavailable";
        this.cameraError =
          "Camera disconnected or permission was revoked. Reconnect your camera and click Turn On Camera.";
        this.pushEvent("device.camera_ended", "warn", this.cameraError);
      } else if (source === "microphone") {
        this.localAudioTrack = null;
        this.micPermission = "unavailable";
        this.micError = "Microphone disconnected or permission was revoked.";
        this.pushEvent("device.mic_ended", "warn", this.micError);
      } else if (source === "screen_share") {
        this.localScreenTrack = null;
        this.localLkScreenTrack = null;
        this.pushEvent("device.screen_ended", "info", "Screen sharing ended.");
      }
      this.emit();
    };
    mTrack.addEventListener("ended", onEnded);
    this.trackEndedCleanups.set(source, () => mTrack.removeEventListener("ended", onEnded));
  }

  private registerRemoteTrack(
    track: RemoteTrack,
    pub: RemoteTrackPublication,
    p: RemoteParticipant
  ): void {
    const pid = p.sid || p.identity;
    const mTrack = track.mediaStreamTrack;
    if (!mTrack) return;
    const stream = new MediaStream([mTrack]);
    const isMuted = Boolean(pub.isMuted || track.isMuted);
    if (track.kind === Track.Kind.Audio) {
      this.remoteAudio.set(pid, {
        participantId: pid,
        displayName: p.name || p.identity,
        kind: "audio",
        source: String(pub.source),
        track: mTrack,
        lkTrack: track,
        muted: isMuted,
        stream
      });
      this.mediaPhase = "audio_flowing";
    } else if (track.kind === Track.Kind.Video) {
      const key = `${pid}:${pub.source}`;
      this.remoteVideo.set(key, {
        participantId: pid,
        displayName: p.name || p.identity,
        kind: "video",
        source: String(pub.source),
        track: mTrack,
        lkTrack: track,
        muted: isMuted,
        stream
      });
    }
    this.pushEvent(
      "track.subscribed",
      "success",
      `Subscribed to ${p.name || p.identity} (${track.kind}/${pub.source})`
    );
  }

  private syncExistingTracks(room: Room): void {
    for (const rp of room.remoteParticipants.values()) {
      for (const pub of rp.trackPublications.values()) {
        if (pub.isSubscribed && pub.track && (pub.track.kind === Track.Kind.Audio || pub.track.kind === Track.Kind.Video)) {
          this.registerRemoteTrack(pub.track as RemoteTrack, pub, rp);
        }
      }
    }
    const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (camPub?.track) {
      this.localLkVideoTrack = camPub.track as LocalTrack;
      this.localVideoTrack = camPub.track.mediaStreamTrack ?? null;
    }
    const screenPub = room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    if (screenPub?.track) {
      this.localLkScreenTrack = screenPub.track as LocalTrack;
      this.localScreenTrack = screenPub.track.mediaStreamTrack ?? null;
    }
    const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    if (micPub?.track) {
      this.localAudioTrack = micPub.track.mediaStreamTrack ?? null;
    }
  }

  public clearEvents(): void {
    this.events = [];
    this.emit();
  }

  private buildParticipants(): EngineParticipant[] {
    if (!this.room) return [];
    const mapOne = (p: Participant, isLocal: boolean): EngineParticipant => ({
      participantId: p.sid || p.identity,
      externalUserId: p.identity,
      displayName: p.name || p.identity,
      muted: !p.isMicrophoneEnabled,
      cameraEnabled: Boolean(p.isCameraEnabled),
      screenShareEnabled: Boolean(p.isScreenShareEnabled),
      isLocal,
      speakingVolume: p.isSpeaking ? -15 : -90,
      connectionQuality: mapQuality(p.connectionQuality)
    });
    const list: EngineParticipant[] = [mapOne(this.room.localParticipant, true)];
    for (const rp of this.room.remoteParticipants.values()) {
      list.push(mapOne(rp, false));
    }
    return list;
  }

  public getSnapshot(): MediaEngineSnapshot {
    const lp = this.room?.localParticipant;
    const connected = this.wsState === "connected";
    const quality = mapQuality(lp?.connectionQuality);
    const consumerCount = this.remoteAudio.size + this.remoteVideo.size;

    return {
      wsState: this.wsState,
      mediaPhase: this.mediaPhase,
      roomId: this.roomId,
      providerUrl: this.providerUrl,
      localParticipantId: lp ? lp.sid || lp.identity : null,
      localDisplayName: lp ? lp.name || lp.identity : null,
      participants: this.buildParticipants(),
      remoteStreams: Array.from(this.remoteAudio.values()),
      remoteVideoStreams: Array.from(this.remoteVideo.values()),
      localTrack: this.localAudioTrack,
      localVideoTrack: this.localVideoTrack,
      localScreenTrack: this.localScreenTrack,
      localLkVideoTrack: this.localLkVideoTrack,
      localLkScreenTrack: this.localLkScreenTrack,
      micEnabled: Boolean(lp?.isMicrophoneEnabled),
      cameraEnabled: Boolean(lp?.isCameraEnabled),
      screenShareEnabled: Boolean(lp?.isScreenShareEnabled),
      isMuted: !lp?.isMicrophoneEnabled,
      cameraError: this.cameraError,
      micError: this.micError,
      errorMessage: this.errorMessage,
      events: this.events,
      diagnostics: {
        wsState: this.wsState,
        mediaPhase: this.mediaPhase,
        connectionQuality: quality,
        sendTransportState: connected ? "livekit-managed" : "not_connected",
        recvTransportState: connected ? "livekit-managed" : "not_connected",
        sendIceState: connected ? "connected" : "new",
        recvIceState: connected ? "connected" : "new",
        sendDtlsState: connected ? "connected" : "new",
        recvDtlsState: connected ? "connected" : "new",
        producerState: lp?.isMicrophoneEnabled || lp?.isCameraEnabled ? "active" : "idle",
        consumerCount,
        micPermission: this.micPermission,
        cameraPermission: this.cameraPermission,
        localTrackState: this.localAudioTrack?.readyState ?? "none",
        bytesSent: 0,
        bytesReceived: 0,
        packetsSent: 0,
        packetsReceived: 0,
        rttMs: null,
        packetLossRatio: null,
        jitterMs: null,
        bitrateSentKbps: null,
        bitrateReceivedKbps: null
      },
      aiStates: {},
      aiTranscripts: [],
      aiUsage: {}
    };
  }

  public async probeMicrophonePermission(deviceId?: string): Promise<boolean> {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.micPermission = "unavailable";
      this.errorMessage = "Browser mediaDevices API is unavailable.";
      this.emit();
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        video: false
      });
      stream.getTracks().forEach((t) => t.stop());
      this.micPermission = "granted";
      this.pushEvent("device.mic_ready", "success", "Microphone permission granted.");
      this.emit();
      return true;
    } catch (err) {
      this.micPermission = "denied";
      this.errorMessage = err instanceof Error ? err.message : "Microphone permission denied";
      this.pushEvent("device.mic_denied", "error", this.errorMessage);
      this.emit();
      return false;
    }
  }

  public async connect(params: MediaConnectParams): Promise<void> {
    if (!params.providerUrl || !params.token) {
      throw new Error("Both LiveKit provider URL and participant token are required.");
    }
    if (params.providerUrl.startsWith("mock://")) {
      const msg =
        "Backend is running with MEDIA_PROVIDER=mock (simulated=true). Configure LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET for real WebRTC media.";
      this.errorMessage = msg;
      this.wsState = "error";
      this.mediaPhase = "error";
      this.pushEvent("provider.simulated", "warn", msg);
      this.emit();
      throw new Error(msg);
    }

    await this.leave();

    this.roomId = params.roomId;
    this.providerUrl = params.providerUrl;
    this.errorMessage = null;
    this.cameraError = null;
    this.micError = null;
    this.wsState = "connecting";
    this.mediaPhase = "connecting_ws";
    this.pushEvent("room.connecting", "info", `Connecting to LiveKit room (${params.roomId})...`);
    this.emit();

    const room = new Room({ adaptiveStream: true, dynacast: true });
    this.room = room;
    this.bindEvents(room);

    try {
      await room.connect(params.providerUrl, params.token, { autoSubscribe: true });
      if (this.room !== room) {
        await room.disconnect().catch(() => {});
        return;
      }
      this.wsState = "connected";
      this.mediaPhase = "connected_media_ready";
      this.syncExistingTracks(room);
      this.pushEvent("room.connected", "success", "Connected to LiveKit Cloud room.");
      this.emit();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to connect to LiveKit room";
      if (this.room === room) {
        this.room = null;
      }
      try {
        await room.disconnect();
      } catch {
        // Ignore teardown errors after failed connect
      }
      this.wsState = "error";
      this.mediaPhase = "error";
      this.errorMessage = msg;
      this.pushEvent("room.error", "error", msg);
      this.emit();
      throw err;
    }

    if (params.autoEnableMic && this.room === room) {
      try {
        await this.enableMicrophone(params.micDeviceId);
      } catch (err) {
        const info = classifyMediaError(err, "microphone");
        this.micPermission = info.permission;
        this.micError = info.message;
        this.pushEvent("device.mic_denied", "warn", info.message);
        this.emit();
      }
    }
    if (params.autoEnableCamera && this.room === room) {
      try {
        await this.enableCamera(params.cameraDeviceId);
      } catch (err) {
        const info = classifyMediaError(err, "camera");
        this.cameraPermission = info.permission;
        this.cameraError = info.message;
        this.pushEvent("device.camera_denied", "warn", info.message);
        this.emit();
      }
    }
  }

  private bindEvents(room: Room): void {
    room.on(RoomEvent.ConnectionStateChanged, (state: LkConnectionState) => {
      if (this.room !== room) return;
      this.wsState = mapLkState(state);
      this.pushEvent("connection.state", "info", `State changed to ${this.wsState}`);
      this.emit();
    });

    room.on(RoomEvent.Reconnecting, () => {
      if (this.room !== room) return;
      this.wsState = "reconnecting";
      this.pushEvent("connection.reconnecting", "warn", "Reconnecting to LiveKit...");
      this.emit();
    });

    room.on(RoomEvent.Reconnected, () => {
      if (this.room !== room) return;
      this.wsState = "connected";
      this.syncExistingTracks(room);
      this.pushEvent("connection.reconnected", "success", "Reconnected to LiveKit.");
      this.emit();
    });

    room.on(RoomEvent.Disconnected, (reason?: unknown) => {
      if (this.room !== room) return;
      this.cleanupTracks();
      this.room = null;
      this.wsState = "disconnected";
      this.mediaPhase = "disconnected";
      this.pushEvent("room.disconnected", "info", `Disconnected (${String(reason ?? "closed")})`);
      this.emit();
    });

    room.on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
      if (this.room !== room) return;
      this.pushEvent("participant.joined", "info", `${p.name || p.identity} joined.`);
      this.emit();
    });

    room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (this.room !== room) return;
      const pid = p.sid || p.identity;
      const aud = this.remoteAudio.get(pid);
      aud?.lkTrack?.detach();
      this.remoteAudio.delete(pid);
      for (const [key, entry] of this.remoteVideo.entries()) {
        if (entry.participantId === pid) {
          entry.lkTrack?.detach();
          this.remoteVideo.delete(key);
        }
      }
      this.pushEvent("participant.left", "info", `${p.name || p.identity} left.`);
      this.emit();
    });

    room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (this.room !== room) return;
        this.registerRemoteTrack(track, pub, p);
        this.emit();
      }
    );

    room.on(
      RoomEvent.TrackUnsubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (this.room !== room) return;
        const pid = p.sid || p.identity;
        if (track.kind === Track.Kind.Audio) {
          this.remoteAudio.delete(pid);
        } else if (track.kind === Track.Kind.Video) {
          this.remoteVideo.delete(`${pid}:${pub.source}`);
        }
        track.detach();
        this.pushEvent(
          "track.unsubscribed",
          "info",
          `Unsubscribed from ${p.name || p.identity} (${track.kind}/${pub.source})`
        );
        this.emit();
      }
    );

    room.on(RoomEvent.LocalTrackPublished, (pub: LocalTrackPublication) => {
      if (this.room !== room) return;
      const mTrack = pub.track?.mediaStreamTrack ?? null;
      if (pub.source === Track.Source.Microphone) {
        this.localAudioTrack = mTrack;
        this.micPermission = "granted";
        this.micError = null;
        this.mediaPhase = "audio_flowing";
        this.watchLocalTrackEnded("microphone", mTrack);
      } else if (pub.source === Track.Source.Camera) {
        this.localLkVideoTrack = (pub.track as LocalTrack) ?? null;
        this.localVideoTrack = mTrack;
        this.cameraPermission = "granted";
        this.cameraError = null;
        this.watchLocalTrackEnded("camera", mTrack);
      } else if (pub.source === Track.Source.ScreenShare) {
        this.localLkScreenTrack = (pub.track as LocalTrack) ?? null;
        this.localScreenTrack = mTrack;
        this.watchLocalTrackEnded("screen_share", mTrack);
      }
      this.pushEvent("local_track.published", "success", `Published ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
      if (this.room !== room) return;
      if (pub.source === Track.Source.Microphone) {
        this.localAudioTrack = null;
        this.watchLocalTrackEnded("microphone", null);
      } else if (pub.source === Track.Source.Camera) {
        this.localLkVideoTrack = null;
        this.localVideoTrack = null;
        this.watchLocalTrackEnded("camera", null);
      } else if (pub.source === Track.Source.ScreenShare) {
        this.localLkScreenTrack = null;
        this.localScreenTrack = null;
        this.watchLocalTrackEnded("screen_share", null);
      }
      this.pushEvent("local_track.unpublished", "info", `Unpublished ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.TrackMuted, (pub, participant) => {
      if (this.room !== room) return;
      const pid = participant.sid || participant.identity;
      const key = `${pid}:${pub.source}`;
      const vid = this.remoteVideo.get(key);
      if (vid) this.remoteVideo.set(key, { ...vid, muted: true });
      const aud = this.remoteAudio.get(pid);
      if (aud && pub.source === Track.Source.Microphone) {
        this.remoteAudio.set(pid, { ...aud, muted: true });
      }
      this.pushEvent("track.muted", "info", `${participant.name || participant.identity} muted ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.TrackUnmuted, (pub, participant) => {
      if (this.room !== room) return;
      const pid = participant.sid || participant.identity;
      const key = `${pid}:${pub.source}`;
      const vid = this.remoteVideo.get(key);
      if (vid) this.remoteVideo.set(key, { ...vid, muted: false });
      const aud = this.remoteAudio.get(pid);
      if (aud && pub.source === Track.Source.Microphone) {
        this.remoteAudio.set(pid, { ...aud, muted: false });
      }
      this.pushEvent("track.unmuted", "info", `${participant.name || participant.identity} unmuted ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.ActiveSpeakersChanged, () => {
      if (this.room !== room) return;
      this.emit();
    });
    room.on(RoomEvent.ConnectionQualityChanged, () => {
      if (this.room !== room) return;
      this.emit();
    });
    room.on(RoomEvent.MediaDevicesError, (err: Error) => {
      if (this.room !== room) return;
      this.errorMessage = err.message;
      this.pushEvent("device.error", "error", err.message);
      this.emit();
    });
  }

  public async enableMicrophone(deviceId?: string): Promise<void> {
    if (!this.room) return;
    this.pushEvent("device.mic_requesting", "info", "Requesting microphone capture...");
    try {
      await this.room.localParticipant.setMicrophoneEnabled(
        true,
        deviceId ? { deviceId } : undefined
      );
    } catch (err) {
      const info = classifyMediaError(err, "microphone");
      if (deviceId && info.isConstraintError) {
        await this.room.localParticipant.setMicrophoneEnabled(true);
      } else {
        this.micPermission = info.permission;
        this.micError = info.message;
        this.emit();
        throw new Error(info.message);
      }
    }
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.Microphone);
    this.localAudioTrack = pub?.track?.mediaStreamTrack ?? this.localAudioTrack;
    this.watchLocalTrackEnded("microphone", this.localAudioTrack);
    this.micPermission = "granted";
    this.micError = null;
    this.emit();
  }

  public async disableMicrophone(): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setMicrophoneEnabled(false);
    this.localAudioTrack = null;
    this.watchLocalTrackEnded("microphone", null);
    this.emit();
  }

  public async setMuted(muted: boolean): Promise<void> {
    if (muted) {
      await this.disableMicrophone();
    } else {
      await this.enableMicrophone();
    }
  }

  public async enableCamera(deviceId?: string): Promise<void> {
    if (!this.room) return;
    this.pushEvent("device.camera_requesting", "info", "Requesting camera capture...");
    try {
      await this.room.localParticipant.setCameraEnabled(
        true,
        deviceId ? { deviceId } : undefined
      );
    } catch (err) {
      const info = classifyMediaError(err, "camera");
      if (deviceId && info.isConstraintError) {
        this.pushEvent("device.camera_retry", "warn", "Retrying camera with default device...");
        try {
          await this.room.localParticipant.setCameraEnabled(true);
        } catch (retryErr) {
          const retryInfo = classifyMediaError(retryErr, "camera");
          this.cameraPermission = retryInfo.permission;
          this.cameraError = retryInfo.message;
          this.emit();
          throw new Error(retryInfo.message);
        }
      } else {
        this.cameraPermission = info.permission;
        this.cameraError = info.message;
        this.emit();
        throw new Error(info.message);
      }
    }
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.Camera);
    this.localLkVideoTrack = (pub?.track as LocalTrack) ?? this.localLkVideoTrack;
    this.localVideoTrack = pub?.track?.mediaStreamTrack ?? this.localVideoTrack;
    this.watchLocalTrackEnded("camera", this.localVideoTrack);
    this.cameraPermission = "granted";
    this.cameraError = null;
    this.emit();
  }

  public async disableCamera(): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setCameraEnabled(false);
    this.localLkVideoTrack = null;
    this.localVideoTrack = null;
    this.watchLocalTrackEnded("camera", null);
    this.emit();
  }

  public async setCameraEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    if (enabled) {
      await this.enableCamera(deviceId);
    } else {
      await this.disableCamera();
    }
  }

  public async setScreenShareEnabled(enabled: boolean): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setScreenShareEnabled(enabled);
    if (!enabled) {
      this.localLkScreenTrack = null;
      this.localScreenTrack = null;
      this.watchLocalTrackEnded("screen_share", null);
    } else {
      const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
      this.localLkScreenTrack = (pub?.track as LocalTrack) ?? this.localLkScreenTrack;
      this.localScreenTrack = pub?.track?.mediaStreamTrack ?? this.localScreenTrack;
      this.watchLocalTrackEnded("screen_share", this.localScreenTrack);
    }
    this.emit();
  }

  public async switchInputDevice(deviceId: string): Promise<void> {
    if (!this.room) return;
    await this.room.switchActiveDevice("audioinput", deviceId);
  }

  public async switchVideoDevice(deviceId: string): Promise<void> {
    if (!this.room) return;
    await this.room.switchActiveDevice("videoinput", deviceId);
  }

  private cleanupTracks(): void {
    for (const stop of this.trackEndedCleanups.values()) stop();
    this.trackEndedCleanups.clear();
    for (const entry of this.remoteAudio.values()) entry.lkTrack?.detach();
    for (const entry of this.remoteVideo.values()) entry.lkTrack?.detach();
    this.remoteAudio.clear();
    this.remoteVideo.clear();
    this.localLkVideoTrack?.detach();
    this.localLkScreenTrack?.detach();
    this.localLkVideoTrack = null;
    this.localLkScreenTrack = null;
    this.localAudioTrack = null;
    this.localVideoTrack = null;
    this.localScreenTrack = null;
  }

  public async leave(): Promise<void> {
    const room = this.room;
    this.room = null;
    this.cleanupTracks();
    this.roomId = null;
    this.providerUrl = null;
    this.cameraError = null;
    this.micError = null;
    if (room) {
      try {
        await room.disconnect();
      } catch {
        // Ignore teardown errors
      }
    }
    this.wsState = "disconnected";
    this.mediaPhase = "disconnected";
    this.emit();
  }
}
