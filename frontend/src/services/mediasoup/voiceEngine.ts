import { Device, type types as msTypes } from "mediasoup-client";
import type {
  AgentLiveTranscriptEvent,
  AgentRuntimeStateEvent,
  AgentUsageEvent,
  CamelParticipantPermissions
} from "../../types/api";
import { SignalingClient, SignalingError } from "../websocket/signaling";

export type WsConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export type MediaPhaseStatus =
  | "idle"
  | "connecting_ws"
  | "joining_room"
  | "negotiating_transports"
  | "connected_media_ready"
  | "audio_flowing"
  | "error"
  | "disconnected";

export type TransportLifecycleState =
  | "not_created"
  | "new"
  | "connecting"
  | "connected"
  | "failed"
  | "disconnected"
  | "closed";

export type EventSeverity = "info" | "success" | "warn" | "error";

export interface VoiceEventLog {
  id: string;
  timestamp: string;
  severity: EventSeverity;
  event: string;
  message: string;
  roomId?: string;
}

export interface VoiceParticipant {
  participantId: string;
  externalUserId: string;
  displayName: string;
  muted: boolean;
  isLocal: boolean;
  producerIds: string[];
  speakingVolume?: number;
}

export interface RemoteAudioStreamEntry {
  participantId: string;
  consumerId: string;
  producerId: string;
  track: MediaStreamTrack;
  stream: MediaStream;
}

export interface MediaDiagnosticsSnapshot {
  wsState: WsConnectionStatus;
  mediaPhase: MediaPhaseStatus;
  roomId: string | null;
  localParticipantId: string | null;
  sendTransportState: TransportLifecycleState;
  recvTransportState: TransportLifecycleState;
  sendIceState: string;
  sendDtlsState: string;
  recvIceState: string;
  recvDtlsState: string;
  producerState: "none" | "active" | "paused" | "closed";
  consumerCount: number;
  micPermission: "unknown" | "granted" | "denied" | "unavailable";
  localTrackState: "none" | "live" | "ended" | "muted_disabled";
  rttMs: number | null;
  packetLossRatio: number | null;
  jitterMs: number | null;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
  bitrateSentKbps: number | null;
  bitrateReceivedKbps: number | null;
  sampledAt: string | null;
}

interface JoinedRoomPayload {
  roomId: string;
  participantId: string;
  externalUserId: string;
  displayName: string;
  permissions: CamelParticipantPermissions;
  routerRtpCapabilities: msTypes.RtpCapabilities;
  peers: Array<{
    participantId: string;
    externalUserId: string;
    displayName: string;
    muted: boolean;
    producers: Array<{ producerId: string; kind: string }>;
  }>;
}

interface TransportCreatedPayload {
  direction: "send" | "recv";
  transportId: string;
  iceParameters: msTypes.IceParameters;
  iceCandidates: msTypes.IceCandidate[];
  dtlsParameters: msTypes.DtlsParameters;
}

interface ConsumerCreatedPayload {
  consumerId: string;
  producerId: string;
  producerPeerId: string;
  kind: "audio";
  rtpParameters: msTypes.RtpParameters;
  producerPaused: boolean;
}

export interface VoiceConnectParams {
  signalingUrl: string;
  roomId: string;
  token: string;
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  autoEnableMic?: boolean;
  micDeviceId?: string;
}

export interface VoiceEngineSnapshot {
  wsState: WsConnectionStatus;
  mediaPhase: MediaPhaseStatus;
  roomId: string | null;
  localParticipantId: string | null;
  localDisplayName: string | null;
  permissions: CamelParticipantPermissions | null;
  participants: VoiceParticipant[];
  remoteStreams: RemoteAudioStreamEntry[];
  localTrack: MediaStreamTrack | null;
  micEnabled: boolean;
  isMuted: boolean;
  sendTransportState: TransportLifecycleState;
  recvTransportState: TransportLifecycleState;
  errorMessage: string | null;
  diagnostics: MediaDiagnosticsSnapshot;
  events: VoiceEventLog[];
  aiStates: Record<string, AgentRuntimeStateEvent>;
  aiTranscripts: AgentLiveTranscriptEvent[];
  aiUsage: Record<string, AgentUsageEvent>;
}

