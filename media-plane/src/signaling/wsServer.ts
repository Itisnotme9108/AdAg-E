import type http from "node:http";
import type { types as mediasoupTypes } from "mediasoup";
import { WebSocket, WebSocketServer } from "ws";
import type { MediaConfig } from "../config.js";
import type { ControlPlaneClient } from "../controlClient.js";
import { logger } from "../logger.js";
import type { PeerState, RoomManager } from "../media/roomManager.js";
import type { MetricsRegistry } from "../metrics.js";
import {
  ClientSignalingMessageSchema,
  makeServerEvent,
  type ClientSignalingMessage
} from "../types/protocol.js";
import type { RedisCoordinator } from "./redisCoord.js";

interface SocketContext {
  ws: WebSocket;
  clientIp: string;
  isAlive: boolean;
  roomId?: string;
  participantId?: string;
  joinTimer?: NodeJS.Timeout;
  msgWindowStart: number;
  msgCount: number;
}

export class SignalingServer {
  private wss: WebSocketServer;
  private contexts = new Map<WebSocket, SocketContext>();
  private peerSockets = new Map<string, WebSocket>(); // key: `${roomId}:${participantId}`
  private ipConnectionCounts = new Map<string, number>();
  private closingRooms = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout;
  private maintenanceTimer: NodeJS.Timeout;
  private draining = false;

  constructor(
    httpServer: http.Server,
    private readonly config: MediaConfig,
    private readonly roomManager: RoomManager,
    private readonly controlClient: ControlPlaneClient,
    private readonly redisCoord: RedisCoordinator,
    private readonly metrics: MetricsRegistry
  ) {
    this.wss = new WebSocketServer({
      server: httpServer,
      path: "/ws",
      maxPayload: 64 * 1024
    });
    this.wss.on("connection", (ws, req) => this.handleConnection(ws, req));

    this.heartbeatTimer = setInterval(() => {
      for (const [ws, ctx] of this.contexts.entries()) {
        if (!ctx.isAlive) {
          logger.warn("Terminating unresponsive signaling WebSocket", {
            roomId: ctx.roomId,
            participantId: ctx.participantId
          });
          ws.terminate();
          continue;
        }
        ctx.isAlive = false;
        ws.ping();
      }
    }, this.config.heartbeatIntervalMs);

    this.maintenanceTimer = setInterval(() => {
      void this.runPeriodicMaintenance();
    }, 10_000);

    this.roomManager.setOnActiveSpeakers((roomId, speakers) => {
      this.broadcastRoom(roomId, "activeSpeaker", { speakers }, undefined, true);
      this.broadcastRoom(roomId, "volumeIndicator", { speakers }, undefined, true);
    });
  }

  public isDraining(): boolean {
    return this.draining;
  }

  public beginDrain(): void {
    this.draining = true;
    this.metrics.draining = true;
    void this.redisCoord.registerNodeHeartbeat(
      this.config.nodeId,
      this.config.publicSignalingUrl,
      this.roomManager.getStatsCounts().activeParticipants,
      true
    );
  }

  private async runPeriodicMaintenance(): Promise<void> {
    const stats = this.roomManager.getStatsCounts();
    await this.redisCoord.registerNodeHeartbeat(
      this.config.nodeId,
      this.config.publicSignalingUrl,
      stats.activeParticipants,
      this.draining
    );
    const now = Date.now();
    const activeIds = this.roomManager.getActiveRoomIds();
    for (const roomId of activeIds) {
      const room = this.roomManager.getRoom(roomId);
      if (room && now > room.expiresAtMs) {
        await this.forceCloseRoom(roomId, "room_expired");
      }
    }

    const remainingIds = this.roomManager.getActiveRoomIds();
    if (remainingIds.length > 0) {
      const inactiveIds = await this.controlClient.checkInactiveRooms(remainingIds);
      for (const roomId of inactiveIds) {
        await this.forceCloseRoom(roomId, "closed_by_control_plane");
      }
    }

    await this.controlClient.flushPendingEvents();
  }

  private peerKey(roomId: string, participantId: string): string {
    return `${roomId}:${participantId}`;
  }

