import crypto from "node:crypto";
import type { types as mediasoupTypes } from "mediasoup";
import type { MediaConfig } from "../config.js";
import { logger } from "../logger.js";
import { MetricsRegistry } from "../metrics.js";
import type { ParticipantPermissions } from "../types/protocol.js";
import { AIMediaBridge, type AIMediaBridgeSession } from "./aiBridge.js";
import { WorkerManager } from "./workerManager.js";

export interface PeerState {
  connectionId: string;
  participantId: string;
  externalUserId: string;
  displayName: string;
  projectId: string;
  roomId: string;
  sessionId: string;
  workerPid: number;
  permissions: ParticipantPermissions;
  joinedAt: number;
  muted: boolean;
  transports: Map<string, mediasoupTypes.WebRtcTransport>;
  producers: Map<string, mediasoupTypes.Producer>;
  consumers: Map<string, mediasoupTypes.Consumer>;
  sendTransportId?: string;
  recvTransportId?: string;
}

export interface SpeakerVolume {
  participantId: string;
  externalUserId?: string;
  volume: number;
}

export interface RoomState {
  roomId: string;
  projectId: string;
  workerPid: number;
  maxParticipants: number;
  expiresAtMs: number;
  router: mediasoupTypes.Router;
  workerRouters: Map<number, mediasoupTypes.Router>;
  pipedProducers: Set<string>;
  audioLevelObserver: mediasoupTypes.AudioLevelObserver;
  peers: Map<string, PeerState>;
  producerOwners: Map<string, string>;
}

export interface IceServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export class RoomManager {
  private rooms = new Map<string, RoomState>();
  private pendingRoomCreations = new Map<string, Promise<RoomState>>();
  private onActiveSpeakers?: (roomId: string, speakers: SpeakerVolume[]) => void;
  public readonly aiBridge = new AIMediaBridge();

  constructor(
    private readonly config: MediaConfig,
    private readonly workerManager: WorkerManager,
    private readonly metrics: MetricsRegistry
  ) {}

  public setOnActiveSpeakers(
    handler: (roomId: string, speakers: SpeakerVolume[]) => void
  ): void {
    this.onActiveSpeakers = handler;
  }

  public async getOrCreateRoom(params: {
    roomId: string;
    projectId: string;
    maxParticipants: number;
    expiresAtIso: string;
  }): Promise<RoomState> {
    const existing = this.rooms.get(params.roomId);
    if (existing) {
      if (existing.projectId !== params.projectId) {
        throw new Error("Project mismatch for existing room");
      }
      if (existing.router.closed) {
        this.rooms.delete(params.roomId);
      } else if (Date.now() > existing.expiresAtMs) {
        await this.closeRoom(params.roomId);
        throw new Error("ROOM_EXPIRED");
      } else {
        return existing;
      }
    }

    const inFlight = this.pendingRoomCreations.get(params.roomId);
    if (inFlight) {
      const room = await inFlight;
      if (room.projectId !== params.projectId) {
        throw new Error("Project mismatch for existing room");
      }
      return room;
    }

    const creation = (async () => {
      const { router, workerPid } = await this.workerManager.createAudioRouterWithPid();
      const audioLevelObserver = await router.createAudioLevelObserver({
        maxEntries: 3,
        threshold: -55,
        interval: 400
      });
      const room: RoomState = {
        roomId: params.roomId,
        projectId: params.projectId,
        workerPid,
        maxParticipants: params.maxParticipants,
        expiresAtMs: Date.parse(params.expiresAtIso),
        router,
        workerRouters: new Map([[workerPid, router]]),
        pipedProducers: new Set(),
        audioLevelObserver,
        peers: new Map(),
        producerOwners: new Map()
      };

      audioLevelObserver.on("volumes", (volumes) => {
        const speakers: SpeakerVolume[] = [];
        for (const v of volumes) {
          const pid = room.producerOwners.get(v.producer.id);
          if (!pid) continue;
          const peer = room.peers.get(pid);
          speakers.push({
            participantId: pid,
            externalUserId: peer?.externalUserId,
            volume: v.volume
          });
        }
        this.onActiveSpeakers?.(room.roomId, speakers);
      });

      audioLevelObserver.on("silence", () => {
        this.onActiveSpeakers?.(room.roomId, []);
      });

      this.rooms.set(params.roomId, room);

      logger.info("Audio router created for room", {
        roomId: params.roomId,
        projectId: params.projectId,
        workerPid
      });
      return room;
    })();

    this.pendingRoomCreations.set(params.roomId, creation);
    try {
      return await creation;
    } finally {
      this.pendingRoomCreations.delete(params.roomId);
    }
  }

