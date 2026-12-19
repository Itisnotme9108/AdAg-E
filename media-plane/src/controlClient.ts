import crypto from "node:crypto";
import type { MediaConfig } from "./config.js";
import { logger } from "./logger.js";
import type { RedisCoordinator } from "./signaling/redisCoord.js";
import type { ParticipantPermissions } from "./types/protocol.js";

export interface VerifiedTokenResult {
  valid: boolean;
  reason?: string;
  project_id?: string;
  room_id?: string;
  participant_id?: string;
  external_user_id?: string;
  display_name?: string;
  session_id?: string;
  max_participants?: number;
  room_expires_at?: string;
  permissions?: ParticipantPermissions;
}

export interface SessionEventPayload {
  event: "participant_joined" | "participant_left" | "transport_state" | "room_closed";
  project_id: string;
  room_id: string;
  participant_id?: string;
  session_id?: string;
  connection_id?: string;
  worker_pid?: number;
  ice_state?: string;
  dtls_state?: string;
  producer_count?: number;
  consumer_count?: number;
  duration_seconds?: number;
  audio_bytes_sent?: number;
  audio_bytes_received?: number;
  disconnect_reason?: string;
  metadata?: Record<string, unknown>;
}

const DURABLE_EVENTS = new Set<SessionEventPayload["event"]>([
  "participant_joined",
  "participant_left",
  "room_closed"
]);

export class ControlPlaneClient {
  private memoryFallbackQueue: SessionEventPayload[] = [];
  private flushing = false;

  constructor(
    private readonly config: MediaConfig,
    private readonly redisCoord?: RedisCoordinator
  ) {}

  public async verifyRoomToken(
    token: string,
    roomId: string
  ): Promise<VerifiedTokenResult> {
    const traceId = crypto.randomUUID().replace(/-/g, "");
    const resp = await fetch(`${this.config.controlInternalUrl}/internal/v1/tokens/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": this.config.internalApiSecret,
        "X-Trace-Id": traceId
      },
      body: JSON.stringify({ token, room_id: roomId }),
      signal: AbortSignal.timeout(5000)
    });

    if (!resp.ok) {
      throw new Error(`Control Plane verify returned HTTP ${resp.status}`);
    }
    return (await resp.json()) as VerifiedTokenResult;
  }

  private async postSessionEventOnce(payload: SessionEventPayload): Promise<boolean> {
    const traceId = crypto.randomUUID().replace(/-/g, "");
    const resp = await fetch(
      `${this.config.controlInternalUrl}/internal/v1/sessions/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": this.config.internalApiSecret,
          "X-Trace-Id": traceId
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000)
      }
    );
    if (resp.ok) {
      return true;
    }
    if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
      // Permanent client/validation error (409 capacity, 404, 400) — do not retry endlessly
      logger.warn("Control Plane rejected session event", {
        status: resp.status,
        event: payload.event,
        roomId: payload.room_id
      });
      return true;
    }
    return false;
  }

  public async sendSessionEvent(payload: SessionEventPayload): Promise<boolean> {
    const maxAttempts = DURABLE_EVENTS.has(payload.event) ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const handled = await this.postSessionEventOnce(payload);
        if (handled) {
          return true;
        }
      } catch (err) {
        if (attempt === maxAttempts) {
          logger.warn("Failed to deliver session event to Control Plane", {
            event: payload.event,
            roomId: payload.room_id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 100 * attempt * attempt));
      }
    }

    if (DURABLE_EVENTS.has(payload.event)) {
      const queuedInRedis = this.redisCoord
        ? await this.redisCoord.enqueuePendingEvent(JSON.stringify(payload))
        : false;
      if (!queuedInRedis && this.memoryFallbackQueue.length < 1000) {
        this.memoryFallbackQueue.push(payload);
      }
    }
    return false;
  }

  public async flushPendingEvents(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.memoryFallbackQueue.length > 0) {
        const next = this.memoryFallbackQueue[0];
        try {
          const ok = await this.postSessionEventOnce(next);
          if (!ok) break;
          this.memoryFallbackQueue.shift();
        } catch {
          break;
        }
      }

      if (this.redisCoord) {
        for (let i = 0; i < 25; i++) {
          const raw = await this.redisCoord.popPendingEvent();
          if (!raw) break;
          try {
            const payload = JSON.parse(raw) as SessionEventPayload;
            const ok = await this.postSessionEventOnce(payload);
            if (!ok) {
              await this.redisCoord.enqueuePendingEvent(raw);
              break;
            }
          } catch {
            // Drop malformed payload
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  public async checkInactiveRooms(roomIds: string[]): Promise<string[]> {
    if (roomIds.length === 0) return [];
    try {
      const resp = await fetch(
        `${this.config.controlInternalUrl}/internal/v1/rooms/active-check`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": this.config.internalApiSecret
          },
          body: JSON.stringify({ room_ids: roomIds }),
          signal: AbortSignal.timeout(4000)
        }
      );
      if (!resp.ok) return [];
      const data = (await resp.json()) as { inactive_room_ids?: string[] };
      return data.inactive_room_ids ?? [];
    } catch {
      return [];
    }
  }
}
