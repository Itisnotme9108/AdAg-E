import { Device, types as mediasoupClientTypes } from "mediasoup-client";
import { SignalingClient } from "./signaling.js";
import {
  type ConnectOptions,
  type ConnectionQualityReport,
  type ConnectionState,
  type ConnectionStatsSnapshot,
  type NetworkQualityLevel,
  type ParticipantInfo,
  type ParticipantPermissions,
  type SpeakerVolumeInfo,
  type YourVoiceClientOptions,
  YourVoiceError,
  type YourVoiceEventMap
} from "./types.js";

type ListenerMap = {
  [K in keyof YourVoiceEventMap]: Set<YourVoiceEventMap[K]>;
};

interface JoinedRoomResponse {
  roomId: string;
  participantId: string;
  externalUserId: string;
  displayName: string;
  permissions: ParticipantPermissions;
  routerRtpCapabilities: mediasoupClientTypes.RtpCapabilities;
  peers: Array<{
    participantId: string;
    externalUserId: string;
    displayName: string;
    muted: boolean;
    producers: Array<{ producerId: string; kind: string }>;
  }>;
}

interface TransportCreatedResponse {
  direction: "send" | "recv";
  transportId: string;
  iceParameters: mediasoupClientTypes.IceParameters;
  iceCandidates: mediasoupClientTypes.IceCandidate[];
  dtlsParameters: mediasoupClientTypes.DtlsParameters;
}

interface ConsumerCreatedResponse {
  consumerId: string;
  producerId: string;
  producerPeerId: string;
  kind: "audio";
  rtpParameters: mediasoupClientTypes.RtpParameters;
  producerPaused: boolean;
}