  public getRoom(roomId: string): RoomState | undefined {
    return this.rooms.get(roomId);
  }

  public getActiveRoomIds(): string[] {
    return Array.from(this.rooms.keys());
  }

  public getRoomsByWorkerPid(workerPid: number): RoomState[] {
    return Array.from(this.rooms.values()).filter(
      (r) => r.workerPid === workerPid || r.workerRouters.has(workerPid)
    );
  }

  public getProjectPeerCount(projectId: string): number {
    let count = 0;
    for (const room of this.rooms.values()) {
      if (room.projectId === projectId) {
        count += room.peers.size;
      }
    }
    return count;
  }

  public getPeerRouter(room: RoomState, peer: PeerState): mediasoupTypes.Router {
    return room.workerRouters.get(peer.workerPid) ?? room.router;
  }

  public async ensureProducerPipedToWorker(
    room: RoomState,
    producerId: string,
    sourceWorkerPid: number,
    targetWorkerPid: number
  ): Promise<void> {
    if (sourceWorkerPid === targetWorkerPid) return;
    const pipeKey = `${producerId}->${targetWorkerPid}`;
    if (room.pipedProducers.has(pipeKey)) return;

    const sourceRouter = room.workerRouters.get(sourceWorkerPid);
    const targetRouter = room.workerRouters.get(targetWorkerPid);
    if (!sourceRouter || !targetRouter) {
      throw new Error("Source or target worker router missing for pipeToRouter");
    }
    await sourceRouter.pipeToRouter({
      producerId,
      router: targetRouter,
      enableRtx: false
    });
    room.pipedProducers.add(pipeKey);
    logger.info("Piped audio producer across mediasoup workers", {
      roomId: room.roomId,
      producerId,
      sourceWorkerPid,
      targetWorkerPid
    });
  }

  private async pickWorkerRouterForPeer(
    room: RoomState,
    forceOverflowWorker = false
  ): Promise<{ router: mediasoupTypes.Router; workerPid: number }> {
    const countsByPid = new Map<number, number>();
    for (const pid of room.workerRouters.keys()) {
      countsByPid.set(pid, 0);
    }
    for (const p of room.peers.values()) {
      countsByPid.set(p.workerPid, (countsByPid.get(p.workerPid) ?? 0) + 1);
    }

    if (!forceOverflowWorker) {
      for (const [pid, count] of countsByPid.entries()) {
        if (count < this.config.maxPeersPerWorker) {
          return { router: room.workerRouters.get(pid)!, workerPid: pid };
        }
      }
    }

    const existingPids = new Set(room.workerRouters.keys());
    const { router, workerPid } = await this.workerManager.createAudioRouterOnOtherWorker(
      existingPids
    );
    if (!room.workerRouters.has(workerPid)) {
      room.workerRouters.set(workerPid, router);
    } else if (router !== room.workerRouters.get(workerPid)) {
      router.close();
    }
    return { router: room.workerRouters.get(workerPid)!, workerPid };
  }

