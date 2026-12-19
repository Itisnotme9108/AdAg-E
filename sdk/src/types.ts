export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type NetworkQualityLevel =
  | "excellent"
  | "good"
  | "poor"
  | "lost"
  | "unknown";

export type TrackKind = "audio" | "video";

export type TrackSource =
  | "microphone"
  | "camera"
  | "screen_share"
  | "screen_share_audio"
  | "unknown";

export interface ParticipantPermissions {
  canJoin: boolean;
  canPublish: boolean;
  canPublishAudio: boolean;
  canPublishVideo: boolean;
  canShareScreen: boolean;
  canSubscribe: boolean;
  canMuteSelf: boolean;
  canDisconnectParticipants: boolean;
  canManageRoom: boolean;
}

export interface MediaConfig {
  audio: boolean;
  video: boolean;
  screen_share: boolean;
}

export interface ParticipantInfo {
  participantId: string;
  identity: string;
  displayName: string;
  isLocal: boolean;
  isSpeaking: boolean;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenShareEnabled: boolean;
  connectionQuality: NetworkQualityLevel;
}

export interface RemoteTrackEvent {
  participantId: string;
  participantName: string;
  trackSid: string;
  kind: TrackKind;
  source: TrackSource;
  muted: boolean;
  mediaStreamTrack: MediaStreamTrack;
  stream: MediaStream | null;
  attach: (element?: HTMLMediaElement) => HTMLMediaElement;
  detach: (element?: HTMLMediaElement) => HTMLMediaElement[];
}

export interface LocalTrackEvent {
  trackSid: string;
  kind: TrackKind;
  source: TrackSource;
  muted: boolean;
  mediaStreamTrack: MediaStreamTrack;
  attach: (element?: HTMLMediaElement) => HTMLMediaElement;
  detach: (element?: HTMLMediaElement) => HTMLMediaElement[];
}

export interface TrackMuteEvent {
  participantId: string;
  trackSid: string;
  kind: TrackKind;
  source: TrackSource;
  isLocal: boolean;
}

export interface ConnectionQualityEvent {
  participantId: string;
  isLocal: boolean;
  quality: NetworkQualityLevel;
}

export interface SpeakerInfo {
  participantId: string;
  identity: string;
  displayName: string;
  audioLevel: number;
  isLocal: boolean;
}

export interface RoomClosedEvent {
  roomId?: string;
  reason: string;
}

export interface ConnectionStatsSnapshot {
  connectionState: ConnectionState;
  connectionQuality: NetworkQualityLevel;
  participantCount: number;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
  packetsLost: number;
  rttMs?: number;
}

export interface YourVideoClientOptions {
  /** Base URL of the YourVideo Control Plane API (e.g., https://api.yourvideo.example). */
  apiUrl?: string;
  /**
   * Optional developer bearer JWT or server-side API key used ONLY by `joinRoom()`
   * to request a short-lived room access token from the YourVideo Control Plane.
   * SECURITY: Never embed master project API keys in browser/mobile bundles;
   * mint tokens on your backend and pass them to `connect({ url, token })`.
   */
  apiKey?: string;
  authToken?: string;
  /** Automatically optimize subscribed video resolution (default: true). */
  adaptiveStream?: boolean;
  /** Dynamically pause unused video simulcast layers (default: true). */
  dynacast?: boolean;
  /** Optional custom Room factory (useful for unit testing). */
  roomFactory?: () => unknown;
}

export interface ConnectOptions {
  /** LiveKit WebSocket URL returned by `POST /v1/rooms/{id}/join`. */
  url: string;
  /** Short-lived participant access token returned by YourVideo Control Plane. */
  token: string;
  /** Optional canonical YourVideo room UUID for event context. */
  roomId?: string;
  /** Automatically enable microphone after connecting (default: false). */
  enableMicrophone?: boolean;
  /** Automatically enable camera after connecting (default: false). */
  enableCamera?: boolean;
  /** Auto-subscribe to remote tracks (default: true). */
  autoSubscribe?: boolean;
}

export interface JoinRoomOptions {
  /** Canonical YourVideo room UUID. */
  roomId: string;
  /** Opaque participant identity and public alias (never send PII). */
  participant: {
    identity: string;
    displayName: string;
    type?: "human" | "ai_agent" | "sip";
  };
  /** Supply pre-minted backend credentials to avoid exposing API keys in clients. */
  url?: string;
  token?: string;
  tokenTtlSeconds?: number;
  enableMicrophone?: boolean;
  enableCamera?: boolean;
  autoSubscribe?: boolean;
}

export interface RoomJoinApiResponse {
  room_id: string;
  project_id: string;
  participant_uuid: string;
  external_user_id: string;
  display_name: string;
  token: string;
  token_id: string;
  expires_at: string;
  provider_url: string;
  provider: string;
  simulated: boolean;
  media_config: MediaConfig;
  permissions: {
    can_join: boolean;
    can_publish: boolean;
    can_publish_audio: boolean;
    can_publish_video: boolean;
    can_share_screen: boolean;
    can_subscribe: boolean;
    can_mute_self: boolean;
    can_disconnect_participants: boolean;
    can_manage_room: boolean;
  };
}

export interface RoomCreateOptions {
  projectId?: string;
  externalName?: string;
  maxParticipants?: number;
  ttlSeconds?: number;
  mediaConfig?: Partial<MediaConfig>;
  defaultPermissions?: Partial<RoomJoinApiResponse["permissions"]>;
}

export interface RoomSummary {
  id: string;
  project_id: string;
  external_name: string | null;
  max_participants: number;
  audio_only: boolean;
  media_config: MediaConfig;
  default_permissions: RoomJoinApiResponse["permissions"];
  status: string;
  provider: string;
  expires_at: string;
  created_at: string;
  closed_at: string | null;
  active_participants: number;
}

export interface MediaDeviceList {
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
}

export class YourVideoError extends Error {
  public readonly code: string;
  public readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "YourVideoError";
    this.code = code;
    this.details = details;
  }
}

export interface YourVideoEventMap {
  connectionStateChanged: (state: ConnectionState) => void;
  reconnecting: () => void;
  reconnected: () => void;
  disconnected: (event: RoomClosedEvent) => void;
  roomClosed: (event: RoomClosedEvent) => void;
  participantJoined: (participant: ParticipantInfo) => void;
  participantLeft: (payload: { participantId: string; identity: string }) => void;
  trackSubscribed: (event: RemoteTrackEvent) => void;
  trackUnsubscribed: (event: {
    participantId: string;
    trackSid: string;
    kind: TrackKind;
    source: TrackSource;
  }) => void;
  trackMuted: (event: TrackMuteEvent) => void;
  trackUnmuted: (event: TrackMuteEvent) => void;
  localTrackPublished: (event: LocalTrackEvent) => void;
  localTrackUnpublished: (event: { trackSid: string; kind: TrackKind; source: TrackSource }) => void;
  activeSpeakersChanged: (speakers: SpeakerInfo[]) => void;
  connectionQualityChanged: (event: ConnectionQualityEvent) => void;
  mediaDevicesError: (error: YourVideoError) => void;
  error: (error: YourVideoError) => void;
}