export class VoiceEngine {
  private signaling: SignalingClient | null = null;
  private device: Device | null = null;
  private sendTransport: msTypes.Transport | null = null;
  private recvTransport: msTypes.Transport | null = null;
  private localTrack: MediaStreamTrack | null = null;
  private localProducer: msTypes.Producer | null = null;
  private consumers = new Map<string, { consumer: msTypes.Consumer; participantId: string }>();
  private remoteStreams = new Map<string, RemoteAudioStreamEntry>();
  private participants = new Map<string, VoiceParticipant>();

  private wsState: WsConnectionStatus = "disconnected";
  private mediaPhase: MediaPhaseStatus = "idle";
  private sendTransportState: TransportLifecycleState = "not_created";
  private recvTransportState: TransportLifecycleState = "not_created";
  private roomId: string | null = null;
  private localParticipantId: string | null = null;
  private localDisplayName: string | null = null;
  private permissions: CamelParticipantPermissions | null = null;
  private micPermission: "unknown" | "granted" | "denied" | "unavailable" = "unknown";
  private isMuted = false;
  private leaving = false;
  private errorMessage: string | null = null;

  private events: VoiceEventLog[] = [];
  private aiStates = new Map<string, AgentRuntimeStateEvent>();
  private aiTranscripts: AgentLiveTranscriptEvent[] = [];
  private aiUsage = new Map<string, AgentUsageEvent>();
  private listeners = new Set<(snap: VoiceEngineSnapshot) => void>();
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private prevSample: {
    ts: number;
    bytesSent: number;
    bytesReceived: number;
    packetsTotal: number;
    packetsLost: number;
  } | null = null;

  private lastDiagnostics: MediaDiagnosticsSnapshot = this.buildEmptyDiagnostics();

  private buildEmptyDiagnostics(): MediaDiagnosticsSnapshot {
    return {
      wsState: this.wsState,
      mediaPhase: this.mediaPhase,
      roomId: this.roomId,
      localParticipantId: this.localParticipantId,
      sendTransportState: this.sendTransportState,
      recvTransportState: this.recvTransportState,
      sendIceState: "not_available",
      sendDtlsState: "not_available",
      recvIceState: "not_available",
      recvDtlsState: "not_available",
      producerState: "none",
      consumerCount: 0,
      micPermission: this.micPermission,
      localTrackState: "none",
      rttMs: null,
      packetLossRatio: null,
      jitterMs: null,
      bytesSent: 0,
      bytesReceived: 0,
      packetsSent: 0,
      packetsReceived: 0,
      bitrateSentKbps: null,
      bitrateReceivedKbps: null,
      sampledAt: null
    };
  }