  private closePeerMediaResources(peer: PeerState): void {
    for (const consumer of peer.consumers.values()) {
      if (!consumer.closed) consumer.close();
    }
    for (const producer of peer.producers.values()) {
      if (!producer.closed) producer.close();
    }
    for (const transport of peer.transports.values()) {
      if (!transport.closed) transport.close();
    }
    peer.consumers.clear();
    peer.producers.clear();
    peer.transports.clear();
    peer.sendTransportId = undefined;
    peer.recvTransportId = undefined;
  }

  public async collectPeerByteStats(
    peer: PeerState
  ): Promise<{ audioBytesSent: number; audioBytesReceived: number }> {
    let audioBytesSent = 0;
    let audioBytesReceived = 0;
    for (const [tid, transport] of peer.transports.entries()) {
      if (transport.closed) continue;
      try {
        const stats = await transport.getStats();
        for (const s of stats) {
          const stat = s as unknown as Record<string, unknown>;
          if (tid === peer.sendTransportId) {
            audioBytesSent += Number(stat.rtpBytesReceived ?? stat.bytesReceived ?? 0);
          } else if (tid === peer.recvTransportId) {
            audioBytesReceived += Number(stat.rtpBytesSent ?? stat.bytesSent ?? 0);
          }
        }
      } catch {
        // Transport may already be closing
      }
    }
    return {
      audioBytesSent: Math.max(0, Math.round(audioBytesSent)),
      audioBytesReceived: Math.max(0, Math.round(audioBytesReceived))
    };
  }

  public async addPeer(
    room: RoomState,
    peerInit: {
      participantId: string;
      externalUserId: string;
      displayName: string;
      projectId: string;
      sessionId: string;
      permissions: ParticipantPermissions;
      forceOverflowWorker?: boolean;
    }
  ): Promise<PeerState> {
    if (Date.now() > room.expiresAtMs) {
      throw new Error("ROOM_EXPIRED");
    }
    if (
      !room.peers.has(peerInit.participantId) &&
      room.peers.size >= room.maxParticipants
    ) {
      throw new Error("ROOM_FULL");
    }

    // If reconnecting with same participantId, clean up previous media resources without closing the room
    const existingPeer = room.peers.get(peerInit.participantId);
    if (existingPeer) {
      this.closePeerMediaResources(existingPeer);
      room.peers.delete(peerInit.participantId);
    }

    const { workerPid } = await this.pickWorkerRouterForPeer(
      room,
      Boolean(peerInit.forceOverflowWorker)
    );

    const peer: PeerState = {
      ...peerInit,
      workerPid,
      connectionId: crypto.randomUUID(),
      roomId: room.roomId,
      joinedAt: Date.now(),
      muted: false,
      transports: new Map(),
      producers: new Map(),
      consumers: new Map()
    };

    room.peers.set(peer.participantId, peer);
    return peer;
  }

