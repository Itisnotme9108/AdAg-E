import { Redis } from "ioredis";
import type { MediaConfig } from "../config.js";
import { logger } from "../logger.js";

const PENDING_EVENTS_KEY = "yv:pending_session_events";

export class RedisCoordinator {
  private pubClient: Redis;
  private subClient: Redis;
  private pubConnected = false;
  private subConnected = false;

  constructor(private readonly config: MediaConfig) {
    this.pubClient = new Redis(config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false
    });
    this.subClient = new Redis(config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: true
    });

    this.pubClient.on("ready", () => {
      this.pubConnected = true;
    });
    this.pubClient.on("close", () => {
      this.pubConnected = false;
    });
    this.pubClient.on("error", (err) => {
      this.pubConnected = false;
      logger.warn("Redis pub error", { error: err.message });
    });

    this.subClient.on("ready", () => {
      this.subConnected = true;
      void this.subClient.subscribe("yv:room_events").catch((err) => {
        logger.warn("Redis resubscribe failed", {
          error: err instanceof Error ? err.message : String(err)
        });
      });
    });
    this.subClient.on("close", () => {
      this.subConnected = false;
    });
    this.subClient.on("error", (err) => {
      this.subConnected = false;
      logger.warn("Redis sub error", { error: err.message });
    });
  }

  public isConnected(): boolean {
    return this.pubConnected && this.subConnected;
  }

  public async connect(
    onRoomClose: (roomId: string) => void,
    onKickParticipant?: (roomId: string, participantId: string, reason: string) => void
  ): Promise<void> {
    await this.pubClient.connect();
    await this.subClient.connect();

    await this.subClient.subscribe("yv:room_events");
    this.subClient.on("message", (channel, message) => {
      if (channel !== "yv:room_events") return;
      if (message.startsWith("close:")) {
        const roomId = message.slice("close:".length);
        onRoomClose(roomId);
      } else if (message.startsWith("kick:") && onKickParticipant) {
        const parts = message.slice("kick:".length).split(":");
        const [roomId, participantId, ...reasonParts] = parts;
        if (roomId && participantId) {
          onKickParticipant(roomId, participantId, reasonParts.join(":") || "kicked_by_moderator");
        }
      }
    });
    logger.info("Connected to Redis signaling coordinator");
  }

  public async setPeerPresence(
    roomId: string,
    participantId: string,
    displayName: string
  ): Promise<void> {
    try {
      await this.pubClient.hset(`yv:room:${roomId}:peers`, participantId, displayName);
      await this.pubClient.expire(`yv:room:${roomId}:peers`, 86400);
    } catch (err) {
      logger.warn("Redis setPeerPresence error", {
        roomId,
        participantId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  public async removePeerPresence(roomId: string, participantId: string): Promise<void> {
    try {
      await this.pubClient.hdel(`yv:room:${roomId}:peers`, participantId);
    } catch (err) {
      logger.warn("Redis removePeerPresence error", {
        roomId,
        participantId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  public async clearRoomPresence(roomId: string): Promise<void> {
    try {
      await this.pubClient.del(`yv:room:${roomId}:peers`);
    } catch (err) {
      logger.warn("Redis clearRoomPresence error", {
        roomId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  public async isRoomClosedInRedis(roomId: string): Promise<boolean> {
    try {
      const val = await this.pubClient.get(`yv:room_closed:${roomId}`);
      return val === "1";
    } catch {
      return false;
    }
  }

  public async registerNodeHeartbeat(
    nodeId: string,
    wsUrl: string,
    load: number,
    draining: boolean
  ): Promise<void> {
    try {
      await this.pubClient.hset(`yv:node:${nodeId}`, {
        nodeId,
        wsUrl,
        load: String(load),
        draining: draining ? "1" : "0",
        updatedAt: String(Date.now())
      });
      await this.pubClient.expire(`yv:node:${nodeId}`, 30);
      if (draining) {
        await this.pubClient.srem("yv:nodes:active", nodeId);
      } else {
        await this.pubClient.sadd("yv:nodes:active", nodeId);
      }
    } catch (err) {
      logger.warn("Redis registerNodeHeartbeat error", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  public async unregisterNode(nodeId: string): Promise<void> {
    try {
      await this.pubClient.srem("yv:nodes:active", nodeId);
      await this.pubClient.del(`yv:node:${nodeId}`);
    } catch {
      // ignore during shutdown
    }
  }

  public async registerRoomRoute(
    roomId: string,
    nodeId: string,
    wsUrl: string,
    peerCount: number
  ): Promise<void> {
    try {
      await this.pubClient.set(
        `yv:room:${roomId}:owner`,
        JSON.stringify({ nodeId, wsUrl, updatedAt: Date.now() }),
        "EX",
        86400
      );
      await this.pubClient.hset(`yv:room:${roomId}:state`, {
        nodeId,
        wsUrl,
        peerCount: String(peerCount),
        updatedAt: String(Date.now())
      });
      await this.pubClient.expire(`yv:room:${roomId}:state`, 86400);
    } catch (err) {
      logger.warn("Redis registerRoomRoute error", {
        roomId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  public async clearRoomRoute(roomId: string): Promise<void> {
    try {
      await this.pubClient.del(`yv:room:${roomId}:owner`, `yv:room:${roomId}:state`);
    } catch {
      // ignore
    }
  }

  public async enqueuePendingEvent(serializedEvent: string): Promise<boolean> {
    try {
      await this.pubClient.lpush(PENDING_EVENTS_KEY, serializedEvent);
      await this.pubClient.ltrim(PENDING_EVENTS_KEY, 0, 9999);
      return true;
    } catch (err) {
      logger.warn("Failed to enqueue pending session event in Redis", {
        error: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  }

  public async popPendingEvent(): Promise<string | null> {
    try {
      return await this.pubClient.rpop(PENDING_EVENTS_KEY);
    } catch {
      return null;
    }
  }

  public async ping(): Promise<boolean> {
    try {
      const res = await this.pubClient.ping();
      return res === "PONG";
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    try {
      await this.subClient.quit();
    } catch {
      this.subClient.disconnect();
    }
    try {
      await this.pubClient.quit();
    } catch {
      this.pubClient.disconnect();
    }
  }
}