  private send(ws: WebSocket, type: string, payload: unknown, requestId?: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(makeServerEvent(type, payload, requestId)));
    }
  }

  private sendError(
    ws: WebSocket,
    code: string,
    message: string,
    requestId?: string,
    details?: unknown
  ): void {
    this.send(ws, "error", { code, message, ...(details ? { details } : {}) }, requestId);
  }

  private broadcastRoom(
    roomId: string,
    type: string,
    payload: unknown,
    excludeParticipantId?: string,
    dropOnBackpressure = false
  ): void {
    const room = this.roomManager.getRoom(roomId);
    if (!room) return;
    for (const peer of room.peers.values()) {
      if (excludeParticipantId && peer.participantId === excludeParticipantId) continue;
      const peerWs = this.peerSockets.get(this.peerKey(roomId, peer.participantId));
      if (peerWs) {
        if (dropOnBackpressure && peerWs.bufferedAmount > 256 * 1024) {
          continue;
        }
        this.send(peerWs, type, payload);
      }
    }
  }

  private handleConnection(ws: WebSocket, req?: http.IncomingMessage): void {
    const clientIp = req?.socket.remoteAddress ?? "unknown";
    const currentIpCount = this.ipConnectionCounts.get(clientIp) ?? 0;
    if (currentIpCount >= this.config.maxWsConnectionsPerIp) {
      this.sendError(ws, "CONNECTION_LIMIT", "Too many concurrent connections from IP");
      ws.close(4029, "Connection limit exceeded");
      return;
    }
    this.ipConnectionCounts.set(clientIp, currentIpCount + 1);

    const ctx: SocketContext = {
      ws,
      clientIp,
      isAlive: true,
      msgWindowStart: Date.now(),
      msgCount: 0
    };
    ctx.joinTimer = setTimeout(() => {
      if (!ctx.roomId && ws.readyState === WebSocket.OPEN) {
        this.sendError(ws, "JOIN_TIMEOUT", "Must send room.join within timeout");
        ws.close(4002, "Join timeout");
      }
    }, this.config.joinTimeoutMs);
    this.contexts.set(ws, ctx);

    ws.on("pong", () => {
      ctx.isAlive = true;
    });

    ws.on("message", async (raw) => {
      ctx.isAlive = true;
      const now = Date.now();
      if (now - ctx.msgWindowStart >= 1000) {
        ctx.msgWindowStart = now;
        ctx.msgCount = 0;
      }
      ctx.msgCount += 1;
      if (ctx.msgCount > this.config.wsMessagesPerSecondLimit) {
        this.sendError(ws, "RATE_LIMITED", "Signaling message rate limit exceeded");
        if (ctx.msgCount > this.config.wsMessagesPerSecondLimit * 2) {
          ws.close(4029, "Signaling flood");
        }
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString("utf-8"));
      } catch {
        this.sendError(ws, "INVALID_JSON", "Signaling message must be valid JSON");
        return;
      }

      const validation = ClientSignalingMessageSchema.safeParse(parsedJson);
      if (!validation.success) {
        const reqId =
          typeof (parsedJson as Record<string, unknown>)?.requestId === "string"
            ? ((parsedJson as Record<string, unknown>).requestId as string)
            : undefined;
        this.sendError(ws, "VALIDATION_ERROR", "Invalid signaling message", reqId, {
          issues: validation.error.issues
        });
        return;
      }

      try {
        await this.dispatchMessage(ctx, validation.data);
      } catch (err) {
        this.metrics.mediaServerErrors += 1;
        const msg = err instanceof Error ? err.message : "Internal media error";
        logger.error("Signaling dispatch error", {
          type: validation.data.type,
          roomId: ctx.roomId,
          participantId: ctx.participantId,
          error: msg
        });
        this.sendError(ws, "MEDIA_ERROR", msg, validation.data.requestId);
      }
    });

    ws.on("close", () => {
      void this.cleanupSocket(ctx, "socket_closed");
    });

    ws.on("error", (err) => {
      logger.warn("WebSocket error", { error: err.message, roomId: ctx.roomId });
    });
  }

  private requireJoinedPeer(ctx: SocketContext): {
    room: NonNullable<ReturnType<RoomManager["getRoom"]>>;
    peer: PeerState;
  } {
    if (!ctx.roomId || !ctx.participantId) {
      throw new Error("NOT_JOINED: Must send room.join first");
    }
    const room = this.roomManager.getRoom(ctx.roomId);
    if (!room) {
      throw new Error("ROOM_NOT_FOUND");
    }
    if (Date.now() > room.expiresAtMs) {
      void this.forceCloseRoom(room.roomId, "room_expired");
      throw new Error("ROOM_EXPIRED");
    }
    const peer = room.peers.get(ctx.participantId);
    if (!peer) {
      throw new Error("PEER_NOT_FOUND");
    }
    return { room, peer };
  }

  private async dispatchMessage(
    ctx: SocketContext,
    msg: ClientSignalingMessage
  ): Promise<void> {
    switch (msg.type) {
      case "ping": {
        this.send(ctx.ws, "pong", { ts: Date.now() }, msg.requestId);
        return;
      }

      case "token.refresh": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        const verified = await this.controlClient.verifyRoomToken(
          msg.payload.token,
          room.roomId
        );
        if (
          !verified.valid ||
          verified.participant_id !== peer.participantId ||
          !verified.permissions
        ) {
          this.sendError(
            ctx.ws,
            "UNAUTHORIZED",
            verified.reason ?? "Invalid refresh token",
            msg.requestId
          );
          return;
        }
        peer.permissions = verified.permissions;
        if (verified.room_expires_at) {
          room.expiresAtMs = Date.parse(verified.room_expires_at);
        }
        this.send(
          ctx.ws,
          "token.refreshed",
          { roomId: room.roomId, expiresAt: verified.room_expires_at },
          msg.requestId
        );
        return;
      }

      case "room.join": {
        if (this.draining) {
          this.sendError(
            ctx.ws,
            "NODE_DRAINING",
            "Media node is draining; reconnect to another healthy node",
            msg.requestId
          );
          return;
        }
        const verified = await this.controlClient.verifyRoomToken(
          msg.payload.token,
          msg.payload.roomId
        );
        if (ctx.ws.readyState !== WebSocket.OPEN || !this.contexts.has(ctx.ws)) {
          return;
        }
        if (
          !verified.valid ||
          !verified.project_id ||
          !verified.room_id ||
          !verified.participant_id ||
          !verified.permissions ||
          !verified.session_id ||
          !verified.room_expires_at
        ) {
          this.metrics.connectionFailures += 1;
          this.sendError(
            ctx.ws,
            "UNAUTHORIZED",
            verified.reason ?? "Invalid room access token",
            msg.requestId
          );
          return;
        }

        if (!verified.permissions.join) {
          this.sendError(ctx.ws, "FORBIDDEN", "Join permission denied", msg.requestId);
          return;
        }

        if (await this.redisCoord.isRoomClosedInRedis(verified.room_id)) {
          this.metrics.connectionFailures += 1;
          this.sendError(ctx.ws, "UNAUTHORIZED", "Room is closed", msg.requestId);
          return;
        }

        if (this.roomManager.getProjectPeerCount(verified.project_id) >= this.config.maxPeersPerProject) {
          this.metrics.connectionFailures += 1;
          this.sendError(
            ctx.ws,
            "PROJECT_LIMIT_EXCEEDED",
            "Project concurrent peer limit reached on media node",
            msg.requestId
          );
          return;
        }

        const room = await this.roomManager.getOrCreateRoom({
          roomId: verified.room_id,
          projectId: verified.project_id,
          maxParticipants: verified.max_participants ?? 16,
          expiresAtIso: verified.room_expires_at
        });

        if (ctx.ws.readyState !== WebSocket.OPEN || !this.contexts.has(ctx.ws)) {
          return;
        }

        // If peer was previously connected on another socket, detach old context BEFORE closing
        const key = this.peerKey(room.roomId, verified.participant_id);
        const existingWs = this.peerSockets.get(key);
        if (existingWs && existingWs !== ctx.ws) {
          const oldCtx = this.contexts.get(existingWs);
          if (oldCtx) {
            oldCtx.roomId = undefined;
            oldCtx.participantId = undefined;
          }
          this.peerSockets.delete(key);
          existingWs.close(4001, "Replaced by new connection");
        }

        const peer = await this.roomManager.addPeer(room, {
          participantId: verified.participant_id,
          externalUserId: verified.external_user_id ?? verified.participant_id,
          displayName: verified.display_name ?? "Participant",
          projectId: verified.project_id,
          sessionId: verified.session_id,
          permissions: verified.permissions
        });

        if (ctx.joinTimer) {
          clearTimeout(ctx.joinTimer);
          ctx.joinTimer = undefined;
        }
        ctx.roomId = room.roomId;
        ctx.participantId = peer.participantId;
        this.peerSockets.set(key, ctx.ws);

        await this.redisCoord.setPeerPresence(
          room.roomId,
          peer.participantId,
          peer.displayName
        );
        await this.redisCoord.registerRoomRoute(
          room.roomId,
          this.config.nodeId,
          this.config.publicSignalingUrl,
          room.peers.size
        );
        await this.controlClient.sendSessionEvent({
          event: "participant_joined",
          project_id: peer.projectId,
          room_id: room.roomId,
          participant_id: peer.participantId,
          session_id: peer.sessionId,
          connection_id: peer.connectionId,
          worker_pid: peer.workerPid
        });

        const existingPeers = Array.from(room.peers.values())
          .filter((p) => p.participantId !== peer.participantId)
          .map((p) => ({
            participantId: p.participantId,
            externalUserId: p.externalUserId,
            displayName: p.displayName,
            muted: p.muted,
            producers: Array.from(p.producers.values()).map((prod) => ({
              producerId: prod.id,
              kind: prod.kind
            }))
          }));

        this.send(
          ctx.ws,
          "room.joined",
          {
            roomId: room.roomId,
            participantId: peer.participantId,
            externalUserId: peer.externalUserId,
            displayName: peer.displayName,
            permissions: peer.permissions,
            routerRtpCapabilities: room.router.rtpCapabilities,
            peers: existingPeers
          },
          msg.requestId
        );

        this.broadcastRoom(
          room.roomId,
          "participant.joined",
          {
            participantId: peer.participantId,
            externalUserId: peer.externalUserId,
            displayName: peer.displayName,
            muted: peer.muted
          },
          peer.participantId
        );
        return;
      }

      case "transport.create": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        const transport = await this.roomManager.createWebRtcTransport(
          room,
          peer,
          msg.payload.direction,
          (_transportId, state, kind) => {
            void this.controlClient.sendSessionEvent({
              event: "transport_state",
              project_id: peer.projectId,
              room_id: room.roomId,
              participant_id: peer.participantId,
              session_id: peer.sessionId,
              connection_id: peer.connectionId,
              ...(kind === "ice" ? { ice_state: state } : { dtls_state: state }),
              producer_count: peer.producers.size,
              consumer_count: peer.consumers.size
            });
          }
        );

        this.send(
          ctx.ws,
          "transport.created",
          {
            direction: msg.payload.direction,
            transportId: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters
          },
          msg.requestId
        );
        return;
      }

      case "transport.connect": {
        const { peer } = this.requireJoinedPeer(ctx);
        await this.roomManager.connectTransport(
          peer,
          msg.payload.transportId,
          msg.payload.dtlsParameters as unknown as mediasoupTypes.DtlsParameters
        );
        this.send(
          ctx.ws,
          "transport.connected",
          { transportId: msg.payload.transportId },
          msg.requestId
        );
        return;
      }

      case "transport.restartIce": {
        const { peer } = this.requireJoinedPeer(ctx);
        const iceParameters = await this.roomManager.restartTransportIce(
          peer,
          msg.payload.transportId
        );
        this.send(
          ctx.ws,
          "transport.iceRestarted",
          { transportId: msg.payload.transportId, iceParameters },
          msg.requestId
        );
        return;
      }

      case "producer.create": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        const producer = await this.roomManager.createAudioProducer(
          peer,
          msg.payload.transportId,
          msg.payload.rtpParameters as unknown as mediasoupTypes.RtpParameters,
          msg.payload.appData
        );

        await this.roomManager.tapProducerToAIBridges(room, peer, producer.id);

        this.send(
          ctx.ws,
          "producer.created",
          {
            producerId: producer.id,
            participantId: peer.participantId,
            kind: "audio"
          },
          msg.requestId
        );

        this.broadcastRoom(
          room.roomId,
          "producer.created",
          {
            producerId: producer.id,
            participantId: peer.participantId,
            externalUserId: peer.externalUserId,
            displayName: peer.displayName,
            kind: "audio"
          },
          peer.participantId
        );
        return;
      }

      case "consumer.create": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        const { consumer, producerPeerId } = await this.roomManager.createAudioConsumer(
          room,
          peer,
          msg.payload.transportId,
          msg.payload.producerId,
          msg.payload.rtpCapabilities as unknown as mediasoupTypes.RtpCapabilities
        );

        this.send(
          ctx.ws,
          "consumer.created",
          {
            consumerId: consumer.id,
            producerId: msg.payload.producerId,
            producerPeerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            producerPaused: consumer.producerPaused
          },
          msg.requestId
        );
        return;
      }

      case "consumer.resume": {
        const { peer } = this.requireJoinedPeer(ctx);
        if (!peer.permissions.subscribeAudio) {
          throw new Error("PERMISSION_DENIED: subscribeAudio required");
        }
        const consumer = peer.consumers.get(msg.payload.consumerId);
        if (!consumer) {
          throw new Error(`Consumer ${msg.payload.consumerId} not found`);
        }
        await consumer.resume();
        this.send(
          ctx.ws,
          "consumer.resumed",
          { consumerId: consumer.id },
          msg.requestId
        );
        return;
      }

      case "participant.muted": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        await this.roomManager.setPeerMuted(peer, true, msg.payload.producerId);
        this.send(
          ctx.ws,
          "participant.muted",
          { participantId: peer.participantId, muted: true },
          msg.requestId
        );
        this.broadcastRoom(
          room.roomId,
          "participant.muted",
          { participantId: peer.participantId, muted: true },
          peer.participantId
        );
        return;
      }

      case "participant.unmuted": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        await this.roomManager.setPeerMuted(peer, false, msg.payload.producerId);
        this.send(
          ctx.ws,
          "participant.unmuted",
          { participantId: peer.participantId, muted: false },
          msg.requestId
        );
        this.broadcastRoom(
          room.roomId,
          "participant.unmuted",
          { participantId: peer.participantId, muted: false },
          peer.participantId
        );
        return;
      }

      case "participant.disconnect": {
        const { room, peer } = this.requireJoinedPeer(ctx);
        if (!peer.permissions.disconnectParticipant) {
          this.sendError(
            ctx.ws,
            "FORBIDDEN",
            "disconnectParticipant permission required",
            msg.requestId
          );
          return;
        }
        const targetReason = msg.payload.reason ?? "disconnected_by_host";
        const targetWs = this.peerSockets.get(
          this.peerKey(room.roomId, msg.payload.targetParticipantId)
        );
        if (targetWs) {
          this.sendError(
            targetWs,
            "DISCONNECTED_BY_HOST",
            msg.payload.reason ?? "Disconnected by authorized participant"
          );
          const targetCtx = this.contexts.get(targetWs);
          if (targetCtx) {
            await this.cleanupSocket(targetCtx, targetReason);
          }
          targetWs.close(4003, "Disconnected by authorized participant");
        } else {
          await this.roomManager.removePeer(room.roomId, msg.payload.targetParticipantId);
        }
        this.send(
          ctx.ws,
          "participant.disconnected",
          { targetParticipantId: msg.payload.targetParticipantId },
          msg.requestId
        );
        return;
      }

      case "room.leave": {
        const reason = msg.payload.reason ?? "client_leave";
        await this.cleanupSocket(ctx, reason);
        this.send(ctx.ws, "room.left", { reason }, msg.requestId);
        return;
      }
    }
  }

  private async cleanupSocket(ctx: SocketContext, reason: string): Promise<void> {
    if (ctx.joinTimer) {
      clearTimeout(ctx.joinTimer);
      ctx.joinTimer = undefined;
    }
    if (this.contexts.delete(ctx.ws)) {
      const prevIpCount = this.ipConnectionCounts.get(ctx.clientIp) ?? 1;
      if (prevIpCount <= 1) {
        this.ipConnectionCounts.delete(ctx.clientIp);
      } else {
        this.ipConnectionCounts.set(ctx.clientIp, prevIpCount - 1);
      }
    }
    if (!ctx.roomId || !ctx.participantId) return;

    const roomId = ctx.roomId;
    const participantId = ctx.participantId;
    ctx.roomId = undefined;
    ctx.participantId = undefined;

    const key = this.peerKey(roomId, participantId);
    const activeSocket = this.peerSockets.get(key);
    if (activeSocket && activeSocket !== ctx.ws) {
      return;
    }
    this.peerSockets.delete(key);

    if (this.closingRooms.has(roomId)) {
      return;
    }

    const { removedPeer, roomEmpty, audioBytesSent, audioBytesReceived } =
      await this.roomManager.removePeer(roomId, participantId);
    if (!removedPeer) return;

    this.broadcastRoom(roomId, "participant.left", {
      participantId,
      externalUserId: removedPeer.externalUserId,
      reason
    });

    await this.redisCoord.removePeerPresence(roomId, participantId);
    if (roomEmpty) {
      await this.redisCoord.clearRoomPresence(roomId);
      await this.redisCoord.clearRoomRoute(roomId);
    }

    const durationSeconds = Math.max(
      1,
      Math.round((Date.now() - removedPeer.joinedAt) / 1000)
    );
    await this.controlClient.sendSessionEvent({
      event: "participant_left",
      project_id: removedPeer.projectId,
      room_id: roomId,
      participant_id: participantId,
      session_id: removedPeer.sessionId,
      connection_id: removedPeer.connectionId,
      duration_seconds: durationSeconds,
      audio_bytes_sent: audioBytesSent,
      audio_bytes_received: audioBytesReceived,
      disconnect_reason: reason
    });
  }

  public async attachAIBridge(params: {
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
  }) {
    const attached = await this.roomManager.attachAIBridgePeer(params);
    await this.redisCoord.setPeerPresence(
      attached.room.roomId,
      attached.peer.participantId,
      attached.peer.displayName
    );
    await this.controlClient.sendSessionEvent({
      event: "participant_joined",
      project_id: attached.peer.projectId,
      room_id: attached.room.roomId,
      participant_id: attached.peer.participantId,
      session_id: attached.peer.sessionId,
      connection_id: attached.peer.connectionId,
      worker_pid: attached.room.workerPid
    });

    this.broadcastRoom(attached.room.roomId, "participant.joined", {
      participantId: attached.peer.participantId,
      externalUserId: attached.peer.externalUserId,
      displayName: attached.peer.displayName,
      muted: false
    });
    if (attached.producerId) {
      this.broadcastRoom(attached.room.roomId, "producer.created", {
        producerId: attached.producerId,
        participantId: attached.peer.participantId,
        externalUserId: attached.peer.externalUserId,
        displayName: attached.peer.displayName,
        kind: "audio"
      });
    }
    return {
      bridgeId: attached.bridge.bridgeId,
      producerId: attached.producerId,
      ingestIp: this.config.announcedIp,
      ingestPort: attached.ingestPort
    };
  }

  public async detachAIBridge(roomId: string, participantId: string): Promise<void> {
    const room = this.roomManager.getRoom(roomId);
    const peer = room?.peers.get(participantId);
    await this.roomManager.detachAIBridgePeer(roomId, participantId);
    await this.redisCoord.removePeerPresence(roomId, participantId);
    if (peer) {
      this.broadcastRoom(roomId, "participant.left", {
        participantId,
        externalUserId: peer.externalUserId,
        reason: "agent_stopped"
      });
      await this.controlClient.sendSessionEvent({
        event: "participant_left",
        project_id: peer.projectId,
        room_id: roomId,
        participant_id: participantId,
        session_id: peer.sessionId,
        connection_id: peer.connectionId,
        duration_seconds: Math.max(1, Math.round((Date.now() - peer.joinedAt) / 1000)),
        disconnect_reason: "agent_stopped"
      });
    }
  }

  public broadcastAIEvent(roomId: string, type: string, payload: unknown): void {
    const allowed = new Set(["agent.state", "agent.transcript", "agent.usage"]);
    if (!allowed.has(type)) {
      return;
    }
    this.broadcastRoom(roomId, type, payload);
  }

  public async kickParticipant(
    roomId: string,
    participantId: string,
    reason = "kicked_by_moderator"
  ): Promise<void> {
    const key = this.peerKey(roomId, participantId);
    const targetWs = this.peerSockets.get(key);
    if (targetWs) {
      this.sendError(targetWs, "DISCONNECTED_BY_HOST", reason);
      const targetCtx = this.contexts.get(targetWs);
      if (targetCtx) {
        await this.cleanupSocket(targetCtx, reason);
      }
      targetWs.close(4003, reason);
    } else {
      await this.roomManager.removePeer(roomId, participantId);
      await this.redisCoord.removePeerPresence(roomId, participantId);
    }
  }

  public async forceCloseRoom(roomId: string, reason = "room_closed"): Promise<void> {
    if (this.closingRooms.has(roomId)) return;
    const room = this.roomManager.getRoom(roomId);
    if (!room) return;

    this.closingRooms.add(roomId);
    try {
      const peers = Array.from(room.peers.values());
      const projectId = room.projectId;
      const workerPid = room.workerPid;

      for (const peer of peers) {
        const ws = this.peerSockets.get(this.peerKey(roomId, peer.participantId));
        if (ws) {
          this.send(ws, "room.closed", { roomId, reason });
          const ctx = this.contexts.get(ws);
          if (ctx) {
            ctx.roomId = undefined;
            ctx.participantId = undefined;
          }
          this.peerSockets.delete(this.peerKey(roomId, peer.participantId));
          ws.close(reason === "media_worker_died" ? 4500 : 4000, reason);
        }
        const { audioBytesSent, audioBytesReceived } =
          await this.roomManager.collectPeerByteStats(peer);
        const durationSeconds = Math.max(
          1,
          Math.round((Date.now() - peer.joinedAt) / 1000)
        );
        await this.controlClient.sendSessionEvent({
          event: "participant_left",
          project_id: peer.projectId,
          room_id: roomId,
          participant_id: peer.participantId,
          session_id: peer.sessionId,
          connection_id: peer.connectionId,
          duration_seconds: durationSeconds,
          audio_bytes_sent: audioBytesSent,
          audio_bytes_received: audioBytesReceived,
          disconnect_reason: reason
        });
      }

      await this.roomManager.closeRoom(roomId);
      await this.redisCoord.clearRoomPresence(roomId);
      await this.redisCoord.clearRoomRoute(roomId);

      if (reason === "media_worker_died" || reason === "room_expired") {
        await this.controlClient.sendSessionEvent({
          event: "room_closed",
          project_id: projectId,
          room_id: roomId,
          worker_pid: workerPid,
          disconnect_reason: reason,
          metadata: {
            reason,
            recoverable:
              reason === "media_worker_died" &&
              this.roomManager.getStatsCounts().workerPids.length > 0
          }
        });
      }
    } finally {
      this.closingRooms.delete(roomId);
    }
  }

  public async handleWorkerDied(workerPid: number): Promise<void> {
    this.metrics.mediaServerErrors += 1;
    const affectedRooms = this.roomManager.getRoomsByWorkerPid(workerPid);
    logger.error("Handling unexpected mediasoup worker termination", {
      workerPid,
      affectedRoomCount: affectedRooms.length
    });
    for (const room of affectedRooms) {
      await this.forceCloseRoom(room.roomId, "media_worker_died");
    }
  }

  public async close(): Promise<void> {
    this.beginDrain();
    clearInterval(this.heartbeatTimer);
    clearInterval(this.maintenanceTimer);

    for (const roomId of this.roomManager.getActiveRoomIds()) {
      await this.forceCloseRoom(roomId, "server_shutdown");
    }
    await this.controlClient.flushPendingEvents();
    await this.redisCoord.unregisterNode(this.config.nodeId);

    for (const [ws, ctx] of this.contexts.entries()) {
      if (ctx.joinTimer) clearTimeout(ctx.joinTimer);
      ws.close(1001, "Server shutting down");
    }
    this.contexts.clear();
    this.peerSockets.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