  public async createWebRtcTransport(
    room: RoomState,
    peer: PeerState,
    direction: "send" | "recv",
    onStateChange?: (transportId: string, state: string, kind: "ice" | "dtls") => void
  ): Promise<mediasoupTypes.WebRtcTransport> {
    if (direction === "send" && !peer.permissions.publishAudio) {
      throw new Error("PERMISSION_DENIED: publishAudio required");
    }
    if (direction === "recv" && !peer.permissions.subscribeAudio) {
      throw new Error("PERMISSION_DENIED: subscribeAudio required");
    }

    // Clean up prior transport for the same direction to avoid resource leaks
    const priorId = direction === "send" ? peer.sendTransportId : peer.recvTransportId;
    if (priorId) {
      const priorTransport = peer.transports.get(priorId);
      if (priorTransport && !priorTransport.closed) {
        priorTransport.close();
      }
      peer.transports.delete(priorId);
    }

    const listenInfos: mediasoupTypes.TransportListenInfo[] = [
      {
        protocol: "udp",
        ip: this.config.listenIp,
        announcedAddress: this.config.announcedIp
      }
    ];
    if (this.config.enableTcpFallback) {
      listenInfos.push({
        protocol: "tcp",
        ip: this.config.listenIp,
        announcedAddress: this.config.announcedIp
      });
    }

    const peerRouter = this.getPeerRouter(room, peer);
    const transport = await peerRouter.createWebRtcTransport({
      listenInfos,
      enableUdp: true,
      enableTcp: this.config.enableTcpFallback,
      preferUdp: true,
      initialAvailableOutgoingBitrate: 128000,
      appData: {
        participantId: peer.participantId,
        direction
      }
    });

    transport.on("icestatechange", (iceState) => {
      this.metrics.recordIceState(iceState);
      if (iceState === "disconnected" || iceState === "closed") {
        logger.debug("WebRTC ICE state changed", {
          roomId: room.roomId,
          participantId: peer.participantId,
          transportId: transport.id,
          iceState
        });
      }
      onStateChange?.(transport.id, iceState, "ice");
    });

    transport.on("dtlsstatechange", (dtlsState) => {
      this.metrics.recordTransportState(dtlsState);
      if (dtlsState === "failed") {
        this.metrics.connectionFailures += 1;
        logger.warn("WebRTC DTLS failed", {
          roomId: room.roomId,
          participantId: peer.participantId,
          transportId: transport.id
        });
      }
      onStateChange?.(transport.id, dtlsState, "dtls");
    });

    peer.transports.set(transport.id, transport);
    if (direction === "send") {
      peer.sendTransportId = transport.id;
    } else {
      peer.recvTransportId = transport.id;
    }
    return transport;
  }

  public async connectTransport(
    peer: PeerState,
    transportId: string,
    dtlsParameters: mediasoupTypes.DtlsParameters
  ): Promise<void> {
    const transport = peer.transports.get(transportId);
    if (!transport) {
      throw new Error(`Transport ${transportId} not found for participant`);
    }
    await transport.connect({ dtlsParameters });
  }

  public async restartTransportIce(
    peer: PeerState,
    transportId: string
  ): Promise<mediasoupTypes.IceParameters> {
    const transport = peer.transports.get(transportId);
    if (!transport) {
      throw new Error(`Transport ${transportId} not found for participant`);
    }
    return await transport.restartIce();
  }

  public async createAudioProducer(
    peer: PeerState,
    transportId: string,
    rtpParameters: mediasoupTypes.RtpParameters,
    appData?: Record<string, unknown>
  ): Promise<mediasoupTypes.Producer> {
    if (!peer.permissions.publishAudio) {
      throw new Error("PERMISSION_DENIED: publishAudio required");
    }
    const transport = peer.transports.get(transportId);
    if (!transport || peer.sendTransportId !== transportId) {
      throw new Error("Invalid send transport");
    }
    if (peer.producers.size >= 4) {
      throw new Error("PRODUCER_LIMIT_EXCEEDED");
    }

    const producer = await transport.produce({
      kind: "audio",
      rtpParameters,
      appData: {
        ...(appData ?? {}),
        participantId: peer.participantId
      }
    });

    peer.producers.set(producer.id, producer);
    const room = this.rooms.get(peer.roomId);
    if (room) {
      room.producerOwners.set(producer.id, peer.participantId);
      if (!room.audioLevelObserver.closed) {
        void room.audioLevelObserver.addProducer({ producerId: producer.id }).catch(() => {});
      }
    }
    producer.on("transportclose", () => {
      peer.producers.delete(producer.id);
      this.rooms.get(peer.roomId)?.producerOwners.delete(producer.id);
    });

    return producer;
  }

