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
  type RemoteTrackPublication,
  type TrackPublication
} from "livekit-client";
import {
  YourVideoError,
  type ConnectOptions,
  type ConnectionState,
  type ConnectionStatsSnapshot,
  type JoinRoomOptions,
  type LocalTrackEvent,
  type MediaDeviceList,
  type NetworkQualityLevel,
  type ParticipantInfo,
  type RemoteTrackEvent,
  type RoomCreateOptions,
  type RoomJoinApiResponse,
  type RoomSummary,
  type SpeakerInfo,
  type TrackKind,
  type TrackSource,
  type YourVideoClientOptions,
  type YourVideoEventMap
} from "./types.js";

type EventKey = keyof YourVideoEventMap;
type Listener<K extends EventKey> = YourVideoEventMap[K];

function mapConnectionState(state: LkConnectionState | string): ConnectionState {
  switch (state) {
    case LkConnectionState.Connected:
      return "connected";
    case LkConnectionState.Connecting:
      return "connecting";
    case LkConnectionState.Reconnecting:
    case LkConnectionState.SignalReconnecting:
      return "reconnecting";
    case LkConnectionState.Disconnected:
    default:
      return "disconnected";
  }
}

function mapQuality(q: ConnectionQuality | string | undefined): NetworkQualityLevel {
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

function mapTrackKind(kind: Track.Kind | string | undefined): TrackKind {
  return kind === Track.Kind.Video || kind === "video" ? "video" : "audio";
}

function mapTrackSource(source: Track.Source | string | undefined): TrackSource {
  switch (source) {
    case Track.Source.Microphone:
    case "microphone":
      return "microphone";
    case Track.Source.Camera:
    case "camera":
      return "camera";
    case Track.Source.ScreenShare:
    case "screen_share":
      return "screen_share";
    case Track.Source.ScreenShareAudio:
    case "screen_share_audio":
      return "screen_share_audio";
    default:
      return "unknown";
  }
}

function toParticipantInfo(p: Participant, isLocal: boolean): ParticipantInfo {
  return {
    participantId: p.sid || p.identity,
    identity: p.identity,
    displayName: p.name || p.identity,
    isLocal,
    isSpeaking: Boolean(p.isSpeaking),
    audioEnabled: Boolean(p.isMicrophoneEnabled),
    videoEnabled: Boolean(p.isCameraEnabled),
    screenShareEnabled: Boolean(p.isScreenShareEnabled),
    connectionQuality: mapQuality(p.connectionQuality)
  };
}

export class YourVideoClient {
  private readonly options: YourVideoClientOptions;
  private room: Room | null = null;
  private activeRoomId: string | undefined;
  private connectionState: ConnectionState = "disconnected";
  private lastJoinMetadata: RoomJoinApiResponse | null = null;
  private listeners = new Map<EventKey, Set<(...args: unknown[]) => void>>();

  constructor(options: YourVideoClientOptions = {}) {
    this.options = options;
  }

  public on<K extends EventKey>(event: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (...args: unknown[]) => void);
    return () => this.off(event, listener);
  }

  public off<K extends EventKey>(event: K, listener: Listener<K>): void {
    this.listeners.get(event)?.delete(listener as (...args: unknown[]) => void);
  }

  private emit<K extends EventKey>(
    event: K,
    ...args: Parameters<YourVideoEventMap[K]>
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(...args);
      } catch {
        // Keep listener exceptions isolated from room lifecycle
      }
    }
  }

  private setState(next: ConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    this.emit("connectionStateChanged", next);
  }

  public getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  public getActiveRoomId(): string | undefined {
    return this.activeRoomId;
  }

  public getLastJoinResponse(): RoomJoinApiResponse | null {
    return this.lastJoinMetadata;
  }

  /**
   * Returns the underlying LiveKit `Room` instance only if connected.
   * Prefer the typed `YourVideoClient` methods for provider-agnostic code.
   */
  public getParticipants(): ParticipantInfo[] {
    if (!this.room) return [];
    const list: ParticipantInfo[] = [toParticipantInfo(this.room.localParticipant, true)];
    for (const p of this.room.remoteParticipants.values()) {
      list.push(toParticipantInfo(p, false));
    }
    return list;
  }

  public getLocalParticipant(): ParticipantInfo | null {
    if (!this.room) return null;
    return toParticipantInfo(this.room.localParticipant, true);
  }

  public getConnectionQuality(): NetworkQualityLevel {
    if (!this.room) return "unknown";
    return mapQuality(this.room.localParticipant.connectionQuality);
  }

  private buildControlPlaneHeaders(): Record<string, string> {
    if (!this.options.apiUrl) {
      throw new YourVideoError(
        "MISSING_API_URL",
        "apiUrl is required for YourVideo Control Plane API calls"
      );
    }
    if (!this.options.apiKey && !this.options.authToken) {
      throw new YourVideoError(
        "MISSING_CREDENTIALS",
        "Configure authToken or server-side apiKey for Control Plane API calls"
      );
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (this.options.apiKey) {
      headers["X-API-Key"] = this.options.apiKey;
    } else if (this.options.authToken) {
      headers["Authorization"] = `Bearer ${this.options.authToken}`;
    }
    return headers;
  }

  /**
   * Creates a YourVideo room via `POST /v1/rooms`.
   * SECURITY: Call only from a trusted backend (API key) or authenticated developer session (JWT).
   */
  public async createRoom(options: RoomCreateOptions = {}): Promise<RoomSummary> {
    const headers = this.buildControlPlaneHeaders();
    const base = this.options.apiUrl!.replace(/\/+$/, "");
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/rooms`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(options.projectId ? { project_id: options.projectId } : {}),
          ...(options.externalName ? { external_name: options.externalName } : {}),
          ...(options.maxParticipants !== undefined ? { max_participants: options.maxParticipants } : {}),
          ...(options.ttlSeconds !== undefined ? { ttl_seconds: options.ttlSeconds } : {}),
          ...(options.mediaConfig
            ? {
                media_config: {
                  audio: options.mediaConfig.audio ?? true,
                  video: options.mediaConfig.video ?? true,
                  screen_share: options.mediaConfig.screen_share ?? true
                }
              }
            : {}),
          ...(options.defaultPermissions ? { default_permissions: options.defaultPermissions } : {})
        })
      });
    } catch (err) {
      throw new YourVideoError(
        "NETWORK_ERROR",
        "Failed to contact YourVideo Control Plane API",
        err
      );
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new YourVideoError(
        `HTTP_${resp.status}`,
        text || `Control Plane rejected room creation (${resp.status})`
      );
    }
    return (await resp.json()) as RoomSummary;
  }

  /**
   * Fetches a YourVideo room via `GET /v1/rooms/{id}`.
   */
  public async getRoom(roomId: string): Promise<RoomSummary> {
    const headers = this.buildControlPlaneHeaders();
    const base = this.options.apiUrl!.replace(/\/+$/, "");
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/rooms/${encodeURIComponent(roomId)}`, {
        method: "GET",
        headers
      });
    } catch (err) {
      throw new YourVideoError(
        "NETWORK_ERROR",
        "Failed to contact YourVideo Control Plane API",
        err
      );
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new YourVideoError(
        `HTTP_${resp.status}`,
        text || `Control Plane rejected room lookup (${resp.status})`
      );
    }
    return (await resp.json()) as RoomSummary;
  }

  /**
   * Requests a short-lived room access token via `POST /v1/rooms/{id}/join`.
   * Does not connect WebRTC media — useful on backends minting tokens for browser clients.
   */
  public async mintParticipantToken(options: JoinRoomOptions): Promise<RoomJoinApiResponse> {
    const headers = this.buildControlPlaneHeaders();
    const base = this.options.apiUrl!.replace(/\/+$/, "");
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/rooms/${encodeURIComponent(options.roomId)}/join`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          participant_id: options.participant.identity,
          display_name: options.participant.displayName,
          participant_type: options.participant.type ?? "human",
          ...(options.tokenTtlSeconds ? { token_ttl_seconds: options.tokenTtlSeconds } : {})
        })
      });
    } catch (err) {
      throw new YourVideoError(
        "NETWORK_ERROR",
        "Failed to contact YourVideo Control Plane API",
        err
      );
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new YourVideoError(
        `HTTP_${resp.status}`,
        text || `Control Plane rejected join request (${resp.status})`
      );
    }

    const joinData = (await resp.json()) as RoomJoinApiResponse;
    this.lastJoinMetadata = joinData;
    return joinData;
  }

  /**
   * Requests a short-lived room access token from the YourVideo Control Plane
   * (when `token` is not supplied directly) and connects to LiveKit Cloud.
   *
   * SECURITY: In browsers, prefer minting tokens on your own backend and
   * calling `connect({ url, token })` so project API keys are never exposed.
   */
  public async joinRoom(options: JoinRoomOptions): Promise<ParticipantInfo[]> {
    let url = options.url;
    let token = options.token;

    if (!url || !token) {
      if (!this.options.apiUrl) {
        throw new YourVideoError(
          "MISSING_API_URL",
          "apiUrl is required when joining a room without pre-minted url and token"
        );
      }
      if (!this.options.apiKey && !this.options.authToken) {
        throw new YourVideoError(
          "MISSING_CREDENTIALS",
          "Provide pre-minted { url, token } from your backend, or configure authToken / apiKey for trusted environments"
        );
      }

      const joinData = await this.mintParticipantToken(options);
      if (joinData.simulated) {
        throw new YourVideoError(
          "SIMULATED_PROVIDER",
          "Control Plane is running with MEDIA_PROVIDER=mock (simulated=true). Configure LiveKit Cloud credentials for real media connections.",
          joinData
        );
      }
      url = joinData.provider_url;
      token = joinData.token;
    }

    await this.connect({
      url,
      token,
      roomId: options.roomId,
      enableMicrophone: options.enableMicrophone,
      enableCamera: options.enableCamera,
      autoSubscribe: options.autoSubscribe
    });
    return this.getParticipants();
  }

  /**
   * Connects directly to LiveKit Cloud using a backend-issued URL and participant token.
   */
  public async connect(options: ConnectOptions): Promise<void> {
    if (!options.url || !options.token) {
      throw new YourVideoError("INVALID_CONNECT_OPTIONS", "Both url and token are required");
    }
    if (options.url.startsWith("mock://")) {
      throw new YourVideoError(
        "SIMULATED_PROVIDER",
        "Cannot open WebRTC session against mock:// URL. Configure LiveKit Cloud (wss://...) credentials."
      );
    }

    if (this.room) {
      await this.leave();
    }

    this.activeRoomId = options.roomId;
    this.setState("connecting");

    const room = (
      this.options.roomFactory
        ? this.options.roomFactory()
        : new Room({
            adaptiveStream: this.options.adaptiveStream ?? true,
            dynacast: this.options.dynacast ?? true
          })
    ) as Room;

    this.room = room;
    this.bindRoomEvents(room);

    try {
      await room.connect(options.url, options.token, {
        autoSubscribe: options.autoSubscribe ?? true
      });
      if (this.room !== room) {
        await room.disconnect().catch(() => {});
        return;
      }
      this.setState("connected");
      this.syncExistingRemoteTracks(room);
    } catch (err) {
      this.room = null;
      this.setState("error");
      try {
        await room.disconnect();
      } catch {
        // Ignore teardown error after failed connect
      }
      const wrapped =
        err instanceof YourVideoError
          ? err
          : new YourVideoError(
              "CONNECT_FAILED",
              err instanceof Error ? err.message : "Failed to connect to media room",
              err
            );
      this.emit("error", wrapped);
      throw wrapped;
    }

    if (options.enableMicrophone) {
      await this.enableMicrophone();
    }
    if (options.enableCamera) {
      await this.enableCamera();
    }
  }

  private emitSubscribedTrack(
    track: RemoteTrack,
    pub: RemoteTrackPublication,
    participant: RemoteParticipant
  ): void {
    const mediaStreamTrack = track.mediaStreamTrack;
    const stream =
      typeof MediaStream !== "undefined"
        ? mediaStreamTrack
          ? new MediaStream([mediaStreamTrack])
          : new MediaStream()
        : null;
    const evt: RemoteTrackEvent = {
      participantId: participant.sid || participant.identity,
      participantName: participant.name || participant.identity,
      trackSid: pub.trackSid,
      kind: mapTrackKind(track.kind),
      source: mapTrackSource(pub.source),
      muted: Boolean(pub.isMuted || track.isMuted),
      mediaStreamTrack,
      stream,
      attach: (el?: HTMLMediaElement) => (el ? track.attach(el) : track.attach()),
      detach: (el) => {
        if (el) {
          const detached = track.detach(el);
          return Array.isArray(detached) ? detached : [detached];
        }
        return track.detach();
      }
    };
    this.emit("trackSubscribed", evt);
  }

  private syncExistingRemoteTracks(room: Room): void {
    if (!room.remoteParticipants) return;
    for (const participant of room.remoteParticipants.values()) {
      const pubs = (participant as { trackPublications?: Map<string, RemoteTrackPublication> })
        .trackPublications;
      if (!pubs) continue;
      for (const pub of pubs.values()) {
        if (pub.isSubscribed && pub.track) {
          this.emitSubscribedTrack(pub.track as RemoteTrack, pub, participant);
        }
      }
    }
  }

  private bindRoomEvents(room: Room): void {
    room.on(RoomEvent.ConnectionStateChanged, (state: LkConnectionState) => {
      if (this.room !== room) return;
      this.setState(mapConnectionState(state));
    });

    room.on(RoomEvent.Reconnecting, () => {
      if (this.room !== room) return;
      this.setState("reconnecting");
      this.emit("reconnecting");
    });

    room.on(RoomEvent.Reconnected, () => {
      if (this.room !== room) return;
      this.setState("connected");
      this.syncExistingRemoteTracks(room);
      this.emit("reconnected");
    });

    room.on(RoomEvent.Disconnected, (reason?: unknown) => {
      if (this.room !== room) return;
      const reasonStr = reason !== undefined ? String(reason) : "disconnected";
      this.room = null;
      this.setState("disconnected");
      this.emit("disconnected", { roomId: this.activeRoomId, reason: reasonStr });
      if (/room.?deleted|closed/i.test(reasonStr)) {
        this.emit("roomClosed", { roomId: this.activeRoomId, reason: reasonStr });
      }
    });

    room.on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
      if (this.room !== room) return;
      this.emit("participantJoined", toParticipantInfo(participant, false));
    });

    room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
      if (this.room !== room) return;
      this.emit("participantLeft", {
        participantId: participant.sid || participant.identity,
        identity: participant.identity
      });
    });

    room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (this.room !== room) return;
        this.emitSubscribedTrack(track, pub, participant);
      }
    );

    room.on(
      RoomEvent.TrackUnsubscribed,
      (track: RemoteTrack, pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (this.room !== room) return;
        track.detach();
        this.emit("trackUnsubscribed", {
          participantId: participant.sid || participant.identity,
          trackSid: pub.trackSid,
          kind: mapTrackKind(track.kind),
          source: mapTrackSource(pub.source)
        });
      }
    );

    room.on(RoomEvent.TrackMuted, (pub: TrackPublication, participant: Participant) => {
      if (this.room !== room) return;
      this.emit("trackMuted", {
        participantId: participant.sid || participant.identity,
        trackSid: pub.trackSid,
        kind: mapTrackKind(pub.kind),
        source: mapTrackSource(pub.source),
        isLocal: participant === room.localParticipant
      });
    });

    room.on(RoomEvent.TrackUnmuted, (pub: TrackPublication, participant: Participant) => {
      if (this.room !== room) return;
      this.emit("trackUnmuted", {
        participantId: participant.sid || participant.identity,
        trackSid: pub.trackSid,
        kind: mapTrackKind(pub.kind),
        source: mapTrackSource(pub.source),
        isLocal: participant === room.localParticipant
      });
    });

    room.on(RoomEvent.LocalTrackPublished, (pub: LocalTrackPublication) => {
      if (this.room !== room) return;
      const track = pub.track;
      if (!track) return;
      const evt: LocalTrackEvent = {
        trackSid: pub.trackSid,
        kind: mapTrackKind(pub.kind),
        source: mapTrackSource(pub.source),
        muted: Boolean(pub.isMuted),
        mediaStreamTrack: track.mediaStreamTrack,
        attach: (el?: HTMLMediaElement) => (el ? track.attach(el) : track.attach()),
        detach: (el) => {
          if (el) {
            const detached = track.detach(el);
            return Array.isArray(detached) ? detached : [detached];
          }
          return track.detach();
        }
      };
      this.emit("localTrackPublished", evt);
    });

    room.on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
      if (this.room !== room) return;
      this.emit("localTrackUnpublished", {
        trackSid: pub.trackSid,
        kind: mapTrackKind(pub.kind),
        source: mapTrackSource(pub.source)
      });
    });

    room.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      if (this.room !== room) return;
      const mapped: SpeakerInfo[] = speakers.map((s) => ({
        participantId: s.sid || s.identity,
        identity: s.identity,
        displayName: s.name || s.identity,
        audioLevel: typeof s.audioLevel === "number" ? s.audioLevel : 0,
        isLocal: s === room.localParticipant
      }));
      this.emit("activeSpeakersChanged", mapped);
    });

    room.on(
      RoomEvent.ConnectionQualityChanged,
      (quality: ConnectionQuality, participant: Participant) => {
        if (this.room !== room) return;
        this.emit("connectionQualityChanged", {
          participantId: participant.sid || participant.identity,
          isLocal: participant === room.localParticipant,
          quality: mapQuality(quality)
        });
      }
    );

    room.on(RoomEvent.MediaDevicesError, (err: Error) => {
      if (this.room !== room) return;
      const wrapped = new YourVideoError(
        "MEDIA_DEVICE_ERROR",
        err.message || "Media device error",
        err
      );
      this.emit("mediaDevicesError", wrapped);
      this.emit("error", wrapped);
    });
  }

  private requireRoom(): Room {
    if (!this.room) {
      throw new YourVideoError("NOT_CONNECTED", "Not connected to a YourVideo room");
    }
    return this.room;
  }

  // --- Audio controls ---

  public async setMicrophoneEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    const room = this.requireRoom();
    try {
      await room.localParticipant.setMicrophoneEnabled(
        enabled,
        deviceId ? { deviceId } : undefined
      );
    } catch (err) {
      throw new YourVideoError(
        "MICROPHONE_ERROR",
        err instanceof Error ? err.message : "Failed to update microphone state",
        err
      );
    }
  }

  public async enableMicrophone(deviceId?: string): Promise<void> {
    await this.setMicrophoneEnabled(true, deviceId);
  }

  public async disableMicrophone(): Promise<void> {
    await this.setMicrophoneEnabled(false);
  }

  public async mute(): Promise<void> {
    await this.disableMicrophone();
  }

  public async unmute(): Promise<void> {
    await this.enableMicrophone();
  }

  // --- Video controls ---

  public async setCameraEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    const room = this.requireRoom();
    try {
      await room.localParticipant.setCameraEnabled(
        enabled,
        deviceId ? { deviceId } : undefined
      );
    } catch (err) {
      throw new YourVideoError(
        "CAMERA_ERROR",
        err instanceof Error ? err.message : "Failed to update camera state",
        err
      );
    }
  }

  public async enableCamera(deviceId?: string): Promise<void> {
    await this.setCameraEnabled(true, deviceId);
  }

  public async disableCamera(): Promise<void> {
    await this.setCameraEnabled(false);
  }

  // --- Screen sharing ---

  public async setScreenShareEnabled(enabled: boolean, audio = false): Promise<void> {
    const room = this.requireRoom();
    try {
      await room.localParticipant.setScreenShareEnabled(enabled, { audio });
    } catch (err) {
      throw new YourVideoError(
        "SCREEN_SHARE_ERROR",
        err instanceof Error ? err.message : "Failed to update screen sharing state",
        err
      );
    }
  }

  public async enableScreenShare(audio = false): Promise<void> {
    await this.setScreenShareEnabled(true, audio);
  }

  public async disableScreenShare(): Promise<void> {
    await this.setScreenShareEnabled(false);
  }

  // --- Device management ---

  public async listDevices(): Promise<MediaDeviceList> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return { audioInputs: [], videoInputs: [], audioOutputs: [] };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      audioInputs: devices.filter((d) => d.kind === "audioinput"),
      videoInputs: devices.filter((d) => d.kind === "videoinput"),
      audioOutputs: devices.filter((d) => d.kind === "audiooutput")
    };
  }

  public async switchDevice(
    kind: "audioinput" | "videoinput" | "audiooutput",
    deviceId: string
  ): Promise<boolean> {
    const room = this.requireRoom();
    return await room.switchActiveDevice(kind, deviceId);
  }

  // --- Stats & lifecycle ---

  public async getConnectionStats(): Promise<ConnectionStatsSnapshot> {
    const room = this.room;
    if (!room) {
      return {
        connectionState: this.connectionState,
        connectionQuality: "unknown",
        participantCount: 0,
        bytesSent: 0,
        bytesReceived: 0,
        packetsSent: 0,
        packetsReceived: 0,
        packetsLost: 0
      };
    }

    return {
      connectionState: this.connectionState,
      connectionQuality: this.getConnectionQuality(),
      participantCount: 1 + room.remoteParticipants.size,
      bytesSent: 0,
      bytesReceived: 0,
      packetsSent: 0,
      packetsReceived: 0,
      packetsLost: 0
    };
  }

  public async leave(): Promise<void> {
    const room = this.room;
    this.room = null;
    this.activeRoomId = undefined;
    if (room) {
      try {
        await room.disconnect();
      } catch {
        // Ignore errors during teardown
      }
    }
    this.setState("disconnected");
  }
}