  public subscribe(listener: (snap: VoiceEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private logEvent(
    severity: EventSeverity,
    event: string,
    message: string,
    roomId?: string
  ): void {
    const entry: VoiceEventLog = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      severity,
      event,
      message,
      roomId: roomId ?? this.roomId ?? undefined
    };
    this.events = [entry, ...this.events].slice(0, 400);
  }

  public clearEvents(): void {
    this.events = [];
    this.emit();
  }

  public getSnapshot(): VoiceEngineSnapshot {
    return {
      wsState: this.wsState,
      mediaPhase: this.mediaPhase,
      roomId: this.roomId,
      localParticipantId: this.localParticipantId,
      localDisplayName: this.localDisplayName,
      permissions: this.permissions,
      participants: Array.from(this.participants.values()),
      remoteStreams: Array.from(this.remoteStreams.values()),
      localTrack: this.localTrack,
      micEnabled: Boolean(this.localTrack && this.localTrack.readyState === "live"),
      isMuted: this.isMuted,
      sendTransportState: this.sendTransportState,
      recvTransportState: this.recvTransportState,
      errorMessage: this.errorMessage,
      diagnostics: {
        ...this.lastDiagnostics,
        wsState: this.wsState,
        mediaPhase: this.mediaPhase,
        roomId: this.roomId,
        localParticipantId: this.localParticipantId,
        sendTransportState: this.sendTransportState,
        recvTransportState: this.recvTransportState,
        micPermission: this.micPermission,
        consumerCount: this.consumers.size,
        producerState: !this.localProducer
          ? "none"
          : this.localProducer.closed
            ? "closed"
            : this.localProducer.paused
              ? "paused"
              : "active",
        localTrackState: !this.localTrack
          ? "none"
          : this.localTrack.readyState === "ended"
            ? "ended"
            : this.localTrack.enabled
              ? "live"
              : "muted_disabled"
      },
      events: this.events,
      aiStates: Object.fromEntries(this.aiStates.entries()),
      aiTranscripts: [...this.aiTranscripts],
      aiUsage: Object.fromEntries(this.aiUsage.entries())
    };
  }

  public async probeMicrophonePermission(deviceId?: string): Promise<boolean> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.micPermission = "unavailable";
      this.errorMessage = "Browser mediaDevices.getUserMedia is unavailable in this context.";
      this.logEvent("error", "mic.unavailable", this.errorMessage);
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
      this.errorMessage = null;
      this.logEvent("success", "mic.permission_granted", "Microphone permission granted.");
      this.emit();
      return true;
    } catch (err) {
      this.micPermission = "denied";
      const msg = err instanceof Error ? err.message : "Microphone permission denied";
      this.errorMessage = `Microphone error: ${msg}`;
      this.logEvent("error", "mic.permission_denied", msg);
      this.emit();
      return false;
    }
  }

  public async connect(params: VoiceConnectParams): Promise<void> {
    if (
      this.wsState === "connecting" ||
      this.mediaPhase === "connecting_ws" ||
      this.mediaPhase === "joining_room" ||
      this.mediaPhase === "negotiating_transports" ||
      this.mediaPhase === "connected_media_ready" ||
      this.mediaPhase === "audio_flowing"
    ) {
      throw new Error("Already connected or connecting to a voice session. Leave first.");
    }

    this.leaving = false;
    this.errorMessage = null;
    this.roomId = params.roomId.trim();
    this.wsState = "connecting";
    this.mediaPhase = "connecting_ws";
    this.sendTransportState = "not_created";
    this.recvTransportState = "not_created";
    this.logEvent("info", "ws.connecting", `Connecting signaling socket to ${params.signalingUrl}`, this.roomId);
    this.emit();

    const signaling = new SignalingClient(
      (type, payload) => this.handleServerEvent(type, payload),
      (code, reason) => {
        if (!this.leaving) {
          this.handleUnexpectedDisconnect(`WebSocket closed (${code}): ${reason}`);
        }
      }
    );
    this.signaling = signaling;

    try {
      await signaling.connect(params.signalingUrl);
      this.wsState = "connected";
      this.mediaPhase = "joining_room";
      this.logEvent("success", "ws.connected", "Signaling WebSocket connected.");
      this.emit();

      const joined = await signaling.request<JoinedRoomPayload>("room.join", {
        roomId: this.roomId,
        token: params.token.trim()
      });

      this.localParticipantId = joined.participantId;
      this.localDisplayName = joined.displayName;
      this.permissions = joined.permissions;
      this.mediaPhase = "negotiating_transports";

      this.participants.clear();
      this.participants.set(joined.participantId, {
        participantId: joined.participantId,
        externalUserId: joined.externalUserId,
        displayName: joined.displayName,
        muted: false,
        isLocal: true,
        producerIds: []
      });

      this.logEvent(
        "success",
        "room.joined",
        `Joined room as ${joined.displayName} (${joined.externalUserId}) with ${joined.peers.length} existing peer(s).`
      );
      this.emit();

      const device = new Device();
      await device.load({ routerRtpCapabilities: joined.routerRtpCapabilities });
      this.device = device;
      this.logEvent(
        "info",
        "device.loaded",
        `Loaded mediasoup Device (handler=${device.handlerName}, canProduceAudio=${device.canProduce("audio")}).`
      );

      const iceServers = params.iceServers ?? [];
      const iceTransportPolicy = params.iceTransportPolicy;

      if (joined.permissions.publishAudio) {
        this.sendTransport = await this.createAndWireTransport(
          "send",
          iceServers,
          iceTransportPolicy
        );
      }
      if (joined.permissions.subscribeAudio) {
        this.recvTransport = await this.createAndWireTransport(
          "recv",
          iceServers,
          iceTransportPolicy
        );
      }

      for (const peer of joined.peers) {
        this.participants.set(peer.participantId, {
          participantId: peer.participantId,
          externalUserId: peer.externalUserId,
          displayName: peer.displayName,
          muted: peer.muted,
          isLocal: false,
          producerIds: peer.producers.map((p) => p.producerId)
        });
        if (joined.permissions.subscribeAudio) {
          for (const prod of peer.producers) {
            if (prod.kind === "audio") {
              await this.consumeProducer(prod.producerId);
            }
          }
        }
      }

      this.startStatsPolling();
      this.updateMediaPhaseFromTransports();
      this.emit();

      if (params.autoEnableMic !== false && joined.permissions.publishAudio) {
        await this.enableMicrophone(params.micDeviceId);
      }
    } catch (err) {
      const msg =
        err instanceof SignalingError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      this.errorMessage = msg;
      this.wsState = this.signaling ? "error" : "error";
      this.mediaPhase = "error";
      this.logEvent("error", "call.connect_failed", msg);
      this.cleanupResources(true);
      this.emit();
      throw err;
    }
  }

  private async createAndWireTransport(
    direction: "send" | "recv",
    iceServers: RTCIceServer[],
    iceTransportPolicy?: RTCIceTransportPolicy
  ): Promise<msTypes.Transport> {
    if (!this.signaling || !this.device) {
      throw new Error("Signaling and Device must be initialized");
    }

    const created = await this.signaling.request<TransportCreatedPayload>("transport.create", {
      direction
    });

    const opts: msTypes.TransportOptions = {
      id: created.transportId,
      iceParameters: created.iceParameters,
      iceCandidates: created.iceCandidates,
      dtlsParameters: created.dtlsParameters,
      iceServers,
      ...(iceTransportPolicy ? { iceTransportPolicy } : {})
    };

    const transport =
      direction === "send"
        ? this.device.createSendTransport(opts)
        : this.device.createRecvTransport(opts);

    if (direction === "send") {
      this.sendTransportState = "new";
    } else {
      this.recvTransportState = "new";
    }

    this.logEvent("info", "transport.created", `Created ${direction} transport (${transport.id.slice(0, 8)}…).`);

    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      this.signaling!.request("transport.connect", {
        transportId: transport.id,
        dtlsParameters
      })
        .then(() => {
          this.logEvent("success", "transport.connected", `${direction} transport DTLS connected.`);
          callback();
        })
        .catch((err: Error) => {
          this.logEvent("error", "transport.connect_failed", `${direction} transport connect failed: ${err.message}`);
          errback(err);
        });
    });

    transport.on("connectionstatechange", (state) => {
      if (direction === "send") {
        this.sendTransportState = state;
      } else {
        this.recvTransportState = state;
      }
      if (state === "connected") {
        this.logEvent("success", "webrtc.transport_connected", `${direction} WebRTC transport state=connected.`);
      } else if (state === "failed" || state === "disconnected") {
        this.logEvent("warn", "webrtc.transport_degraded", `${direction} WebRTC transport state=${state}.`);
        if (state === "failed") {
          this.errorMessage = `${direction} WebRTC transport failed (ICE/DTLS).`;
        }
      }
      this.updateMediaPhaseFromTransports();
      this.emit();
    });

    if (direction === "send") {
      transport.on("produce", ({ kind, rtpParameters, appData }, callback, errback) => {
        if (kind !== "audio") {
          errback(new Error("Audio only"));
          return;
        }
        this.signaling!.request<{ producerId: string }>("producer.create", {
          transportId: transport.id,
          kind: "audio",
          rtpParameters,
          appData
        })
          .then(({ producerId }) => {
            this.logEvent("success", "producer.created", `Local audio producer created (${producerId.slice(0, 8)}…).`);
            callback({ id: producerId });
          })
          .catch((err: Error) => {
            this.logEvent("error", "producer.failed", `Failed to create producer: ${err.message}`);
            errback(err);
          });
      });
    }

    return transport;
  }

  private updateMediaPhaseFromTransports(): void {
    if (this.leaving || this.wsState !== "connected") return;

    const sendOk =
      !this.permissions?.publishAudio ||
      this.sendTransportState === "connected";
    const recvOk =
      !this.permissions?.subscribeAudio ||
      this.recvTransportState === "connected";

    if (this.sendTransportState === "failed" || this.recvTransportState === "failed") {
      this.mediaPhase = "error";
      return;
    }

    const activeFlow =
      this.lastDiagnostics.bytesSent > 0 || this.lastDiagnostics.bytesReceived > 0;
    if (activeFlow && (this.sendTransportState === "connected" || this.recvTransportState === "connected")) {
      this.mediaPhase = "audio_flowing";
    } else if (
      (this.sendTransport && sendOk && this.recvTransport && recvOk) ||
      this.sendTransportState === "connected" ||
      this.recvTransportState === "connected"
    ) {
      this.mediaPhase = "connected_media_ready";
    } else {
      this.mediaPhase = "negotiating_transports";
    }
  }

  public async enableMicrophone(deviceId?: string): Promise<MediaStreamTrack> {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.micPermission = "unavailable";
      throw new Error("navigator.mediaDevices.getUserMedia is not supported in this browser.");
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId
          ? {
              deviceId: { exact: deviceId },
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true
            },
        video: false
      });
    } catch (err) {
      this.micPermission = "denied";
      const msg = err instanceof Error ? err.message : "Microphone access failed";
      this.errorMessage = `Microphone unavailable: ${msg}`;
      this.logEvent("error", "mic.error", msg);
      this.emit();
      throw err;
    }

    this.micPermission = "granted";
    const track = stream.getAudioTracks()[0];
    if (!track) {
      throw new Error("Microphone stream returned no audio track.");
    }

    if (this.localTrack && this.localTrack !== track) {
      this.localTrack.stop();
    }
    this.localTrack = track;

    if (this.localProducer && !this.localProducer.closed) {
      await this.localProducer.replaceTrack({ track });
      if (this.isMuted) {
        this.localProducer.resume();
        this.isMuted = false;
        if (this.signaling && this.wsState === "connected") {
          await this.signaling.request("participant.unmuted", { producerId: this.localProducer.id });
        }
      }
      this.logEvent("info", "mic.track_replaced", "Updated active microphone track.");
      this.emit();
      return track;
    }

    if (this.sendTransport && this.wsState === "connected" && this.permissions?.publishAudio) {
      const producer = await this.sendTransport.produce({
        track,
        codecOptions: {
          opusStereo: false,
          opusDtx: true
        }
      });
      this.localProducer = producer;
      this.isMuted = false;
      if (this.localParticipantId) {
        const localPeer = this.participants.get(this.localParticipantId);
        if (localPeer && !localPeer.producerIds.includes(producer.id)) {
          localPeer.producerIds.push(producer.id);
        }
      }
      this.logEvent("success", "mic.enabled", "Microphone active and publishing Opus audio.");
    }
    this.emit();
    return track;
  }

  public async disableMicrophone(): Promise<void> {
    if (this.localProducer && !this.localProducer.closed) {
      this.localProducer.pause();
      await this.localProducer.replaceTrack({ track: null });
    }
    if (this.localTrack) {
      this.localTrack.stop();
      this.localTrack = null;
    }
    this.isMuted = true;
    if (this.signaling && this.wsState === "connected") {
      await this.signaling
        .request("participant.muted", {
          ...(this.localProducer ? { producerId: this.localProducer.id } : {})
        })
        .catch(() => {});
    }
    if (this.localParticipantId) {
      const p = this.participants.get(this.localParticipantId);
      if (p) p.muted = true;
    }
    this.logEvent("info", "mic.disabled", "Microphone disabled and hardware track stopped.");
    this.emit();
  }

  public async setMuted(muted: boolean): Promise<void> {
    if (muted) {
      this.isMuted = true;
      if (this.localProducer && !this.localProducer.closed) {
        this.localProducer.pause();
      }
      if (this.localTrack) {
        this.localTrack.enabled = false;
      }
      if (this.signaling && this.wsState === "connected") {
        await this.signaling.request("participant.muted", {
          ...(this.localProducer ? { producerId: this.localProducer.id } : {})
        });
      }
      if (this.localParticipantId) {
        const p = this.participants.get(this.localParticipantId);
        if (p) p.muted = true;
      }
      this.logEvent("info", "participant.muted", "Local microphone muted.");
    } else {
      if (!this.localTrack || this.localTrack.readyState === "ended") {
        await this.enableMicrophone();
        return;
      }
      this.isMuted = false;
      this.localTrack.enabled = true;
      if (this.localProducer && !this.localProducer.closed) {
        this.localProducer.resume();
      }
      if (this.signaling && this.wsState === "connected") {
        await this.signaling.request("participant.unmuted", {
          ...(this.localProducer ? { producerId: this.localProducer.id } : {})
        });
      }
      if (this.localParticipantId) {
        const p = this.participants.get(this.localParticipantId);
        if (p) p.muted = false;
      }
      this.logEvent("info", "participant.unmuted", "Local microphone unmuted.");
    }
    this.emit();
  }

  public async disconnectRemoteParticipant(targetParticipantId: string, reason?: string): Promise<void> {
    if (!this.signaling || this.wsState !== "connected") {
      throw new Error("Not connected to room");
    }
    await this.signaling.request("participant.disconnect", {
      targetParticipantId,
      ...(reason ? { reason } : {})
    });
    this.logEvent("warn", "participant.disconnect", `Requested disconnect for ${targetParticipantId}.`);
    this.emit();
  }

  public async restartIce(): Promise<void> {
    if (!this.signaling || this.wsState !== "connected") return;
    for (const t of [this.sendTransport, this.recvTransport]) {
      if (!t || t.closed) continue;
      const { iceParameters } = await this.signaling.request<{
        iceParameters: msTypes.IceParameters;
      }>("transport.restartIce", { transportId: t.id });
      await t.restartIce({ iceParameters });
    }
    this.logEvent("info", "transport.ice_restarted", "Triggered ICE restart on active transports.");
    this.emit();
  }

  private async consumeProducer(producerId: string): Promise<void> {
    if (!this.signaling || !this.device || !this.recvTransport) return;

    const data = await this.signaling.request<ConsumerCreatedPayload>("consumer.create", {
      transportId: this.recvTransport.id,
      producerId,
      rtpCapabilities: this.device.recvRtpCapabilities
    });

    const consumer = await this.recvTransport.consume({
      id: data.consumerId,
      producerId: data.producerId,
      kind: "audio",
      rtpParameters: data.rtpParameters
    });

    this.consumers.set(consumer.id, {
      consumer,
      participantId: data.producerPeerId
    });

    await this.signaling.request("consumer.resume", { consumerId: consumer.id });

    const stream = new MediaStream([consumer.track]);
    this.remoteStreams.set(data.producerPeerId, {
      participantId: data.producerPeerId,
      consumerId: consumer.id,
      producerId: data.producerId,
      track: consumer.track,
      stream
    });

    const peer = this.participants.get(data.producerPeerId);
    if (peer && !peer.producerIds.includes(data.producerId)) {
      peer.producerIds.push(data.producerId);
    }

    this.logEvent(
      "success",
      "consumer.created",
      `Subscribed to audio from ${peer?.displayName ?? data.producerPeerId}.`
    );
    this.emit();
  }

  private handleServerEvent(type: string, payload: Record<string, unknown>): void {
    switch (type) {
      case "participant.joined": {
        const participantId = String(payload.participantId);
        const displayName = String(payload.displayName ?? "Participant");
        this.participants.set(participantId, {
          participantId,
          externalUserId: String(payload.externalUserId ?? participantId),
          displayName,
          muted: Boolean(payload.muted),
          isLocal: false,
          producerIds: []
        });
        this.logEvent("info", "participant.joined", `${displayName} joined the room.`);
        this.emit();
        return;
      }

      case "participant.left": {
        const participantId = String(payload.participantId);
        const peer = this.participants.get(participantId);
        this.participants.delete(participantId);
        this.remoteStreams.delete(participantId);
        for (const [cid, entry] of this.consumers.entries()) {
          if (entry.participantId === participantId) {
            if (!entry.consumer.closed) entry.consumer.close();
            this.consumers.delete(cid);
          }
        }
        this.logEvent(
          "info",
          "participant.left",
          `${peer?.displayName ?? participantId} left (${String(payload.reason ?? "left")}).`
        );
        this.emit();
        return;
      }

      case "producer.created": {
        const producerId = String(payload.producerId);
        const participantId = String(payload.participantId);
        if (participantId !== this.localParticipantId && this.permissions?.subscribeAudio) {
          void this.consumeProducer(producerId).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.errorMessage = `Consumer error: ${msg}`;
            this.logEvent("error", "consumer.failed", msg);
            this.emit();
          });
        }
        return;
      }

      case "participant.muted": {
        const participantId = String(payload.participantId);
        const peer = this.participants.get(participantId);
        if (peer) peer.muted = true;
        this.logEvent("info", "participant.muted", `${peer?.displayName ?? participantId} muted.`);
        this.emit();
        return;
      }

      case "participant.unmuted": {
        const participantId = String(payload.participantId);
        const peer = this.participants.get(participantId);
        if (peer) peer.muted = false;
        this.logEvent("info", "participant.unmuted", `${peer?.displayName ?? participantId} unmuted.`);
        this.emit();
        return;
      }

      case "volumeIndicator":
      case "activeSpeaker": {
        const speakers = Array.isArray(payload.speakers)
          ? (payload.speakers as Array<{ participantId: string; volume: number }>)
          : [];
        const volumeMap = new Map(speakers.map((s) => [s.participantId, s.volume]));
        for (const p of this.participants.values()) {
          p.speakingVolume = volumeMap.get(p.participantId);
        }
        this.emit();
        return;
      }

      case "room.closed": {
        const reason = String(payload.reason ?? "room_closed");
        this.leaving = true;
        this.errorMessage = `Room closed (${reason})`;
        this.logEvent("warn", "room.closed", `Room closed by server: ${reason}`);
        this.cleanupResources(true);
        this.wsState = "disconnected";
        this.mediaPhase = "disconnected";
        this.emit();
        return;
      }

      case "agent.state": {
        const evt = payload as unknown as AgentRuntimeStateEvent;
        if (!evt.agent_id) return;
        const prev = this.aiStates.get(evt.agent_id);
        this.aiStates.set(evt.agent_id, evt);
        if (!prev || prev.state !== evt.state || evt.error_message) {
          this.logEvent(
            evt.state === "failed" ? "error" : evt.state === "interrupted" ? "warn" : "info",
            "agent.state",
            `${evt.display_name || evt.agent_id}: ${evt.state}${evt.error_message ? ` (${evt.error_message})` : ""}`
          );
        }
        this.emit();
        return;
      }

      case "agent.transcript": {
        const evt = payload as unknown as AgentLiveTranscriptEvent;
        if (!evt.text) return;
        const duplicate = this.aiTranscripts.some(
          (item) =>
            item.agent_id === evt.agent_id &&
            item.speaker_type === evt.speaker_type &&
            item.timestamp === evt.timestamp &&
            item.text === evt.text
        );
        if (!duplicate) {
          this.aiTranscripts = [...this.aiTranscripts.slice(-199), evt];
          this.logEvent(
            "info",
            "agent.transcript",
            `[${evt.speaker_type}] ${evt.text.slice(0, 120)}`
          );
        }
        this.emit();
        return;
      }

      case "agent.usage": {
        const evt = payload as unknown as AgentUsageEvent;
        if (!evt.agent_id) return;
        this.aiUsage.set(evt.agent_id, evt);
        this.logEvent(
          "info",
          "agent.usage",
          `AI turn ${evt.usage?.turn_count ?? 1} completed in ${evt.latency_ms?.total_turn_ms ?? 0}ms.`
        );
        this.emit();
        return;
      }

      case "error": {
        const code = String(payload.code ?? "SERVER_ERROR");
        const message = String(payload.message ?? "Signaling error");
        this.errorMessage = `${code}: ${message}`;
        this.logEvent("error", `ws.error.${code.toLowerCase()}`, message);
        this.emit();
        return;
      }
    }
  }

  private handleUnexpectedDisconnect(reason: string): void {
    this.errorMessage = reason;
    this.wsState = "disconnected";
    this.mediaPhase = "disconnected";
    this.logEvent("warn", "ws.disconnected", reason);
    this.cleanupResources(true);
    this.emit();
  }

  private startStatsPolling(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.prevSample = null;
    this.statsTimer = setInterval(() => {
      void this.collectDiagnostics();
    }, 1000);
  }

  public async collectDiagnostics(): Promise<MediaDiagnosticsSnapshot> {
    let bytesSent = 0;
    let packetsSent = 0;
    let bytesReceived = 0;
    let packetsReceived = 0;
    let packetsLost = 0;
    let rttMs: number | null = null;
    let jitterMs: number | null = null;
    let sendIceState = "not_available";
    let sendDtlsState = "not_available";
    let recvIceState = "not_available";
    let recvDtlsState = "not_available";

    if (this.sendTransport && !this.sendTransport.closed) {
      try {
        const stats = await this.sendTransport.getStats();
        stats.forEach((rawReport) => {
          const r = rawReport as unknown as Record<string, unknown>;
          if (r.type === "outbound-rtp" && r.kind === "audio") {
            bytesSent += Number(r.bytesSent ?? 0);
            packetsSent += Number(r.packetsSent ?? 0);
          } else if (
            r.type === "candidate-pair" &&
            (r.nominated || r.state === "succeeded") &&
            typeof r.currentRoundTripTime === "number"
          ) {
            rttMs = Math.round(r.currentRoundTripTime * 1000);
          } else if (r.type === "transport") {
            if (typeof r.iceState === "string") sendIceState = r.iceState;
            if (typeof r.dtlsState === "string") sendDtlsState = r.dtlsState;
          }
        });
      } catch {
        // Ignore closed transport stats error
      }
    }

    if (this.recvTransport && !this.recvTransport.closed) {
      try {
        const stats = await this.recvTransport.getStats();
        stats.forEach((rawReport) => {
          const r = rawReport as unknown as Record<string, unknown>;
          if (r.type === "inbound-rtp" && r.kind === "audio") {
            bytesReceived += Number(r.bytesReceived ?? 0);
            packetsReceived += Number(r.packetsReceived ?? 0);
            packetsLost += Number(r.packetsLost ?? 0);
            if (typeof r.jitter === "number") {
              jitterMs = Number((r.jitter * 1000).toFixed(2));
            }
          } else if (r.type === "transport") {
            if (typeof r.iceState === "string") recvIceState = r.iceState;
            if (typeof r.dtlsState === "string") recvDtlsState = r.dtlsState;
          }
        });
      } catch {
        // Ignore closed transport stats error
      }
    }

    const now = Date.now();
    let bitrateSentKbps: number | null = null;
    let bitrateReceivedKbps: number | null = null;
    let packetLossRatio: number | null = null;

    if (this.prevSample) {
      const dtSec = Math.max(0.1, (now - this.prevSample.ts) / 1000);
      bitrateSentKbps = Number((((bytesSent - this.prevSample.bytesSent) * 8) / 1000 / dtSec).toFixed(1));
      bitrateReceivedKbps = Number(
        (((bytesReceived - this.prevSample.bytesReceived) * 8) / 1000 / dtSec).toFixed(1)
      );
      const totalDelta = packetsSent + packetsReceived - this.prevSample.packetsTotal;
      const lostDelta = Math.max(0, packetsLost - this.prevSample.packetsLost);
      if (totalDelta + lostDelta > 0) {
        packetLossRatio = Number((lostDelta / (totalDelta + lostDelta)).toFixed(4));
      } else {
        packetLossRatio = 0;
      }
    }

    this.prevSample = {
      ts: now,
      bytesSent,
      bytesReceived,
      packetsTotal: packetsSent + packetsReceived,
      packetsLost
    };

    this.lastDiagnostics = {
      ...this.buildEmptyDiagnostics(),
      sendIceState,
      sendDtlsState,
      recvIceState,
      recvDtlsState,
      rttMs,
      packetLossRatio,
      jitterMs,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsReceived,
      bitrateSentKbps,
      bitrateReceivedKbps,
      sampledAt: new Date(now).toISOString()
    };

    this.updateMediaPhaseFromTransports();
    this.emit();
    return this.lastDiagnostics;
  }

  public async leave(): Promise<void> {
    this.leaving = true;
    try {
      if (this.signaling && this.wsState === "connected") {
        await this.signaling.request("room.leave", { reason: "client_leave" }, 3000);
      }
    } catch {
      // Proceed with local teardown even if server closed socket already
    } finally {
      this.logEvent("info", "room.left", "Left voice room and released WebRTC resources.");
      this.cleanupResources(true);
      this.wsState = "disconnected";
      this.mediaPhase = "disconnected";
      this.emit();
    }
  }

  private cleanupResources(clearIdentity: boolean): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.prevSample = null;

    for (const { consumer } of this.consumers.values()) {
      if (!consumer.closed) consumer.close();
    }
    this.consumers.clear();
    this.remoteStreams.clear();

    if (this.localProducer && !this.localProducer.closed) {
      this.localProducer.close();
    }
    this.localProducer = null;

    if (this.localTrack) {
      this.localTrack.stop();
      this.localTrack = null;
    }

    if (this.sendTransport && !this.sendTransport.closed) {
      this.sendTransport.close();
    }
    this.sendTransport = null;
    this.sendTransportState = "not_created";

    if (this.recvTransport && !this.recvTransport.closed) {
      this.recvTransport.close();
    }
    this.recvTransport = null;
    this.recvTransportState = "not_created";

    this.signaling?.close();
    this.signaling = null;
    this.device = null;
    this.isMuted = false;

    if (clearIdentity) {
      this.participants.clear();
      this.aiStates.clear();
      this.aiTranscripts = [];
      this.aiUsage.clear();
      this.localParticipantId = null;
      this.localDisplayName = null;
      this.permissions = null;
      this.roomId = null;
      this.lastDiagnostics = this.buildEmptyDiagnostics();
    }
  }
}