  public async createAudioConsumer(
    room: RoomState,
    consumerPeer: PeerState,
    transportId: string,
    producerId: string,
    rtpCapabilities: mediasoupTypes.RtpCapabilities
  ): Promise<{ consumer: mediasoupTypes.Consumer; producerPeerId: string }> {
    if (!consumerPeer.permissions.subscribeAudio) {
      throw new Error("PERMISSION_DENIED: subscribeAudio required");
    }

    const transport = consumerPeer.transports.get(transportId);
    if (!transport || consumerPeer.recvTransportId !== transportId) {
      throw new Error("Invalid recv transport");
    }

    let ownerPeer: PeerState | undefined;
    let targetProducer: mediasoupTypes.Producer | undefined;
    for (const p of room.peers.values()) {
      const found = p.producers.get(producerId);
      if (found) {
        ownerPeer = p;
        targetProducer = found;
        break;
      }
    }

    if (!ownerPeer || !targetProducer) {
      throw new Error(`Producer ${producerId} not found in room`);
    }
    if (ownerPeer.participantId === consumerPeer.participantId) {
      throw new Error("Cannot consume own audio producer");
    }
    if (targetProducer.kind !== "audio") {
      throw new Error("Only audio producers are supported");
    }

    for (const existingConsumer of consumerPeer.consumers.values()) {
      if (existingConsumer.producerId === producerId && !existingConsumer.closed) {
        return { consumer: existingConsumer, producerPeerId: ownerPeer.participantId };
      }
    }

    if (!room.router.canConsume({ producerId, rtpCapabilities })) {
      throw new Error("Client RTP capabilities incompatible with audio/opus producer");
    }

    await this.ensureProducerPipedToWorker(
      room,
      producerId,
      ownerPeer.workerPid,
      consumerPeer.workerPid
    );

    const consumer = await transport.consume({
      producerId,
      rtpCapabilities,
      paused: true,
      appData: {
        producerPeerId: ownerPeer.participantId
      }
    });

    consumerPeer.consumers.set(consumer.id, consumer);
    consumer.on("transportclose", () => {
      consumerPeer.consumers.delete(consumer.id);
    });
    consumer.on("producerclose", () => {
      consumerPeer.consumers.delete(consumer.id);
    });

    return { consumer, producerPeerId: ownerPeer.participantId };
  }

  public async setPeerMuted(
    peer: PeerState,
    muted: boolean,
    producerId?: string
  ): Promise<void> {
    if (!peer.permissions.muteSelf) {
      throw new Error("PERMISSION_DENIED: muteSelf required");
    }
    peer.muted = muted;
    for (const producer of peer.producers.values()) {
      if (!producerId || producer.id === producerId) {
        if (muted) {
          await producer.pause();
        } else {
          await producer.resume();
        }
      }
    }
  }

  public async removePeer(
    roomId: string,
    participantId: string
  ): Promise<{
    removedPeer?: PeerState;
    roomEmpty: boolean;
    audioBytesSent: number;
    audioBytesReceived: number;
  }> {
    const room = this.rooms.get(roomId);
    if (!room) {
      return { roomEmpty: true, audioBytesSent: 0, audioBytesReceived: 0 };
    }
    const peer = room.peers.get(participantId);
    if (!peer) {
      return { roomEmpty: room.peers.size === 0, audioBytesSent: 0, audioBytesReceived: 0 };
    }

    const { audioBytesSent, audioBytesReceived } = await this.collectPeerByteStats(peer);
    this.closePeerMediaResources(peer);
    room.peers.delete(participantId);

    const roomEmpty = room.peers.size === 0;
    if (roomEmpty) {
      await this.closeRoom(roomId);
    }

    return { removedPeer: peer, roomEmpty, audioBytesSent, audioBytesReceived };
  }

