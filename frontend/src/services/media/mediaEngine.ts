import {
  ConnectionQuality,
  ConnectionState as LkConnectionState,
  Room,
  RoomEvent,
  Track,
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
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenShareEnabled: boolean;
  isMuted: boolean;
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

export class MediaEngine {
  private room: Room | null = null;
  private listeners = new Set<Listener>();
  private eventSeq = 0;

  private wsState: MediaEngineSnapshot["wsState"] = "disconnected";
  private mediaPhase: MediaDiagnostics["mediaPhase"] = "idle";
  private roomId: string | null = null;
  private providerUrl: string | null = null;
  private errorMessage: string | null = null;
  private micPermission: MediaDiagnostics["micPermission"] = "unknown";
  private cameraPermission: MediaDiagnostics["cameraPermission"] = "unknown";
  private events: MediaEventLog[] = [];
  private remoteAudio = new Map<string, RemoteMediaStreamEntry>();
  private remoteVideo = new Map<string, RemoteMediaStreamEntry>();
  private localAudioTrack: MediaStreamTrack | null = null;
  private localVideoTrack: MediaStreamTrack | null = null;
  private localScreenTrack: MediaStreamTrack | null = null;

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
      micEnabled: Boolean(lp?.isMicrophoneEnabled),
      cameraEnabled: Boolean(lp?.isCameraEnabled),
      screenShareEnabled: Boolean(lp?.isScreenShareEnabled),
      isMuted: !lp?.isMicrophoneEnabled,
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
    this.wsState = "connecting";
    this.mediaPhase = "connecting_ws";
    this.pushEvent("room.connecting", "info", `Connecting to LiveKit room (${params.roomId})...`);
    this.emit();

    const room = new Room({ adaptiveStream: true, dynacast: true });
    this.room = room;
    this.bindEvents(room);

    try {
      await room.connect(params.providerUrl, params.token, { autoSubscribe: true });
      this.wsState = "connected";
      this.mediaPhase = "connected_media_ready";
      this.pushEvent("room.connected", "success", "Connected to LiveKit Cloud room.");
      this.emit();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to connect to LiveKit room";
      this.room = null;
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

    if (params.autoEnableMic) {
      try {
        await this.enableMicrophone(params.micDeviceId);
      } catch (err) {
        this.micPermission = "denied";
        this.errorMessage = err instanceof Error ? err.message : "Microphone permission denied";
        this.pushEvent("device.mic_denied", "warn", this.errorMessage);
        this.emit();
      }
    }
    if (params.autoEnableCamera) {
      try {
        await this.enableCamera(params.cameraDeviceId);
      } catch (err) {
        this.cameraPermission = "denied";
        this.errorMessage = err instanceof Error ? err.message : "Camera permission denied";
        this.pushEvent("device.camera_denied", "warn", this.errorMessage);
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
      this.wsState = "reconnecting";
      this.pushEvent("connection.reconnecting", "warn", "Reconnecting to LiveKit...");
      this.emit();
    });

    room.on(RoomEvent.Reconnected, () => {
      this.wsState = "connected";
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
      this.pushEvent("participant.joined", "info", `${p.name || p.identity} joined.`);
      this.emit();
    });

    room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      const pid = p.sid || p.identity;
      this.remoteAudio.delete(pid);
      for (const [key, entry] of this.remoteVideo.entries()) {
        if (entry.participantId === pid) {
          this.remoteVideo.delete(key);
        }
      }
      this.pushEvent("participant.left", "info", `${p.name || p.identity} left.`);
      this.emit();
    });

    room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
        const pid = p.sid || p.identity;
        const mTrack = track.mediaStreamTrack;
        if (!mTrack) return;
        const stream = new MediaStream([mTrack]);
        if (track.kind === Track.Kind.Audio) {
          this.remoteAudio.set(pid, {
            participantId: pid,
            displayName: p.name || p.identity,
            kind: "audio",
            source: String(pub.source),
            track: mTrack,
            stream
          });
          this.mediaPhase = "audio_flowing";
        } else if (track.kind === Track.Kind.Video) {
          this.remoteVideo.set(`${pid}:${pub.source}`, {
            participantId: pid,
            displayName: p.name || p.identity,
            kind: "video",
            source: String(pub.source),
            track: mTrack,
            stream
          });
        }
        this.pushEvent(
          "track.subscribed",
          "success",
          `Subscribed to ${p.name || p.identity} (${track.kind}/${pub.source})`
        );
        this.emit();
      }
    );

    room.on(
      RoomEvent.TrackUnsubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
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
      const mTrack = pub.track?.mediaStreamTrack ?? null;
      if (pub.source === Track.Source.Microphone) {
        this.localAudioTrack = mTrack;
        this.micPermission = "granted";
        this.mediaPhase = "audio_flowing";
      } else if (pub.source === Track.Source.Camera) {
        this.localVideoTrack = mTrack;
        this.cameraPermission = "granted";
      } else if (pub.source === Track.Source.ScreenShare) {
        this.localScreenTrack = mTrack;
      }
      this.pushEvent("local_track.published", "success", `Published ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
      if (pub.source === Track.Source.Microphone) {
        this.localAudioTrack = null;
      } else if (pub.source === Track.Source.Camera) {
        this.localVideoTrack = null;
      } else if (pub.source === Track.Source.ScreenShare) {
        this.localScreenTrack = null;
      }
      this.pushEvent("local_track.unpublished", "info", `Unpublished ${pub.source}`);
      this.emit();
    });

    room.on(RoomEvent.TrackMuted, () => this.emit());
    room.on(RoomEvent.TrackUnmuted, () => this.emit());
    room.on(RoomEvent.ActiveSpeakersChanged, () => this.emit());
    room.on(RoomEvent.ConnectionQualityChanged, () => this.emit());
    room.on(RoomEvent.MediaDevicesError, (err: Error) => {
      this.errorMessage = err.message;
      this.pushEvent("device.error", "error", err.message);
      this.emit();
    });
  }

  public async enableMicrophone(deviceId?: string): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setMicrophoneEnabled(
      true,
      deviceId ? { deviceId } : undefined
    );
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.Microphone);
    this.localAudioTrack = pub?.track?.mediaStreamTrack ?? this.localAudioTrack;
    this.micPermission = "granted";
    this.emit();
  }

  public async disableMicrophone(): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setMicrophoneEnabled(false);
    this.localAudioTrack = null;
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
    await this.room.localParticipant.setCameraEnabled(
      true,
      deviceId ? { deviceId } : undefined
    );
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.Camera);
    this.localVideoTrack = pub?.track?.mediaStreamTrack ?? this.localVideoTrack;
    this.cameraPermission = "granted";
    this.emit();
  }

  public async disableCamera(): Promise<void> {
    if (!this.room) return;
    await this.room.localParticipant.setCameraEnabled(false);
    this.localVideoTrack = null;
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
      this.localScreenTrack = null;
    } else {
      const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
      this.localScreenTrack = pub?.track?.mediaStreamTrack ?? this.localScreenTrack;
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
    this.remoteAudio.clear();
    this.remoteVideo.clear();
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