function parseJwtExpiryMs(token: string): number | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = typeof atob === "function" ? atob(padded) : "";
    if (!decoded) return undefined;
    const claims = JSON.parse(decoded) as { exp?: number };
    return typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export class YourVoiceClient {
  private readonly options: YourVoiceClientOptions;
  private signaling: SignalingClient | null = null;
  private device: Device | null = null;
  private sendTransport: mediasoupClientTypes.Transport | null = null;
  private recvTransport: mediasoupClientTypes.Transport | null = null;
  private localTrack: MediaStreamTrack | null = null;
  private localProducer: mediasoupClientTypes.Producer | null = null;
  private consumers = new Map<
    string,
    { consumer: mediasoupClientTypes.Consumer; participantId: string }
  >();
  private remoteStreams = new Map<string, MediaStream>();
  private participants = new Map<string, ParticipantInfo>();

  private connectionState: ConnectionState = "disconnected";
  private roomId: string | null = null;
  private localParticipantId: string | null = null;
  private permissions: ParticipantPermissions | null = null;
  private leaving = false;
  private wasPublishing = false;
  private localMuted = false;

  private lastConnectOpts: ConnectOptions | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  private prevPacketsTotal = 0;
  private prevPacketsLost = 0;

  private listeners: ListenerMap = {
    connectionStateChanged: new Set(),
    participantJoined: new Set(),
    participantLeft: new Set(),
    participantMuted: new Set(),
    participantUnmuted: new Set(),
    activeSpeaker: new Set(),
    volumeIndicator: new Set(),
    connectionQuality: new Set(),
    tokenWillExpire: new Set(),
    trackSubscribed: new Set(),
    trackUnsubscribed: new Set(),
    roomClosed: new Set(),
    error: new Set()
  };

  constructor(options: YourVoiceClientOptions = {}) {
    this.options = options;
  }

  public on<K extends keyof YourVoiceEventMap>(
    event: K,
    handler: YourVoiceEventMap[K]
  ): () => void {
    this.listeners[event].add(handler);
    return () => this.off(event, handler);
  }

  public off<K extends keyof YourVoiceEventMap>(
    event: K,
    handler: YourVoiceEventMap[K]
  ): void {
    this.listeners[event].delete(handler);
  }

  private emit<K extends keyof YourVoiceEventMap>(
    event: K,
    ...args: Parameters<YourVoiceEventMap[K]>
  ): void {
    for (const handler of this.listeners[event]) {
      (handler as (...a: unknown[]) => void)(...args);
    }
  }

  private setConnectionState(state: ConnectionState): void {
    if (this.connectionState !== state) {
      this.connectionState = state;
      this.emit("connectionStateChanged", state);
    }
  }

  public getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  public getParticipants(): ParticipantInfo[] {
    return Array.from(this.participants.values());
  }

  public getLocalTrack(): MediaStreamTrack | null {
    return this.localTrack;
  }

  public getRemoteStreams(): Map<string, MediaStream> {
    return new Map(this.remoteStreams);
  }

  public getPermissions(): ParticipantPermissions | null {
    return this.permissions;
  }

  public async getAudioInputDevices(): Promise<MediaDeviceInfo[]> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audioinput");
  }

  public async switchMicrophone(deviceId?: string): Promise<MediaStreamTrack> {
    return await this.enableMicrophone(deviceId);
  }

  public async connect(opts: ConnectOptions): Promise<void> {
    if (
      this.connectionState === "connected" ||
      this.connectionState === "connecting" ||
      this.connectionState === "reconnecting"
    ) {
      throw new YourVoiceError("ALREADY_CONNECTED", "Client is already connected or connecting");
    }

    const signalingUrl = opts.signalingUrl ?? this.options.signalingUrl;
    if (!signalingUrl) {
      throw new YourVoiceError(
        "MISSING_SIGNALING_URL",
        "signalingUrl must be provided in constructor or connect()"
      );
    }

    this.leaving = false;
    this.reconnectAttempts = 0;
    this.lastConnectOpts = { ...opts, signalingUrl };
    this.roomId = opts.roomId;
    this.setConnectionState("connecting");

    await this.performConnect(this.lastConnectOpts, false);
  }

  private async performConnect(
    opts: ConnectOptions,
    isReconnect: boolean
  ): Promise<void> {
    const signalingUrl = opts.signalingUrl ?? this.options.signalingUrl!;
    try {
      const signaling = new SignalingClient(
        (type, payload) => this.handleServerEvent(type, payload),
        (reason) => {
          if (!this.leaving) {
            this.handleUnexpectedDisconnect(reason);
          }
        }
      );
      this.signaling = signaling;

      await signaling.connect(signalingUrl);

      const joined = await signaling.request<JoinedRoomResponse>("room.join", {
        roomId: opts.roomId,
        token: opts.token
      });

      this.localParticipantId = joined.participantId;
      this.permissions = joined.permissions;

      this.participants.set(joined.participantId, {
        participantId: joined.participantId,
        externalUserId: joined.externalUserId,
        displayName: joined.displayName,
        muted: this.localMuted,
        isLocal: true,
        producerIds: []
      });

      const device = new Device();
      await device.load({ routerRtpCapabilities: joined.routerRtpCapabilities });
      this.device = device;

      const iceServers = opts.iceServers ?? this.options.iceServers ?? [];
      const iceTransportPolicy =
        opts.iceTransportPolicy ?? this.options.iceTransportPolicy;

      if (joined.permissions.publishAudio) {
        this.sendTransport = await this.createTransport(
          "send",
          iceServers,
          iceTransportPolicy
        );
      }
      if (joined.permissions.subscribeAudio) {
        this.recvTransport = await this.createTransport(
          "recv",
          iceServers,
          iceTransportPolicy
        );
      }

      for (const peer of joined.peers) {
        const info: ParticipantInfo = {
          participantId: peer.participantId,
          externalUserId: peer.externalUserId,
          displayName: peer.displayName,
          muted: peer.muted,
          isLocal: false,
          producerIds: peer.producers.map((p) => p.producerId)
        };
        this.participants.set(peer.participantId, info);
        this.emit("participantJoined", info);

        if (joined.permissions.subscribeAudio) {
          for (const prod of peer.producers) {
            if (prod.kind === "audio") {
              await this.consumeProducer(prod.producerId);
            }
          }
        }
      }

      this.reconnectAttempts = 0;
      this.setConnectionState("connected");
      this.scheduleTokenExpiryWarning(opts);
      this.startQualityMonitor();

      if (isReconnect && this.wasPublishing && this.localTrack && joined.permissions.publishAudio) {
        await this.publishAudio(this.localTrack);
        if (this.localMuted) {
          await this.mute();
        }
      }
    } catch (err) {
      const yvErr =
        err instanceof YourVoiceError
          ? err
          : new YourVoiceError(
              "CONNECT_FAILED",
              err instanceof Error ? err.message : String(err)
            );
      this.cleanupMedia(!isReconnect);
      this.signaling?.close();
      this.signaling = null;
      if (!isReconnect) {
        this.setConnectionState("error");
      }
      this.emit("error", yvErr);
      throw yvErr;
    }
  }

  private handleUnexpectedDisconnect(reason: string): void {
    this.stopTimers();
    this.cleanupMedia(false);
    this.signaling = null;

    const autoReconnect = this.options.autoReconnect ?? true;
    const maxAttempts = this.options.maxReconnectAttempts ?? 5;
    const nonRecoverable =
      reason.includes("Disconnected by") ||
      reason.includes("kicked") ||
      reason.includes("banned") ||
      reason.includes("Replaced by new connection");

    if (!autoReconnect || nonRecoverable || !this.lastConnectOpts || this.reconnectAttempts >= maxAttempts) {
      this.cleanupMedia(true);
      this.setConnectionState("disconnected");
      this.emit(
        "error",
        new YourVoiceError("DISCONNECTED", `Signaling disconnected: ${reason}`)
      );
      return;
    }

    this.reconnectAttempts += 1;
    const baseDelay = this.options.reconnectBaseDelayMs ?? 500;
    const delayMs = Math.min(10_000, baseDelay * 2 ** (this.reconnectAttempts - 1));
    this.setConnectionState("reconnecting");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.leaving || !this.lastConnectOpts) return;
      void this.performConnect(this.lastConnectOpts, true).catch(() => {
        if (!this.leaving) {
          this.handleUnexpectedDisconnect("reconnect_attempt_failed");
        }
      });
    }, delayMs);
  }

  private scheduleTokenExpiryWarning(opts: ConnectOptions): void {
    if (this.tokenExpiryTimer) {
      clearTimeout(this.tokenExpiryTimer);
      this.tokenExpiryTimer = null;
    }
    const expiresAtMs =
      typeof opts.tokenExpiresAt === "number"
        ? opts.tokenExpiresAt
        : typeof opts.tokenExpiresAt === "string"
          ? Date.parse(opts.tokenExpiresAt)
          : parseJwtExpiryMs(opts.token);

    if (!expiresAtMs || Number.isNaN(expiresAtMs)) return;

    const remainingMs = expiresAtMs - Date.now();
    if (remainingMs <= 0) return;

    const leadMs = Math.min(60_000, Math.round(remainingMs * 0.2));
    const triggerInMs = Math.max(500, remainingMs - leadMs);

    this.tokenExpiryTimer = setTimeout(() => {
      this.tokenExpiryTimer = null;
      if (this.leaving || !this.roomId) return;
      const payload = { roomId: this.roomId, expiresAt: expiresAtMs };
      this.emit("tokenWillExpire", payload);
      if (this.options.onTokenWillExpire) {
        void Promise.resolve(this.options.onTokenWillExpire(payload))
          .then((freshToken) => {
            if (typeof freshToken === "string" && freshToken.trim()) {
              return this.renewToken(freshToken.trim());
            }
            return undefined;
          })
          .catch((err) => {
            this.emit(
              "error",
              err instanceof YourVoiceError
                ? err
                : new YourVoiceError("TOKEN_REFRESH_FAILED", String(err))
            );
          });
      }
    }, triggerInMs);
  }

  public async renewToken(newToken: string): Promise<void> {
    if (!this.lastConnectOpts) {
      throw new YourVoiceError("NOT_CONNECTED", "Client has no active room session");
    }
    this.lastConnectOpts = { ...this.lastConnectOpts, token: newToken };
    if (this.signaling && this.connectionState === "connected") {
      const resp = await this.signaling.request<{ expiresAt?: string }>("token.refresh", {
        token: newToken
      });
      this.scheduleTokenExpiryWarning({
        ...this.lastConnectOpts,
        tokenExpiresAt: resp.expiresAt
      });
    }
  }

  private startQualityMonitor(): void {
    if (this.qualityTimer) {
      clearInterval(this.qualityTimer);
      this.qualityTimer = null;
    }
    const intervalMs = this.options.qualityCheckIntervalMs ?? 2500;
    if (intervalMs <= 0) return;

    this.prevPacketsTotal = 0;
    this.prevPacketsLost = 0;

    this.qualityTimer = setInterval(() => {
      if (this.connectionState !== "connected") return;
      void this.getConnectionStats()
        .then((snap) => {
          const report = this.computeQualityReport(snap);
          this.emit("connectionQuality", report);
        })
        .catch(() => {});
    }, intervalMs);
  }

  private computeQualityReport(snap: ConnectionStatsSnapshot): ConnectionQualityReport {
    const total = snap.packetsSent + snap.packetsReceived;
    const lost = snap.packetsLost ?? 0;
    const deltaTotal = Math.max(0, total - this.prevPacketsTotal);
    const deltaLost = Math.max(0, lost - this.prevPacketsLost);
    this.prevPacketsTotal = total;
    this.prevPacketsLost = lost;

    const lossRatio = deltaTotal + deltaLost > 0 ? deltaLost / (deltaTotal + deltaLost) : 0;
    const rtt = snap.rttMs;

    let quality: NetworkQualityLevel = "unknown";
    if (total === 0 && rtt === undefined) {
      quality = "unknown";
    } else if (lossRatio < 0.01 && (rtt === undefined || rtt < 150)) {
      quality = "excellent";
    } else if (lossRatio < 0.03 && (rtt === undefined || rtt < 300)) {
      quality = "good";
    } else if (lossRatio < 0.08 && (rtt === undefined || rtt < 600)) {
      quality = "poor";
    } else {
      quality = "bad";
    }

    return {
      quality,
      rttMs: rtt,
      packetLossRatio: Number(lossRatio.toFixed(4)),
      jitterMs: snap.jitterMs
    };
  }

  private async createTransport(
    direction: "send" | "recv",
    iceServers: RTCIceServer[],
    iceTransportPolicy?: RTCIceTransportPolicy
  ): Promise<mediasoupClientTypes.Transport> {
    if (!this.signaling || !this.device) {
      throw new YourVoiceError("NOT_READY", "Signaling and Device must be initialized");
    }

    const data = await this.signaling.request<TransportCreatedResponse>(
      "transport.create",
      { direction }
    );

    const transportOpts: mediasoupClientTypes.TransportOptions = {
      id: data.transportId,
      iceParameters: data.iceParameters,
      iceCandidates: data.iceCandidates,
      dtlsParameters: data.dtlsParameters,
      iceServers,
      ...(iceTransportPolicy ? { iceTransportPolicy } : {})
    };

    const transport =
      direction === "send"
        ? this.device.createSendTransport(transportOpts)
        : this.device.createRecvTransport(transportOpts);

    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      this.signaling!.request("transport.connect", {
        transportId: transport.id,
        dtlsParameters
      })
        .then(() => callback())
        .catch((err) => errback(err));
    });

    transport.on("connectionstatechange", (state) => {
      if (state === "failed" && !this.leaving && (this.options.autoReconnect ?? true)) {
        void this.tryIceRestart(transport);
      }
    });

    if (direction === "send") {
      transport.on("produce", ({ kind, rtpParameters, appData }, callback, errback) => {
        if (kind !== "audio") {
          errback(new Error("Only audio tracks are supported"));
          return;
        }
        this.signaling!.request<{ producerId: string }>("producer.create", {
          transportId: transport.id,
          kind: "audio",
          rtpParameters,
          appData
        })
          .then(({ producerId }) => callback({ id: producerId }))
          .catch((err) => errback(err));
      });
    }

    return transport;
  }

  private async tryIceRestart(transport: mediasoupClientTypes.Transport): Promise<void> {
    if (!this.signaling || this.connectionState !== "connected") return;
    try {
      const { iceParameters } = await this.signaling.request<{
        iceParameters: mediasoupClientTypes.IceParameters;
      }>("transport.restartIce", { transportId: transport.id });
      await transport.restartIce({ iceParameters });
    } catch {
      // If ICE restart fails, trigger signaling reconnect when available
      if (!this.leaving) {
        this.signaling?.close();
        this.handleUnexpectedDisconnect("ice_restart_failed");
      }
    }
  }

  public async enableMicrophone(deviceId?: string): Promise<MediaStreamTrack> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new YourVoiceError(
        "MEDIA_UNAVAILABLE",
        "navigator.mediaDevices.getUserMedia is not available in this environment"
      );
    }

    const stream = await navigator.mediaDevices.getUserMedia({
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

    const track = stream.getAudioTracks()[0];
    if (!track) {
      throw new YourVoiceError("NO_AUDIO_TRACK", "Microphone stream returned no audio track");
    }

    if (this.localTrack && this.localTrack !== track) {
      this.localTrack.stop();
    }
    this.localTrack = track;

    if (this.localProducer && !this.localProducer.closed) {
      await this.localProducer.replaceTrack({ track });
    }

    return track;
  }

  public async publishAudio(track?: MediaStreamTrack): Promise<string> {
    if (this.connectionState !== "connected" || !this.sendTransport) {
      throw new YourVoiceError(
        "CANNOT_PUBLISH",
        "Must be connected with publishAudio permission before publishing"
      );
    }

    const audioTrack = track ?? this.localTrack ?? (await this.enableMicrophone());
    if (audioTrack.kind !== "audio") {
      throw new YourVoiceError("AUDIO_ONLY", "YourVoice v1 supports audio tracks only");
    }
    this.localTrack = audioTrack;

    if (this.localProducer && !this.localProducer.closed) {
      this.wasPublishing = true;
      return this.localProducer.id;
    }

    const producer = await this.sendTransport.produce({
      track: audioTrack,
      codecOptions: {
        opusStereo: false,
        opusDtx: true
      }
    });
    this.localProducer = producer;
    this.wasPublishing = true;

    if (this.localParticipantId) {
      const localPeer = this.participants.get(this.localParticipantId);
      if (localPeer && !localPeer.producerIds.includes(producer.id)) {
        localPeer.producerIds.push(producer.id);
      }
    }

    return producer.id;
  }

  private async consumeProducer(producerId: string): Promise<void> {
    if (!this.signaling || !this.device || !this.recvTransport) return;

    const data = await this.signaling.request<ConsumerCreatedResponse>(
      "consumer.create",
      {
        transportId: this.recvTransport.id,
        producerId,
        rtpCapabilities: this.device.rtpCapabilities
      }
    );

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
    this.remoteStreams.set(data.producerPeerId, stream);

    const peer = this.participants.get(data.producerPeerId);
    if (peer && !peer.producerIds.includes(data.producerId)) {
      peer.producerIds.push(data.producerId);
    }

    this.emit("trackSubscribed", {
      participantId: data.producerPeerId,
      externalUserId: peer?.externalUserId,
      displayName: peer?.displayName,
      consumerId: consumer.id,
      producerId: data.producerId,
      track: consumer.track,
      stream
    });
  }

  public async mute(): Promise<void> {
    this.localMuted = true;
    if (this.localProducer && !this.localProducer.closed) {
      this.localProducer.pause();
    }
    if (this.localTrack) {
      this.localTrack.enabled = false;
    }
    if (this.signaling && this.connectionState === "connected") {
      await this.signaling.request("participant.muted", {
        ...(this.localProducer ? { producerId: this.localProducer.id } : {})
      });
    }
    if (this.localParticipantId) {
      const p = this.participants.get(this.localParticipantId);
      if (p) p.muted = true;
      this.emit("participantMuted", { participantId: this.localParticipantId });
    }
  }

  public async unmute(): Promise<void> {
    this.localMuted = false;
    if (this.localProducer && !this.localProducer.closed) {
      this.localProducer.resume();
    }
    if (this.localTrack) {
      this.localTrack.enabled = true;
    }
    if (this.signaling && this.connectionState === "connected") {
      await this.signaling.request("participant.unmuted", {
        ...(this.localProducer ? { producerId: this.localProducer.id } : {})
      });
    }
    if (this.localParticipantId) {
      const p = this.participants.get(this.localParticipantId);
      if (p) p.muted = false;
      this.emit("participantUnmuted", { participantId: this.localParticipantId });
    }
  }

  public async leave(): Promise<void> {
    this.leaving = true;
    this.wasPublishing = false;
    this.localMuted = false;
    this.stopTimers();
    try {
      if (this.signaling && this.connectionState === "connected") {
        await this.signaling.request("room.leave", { reason: "client_leave" });
      }
    } catch {
      // Ignore signaling errors while tearing down
    } finally {
      this.cleanupMedia(true);
      this.signaling?.close();
      this.signaling = null;
      this.setConnectionState("disconnected");
    }
  }

  public async getConnectionStats(): Promise<ConnectionStatsSnapshot> {
    let bytesSent = 0;
    let packetsSent = 0;
    let bytesReceived = 0;
    let packetsReceived = 0;
    let packetsLost = 0;
    let rttMs: number | undefined;
    let jitterMs: number | undefined;

    if (this.sendTransport) {
      const stats = await this.sendTransport.getStats();
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === "outbound-rtp" && report.kind === "audio") {
          bytesSent += Number(report.bytesSent ?? 0);
          packetsSent += Number(report.packetsSent ?? 0);
        } else if (
          report.type === "candidate-pair" &&
          (report.nominated || report.state === "succeeded") &&
          typeof report.currentRoundTripTime === "number"
        ) {
          rttMs = Math.round(report.currentRoundTripTime * 1000);
        }
      });
    }

    if (this.recvTransport) {
      const stats = await this.recvTransport.getStats();
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === "inbound-rtp" && report.kind === "audio") {
          bytesReceived += Number(report.bytesReceived ?? 0);
          packetsReceived += Number(report.packetsReceived ?? 0);
          packetsLost += Number(report.packetsLost ?? 0);
          if (typeof report.jitter === "number") {
            jitterMs = Number((report.jitter * 1000).toFixed(2));
          }
        }
      });
    }

    return {
      sendIceState: this.sendTransport?.connectionState,
      recvIceState: this.recvTransport?.connectionState,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsReceived,
      packetsLost,
      rttMs,
      jitterMs
    };
  }

  private handleServerEvent(type: string, payload: Record<string, unknown>): void {
    switch (type) {
      case "participant.joined": {
        const participantId = String(payload.participantId);
        const info: ParticipantInfo = {
          participantId,
          externalUserId: String(payload.externalUserId ?? participantId),
          displayName: String(payload.displayName ?? "Participant"),
          muted: Boolean(payload.muted),
          isLocal: false,
          producerIds: []
        };
        this.participants.set(participantId, info);
        this.emit("participantJoined", info);
        return;
      }

      case "participant.left": {
        const participantId = String(payload.participantId);
        this.participants.delete(participantId);
        this.remoteStreams.delete(participantId);
        for (const [cid, entry] of this.consumers.entries()) {
          if (entry.participantId === participantId) {
            if (!entry.consumer.closed) entry.consumer.close();
            this.consumers.delete(cid);
            this.emit("trackUnsubscribed", { participantId, consumerId: cid });
          }
        }
        this.emit("participantLeft", {
          participantId,
          reason: payload.reason ? String(payload.reason) : undefined
        });
        return;
      }

      case "producer.created": {
        const producerId = String(payload.producerId);
        const participantId = String(payload.participantId);
        if (participantId !== this.localParticipantId && this.permissions?.subscribeAudio) {
          void this.consumeProducer(producerId).catch((err) => {
            this.emit(
              "error",
              err instanceof YourVoiceError
                ? err
                : new YourVoiceError("CONSUME_FAILED", String(err))
            );
          });
        }
        return;
      }

      case "participant.muted": {
        const participantId = String(payload.participantId);
        const p = this.participants.get(participantId);
        if (p) p.muted = true;
        this.emit("participantMuted", { participantId });
        return;
      }

      case "participant.unmuted": {
        const participantId = String(payload.participantId);
        const p = this.participants.get(participantId);
        if (p) p.muted = false;
        this.emit("participantUnmuted", { participantId });
        return;
      }

      case "activeSpeaker": {
        const speakers = Array.isArray(payload.speakers)
          ? (payload.speakers as SpeakerVolumeInfo[])
          : [];
        this.emit("activeSpeaker", { speakers });
        return;
      }

      case "volumeIndicator": {
        const speakers = Array.isArray(payload.speakers)
          ? (payload.speakers as SpeakerVolumeInfo[])
          : [];
        this.emit("volumeIndicator", { speakers });
        return;
      }

      case "room.closed": {
        const roomId = String(payload.roomId ?? this.roomId ?? "");
        const reason = String(payload.reason ?? "room_closed");
        this.leaving = true;
        this.wasPublishing = false;
        this.stopTimers();
        this.cleanupMedia(true);
        this.signaling?.close();
        this.signaling = null;
        this.setConnectionState("disconnected");
        this.emit("roomClosed", { roomId, reason });
        return;
      }

      case "error": {
        this.emit(
          "error",
          new YourVoiceError(
            String(payload.code ?? "SERVER_ERROR"),
            String(payload.message ?? "Server signaling error"),
            payload.details
          )
        );
        return;
      }
    }
  }

  private stopTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tokenExpiryTimer) {
      clearTimeout(this.tokenExpiryTimer);
      this.tokenExpiryTimer = null;
    }
    if (this.qualityTimer) {
      clearInterval(this.qualityTimer);
      this.qualityTimer = null;
    }
  }

  private cleanupMedia(stopLocalTrack: boolean): void {
    for (const { consumer } of this.consumers.values()) {
      if (!consumer.closed) consumer.close();
    }
    this.consumers.clear();
    this.remoteStreams.clear();

    if (this.localProducer && !this.localProducer.closed) {
      this.localProducer.close();
    }
    this.localProducer = null;

    if (stopLocalTrack && this.localTrack) {
      this.localTrack.stop();
      this.localTrack = null;
    }

    if (this.sendTransport && !this.sendTransport.closed) {
      this.sendTransport.close();
    }
    this.sendTransport = null;

    if (this.recvTransport && !this.recvTransport.closed) {
      this.recvTransport.close();
    }
    this.recvTransport = null;

    this.device = null;
    this.participants.clear();
    this.localParticipantId = null;
    this.permissions = null;
    if (stopLocalTrack) {
      this.roomId = null;
    }
  }
}