  public async attachAIBridgePeer(params: {
    roomId: string;
    projectId: string;
    participantId: string;
    externalUserId: string;
    displayName: string;
    sessionId: string;
    maxParticipants: number;
    expiresAtIso: string;
    targetIp: string;
    targetRtpPort: number;
    ssrc?: number;
  }): Promise<{
    room: RoomState;
    peer: PeerState;
    bridge: AIMediaBridgeSession;
    producerId: string;
    ingestPort: number;
  }> {
    const room = await this.getOrCreateRoom({
      roomId: params.roomId,
      projectId: params.projectId,
      maxParticipants: params.maxParticipants,
      expiresAtIso: params.expiresAtIso
    });

    const peer = await this.addPeer(room, {
      participantId: params.participantId,
      externalUserId: params.externalUserId,
      displayName: params.displayName,
      projectId: params.projectId,
      sessionId: params.sessionId,
      permissions: {
        join: true,
        publishAudio: true,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });

    const bridge = await this.aiBridge.createPlainBridge(
      room.router,
      this.config.listenIp,
      this.config.announcedIp,
      {
        roomId: room.roomId,
        participantId: peer.participantId,
        targetIp: params.targetIp,
        targetRtpPort: params.targetRtpPort,
        ingestSsrc: params.ssrc
      }
    );

    if (bridge.producer) {
      peer.producers.set(bridge.producer.id, bridge.producer);
      room.producerOwners.set(bridge.producer.id, peer.participantId);
      if (!room.audioLevelObserver.closed) {
        void room.audioLevelObserver.addProducer({ producerId: bridge.producer.id }).catch(() => {});
      }
    }

    // Tap all existing human audio producers into the AI egress PlainTransport
    for (const existingPeer of room.peers.values()) {
      if (existingPeer.participantId === peer.participantId) continue;
      for (const prod of existingPeer.producers.values()) {
        await this.ensureProducerPipedToWorker(
          room,
          prod.id,
          existingPeer.workerPid,
          room.workerPid
        );
        await bridge.consumeProducer(room.router, prod.id);
      }
    }

    return {
      room,
      peer,
      bridge,
      producerId: bridge.producer?.id ?? "",
      ingestPort: bridge.ingestTransport.tuple.localPort
    };
  }

  public async tapProducerToAIBridges(room: RoomState, producerOwner: PeerState, producerId: string): Promise<void> {
    const bridges = this.aiBridge.getRoomSessions(room.roomId);
    for (const bridge of bridges) {
      if (bridge.participantId === producerOwner.participantId) continue;
      await this.ensureProducerPipedToWorker(
        room,
        producerId,
        producerOwner.workerPid,
        room.workerPid
      );
      await bridge.consumeProducer(room.router, producerId);
    }
  }

  public async detachAIBridgePeer(roomId: string, participantId: string): Promise<void> {
    const bridge = this.aiBridge.getSession(`${roomId}:${participantId}`);
    if (bridge) {
      await bridge.close();
    }
    await this.removePeer(roomId, participantId);
  }

  public async closeRoom(roomId: string): Promise<PeerState[]> {
    const room = this.rooms.get(roomId);
    if (!room) return [];

    for (const bridge of this.aiBridge.getRoomSessions(roomId)) {
      await bridge.close();
    }

    const peers = Array.from(room.peers.values());
    for (const peer of peers) {
      this.closePeerMediaResources(peer);
    }
    room.peers.clear();
    room.producerOwners.clear();
    room.pipedProducers.clear();
    if (!room.audioLevelObserver.closed) {
      room.audioLevelObserver.close();
    }
    for (const r of room.workerRouters.values()) {
      if (!r.closed) {
        r.close();
      }
    }
    room.workerRouters.clear();
    if (!room.router.closed) {
      room.router.close();
    }
    this.rooms.delete(roomId);
    logger.info("Closed audio router and room resources", { roomId });
    return peers;
  }

  public getStatsCounts(): {
    activeRooms: number;
    activeParticipants: number;
    audioProducerCount: number;
    audioConsumerCount: number;
    workerPids: number[];
  } {
    let activeParticipants = 0;
    let audioProducerCount = 0;
    let audioConsumerCount = 0;

    for (const room of this.rooms.values()) {
      activeParticipants += room.peers.size;
      for (const peer of room.peers.values()) {
        audioProducerCount += peer.producers.size;
        audioConsumerCount += peer.consumers.size;
      }
    }

    return {
      activeRooms: this.rooms.size,
      activeParticipants,
      audioProducerCount,
      audioConsumerCount,
      workerPids: this.workerManager.getWorkerPids()
    };
  }
}
