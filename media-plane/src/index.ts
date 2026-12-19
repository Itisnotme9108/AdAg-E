import crypto from "node:crypto";
import http from "node:http";
import { loadConfig } from "./config.js";
import { ControlPlaneClient } from "./controlClient.js";
import { logger } from "./logger.js";
import { RoomManager } from "./media/roomManager.js";
import { WorkerManager } from "./media/workerManager.js";
import { MetricsRegistry } from "./metrics.js";
import { RedisCoordinator } from "./signaling/redisCoord.js";
import { SignalingServer } from "./signaling/wsServer.js";

function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveCorsOrigin(
  req: http.IncomingMessage,
  allowedOrigins: string[]
): string | null {
  if (allowedOrigins.includes("*")) return "*";
  const reqOrigin = req.headers.origin;
  if (typeof reqOrigin === "string" && allowedOrigins.includes(reqOrigin)) {
    return reqOrigin;
  }
  return null;
}

export async function startMediaServer() {
  const config = loadConfig();
  const metrics = new MetricsRegistry();
  metrics.nodeId = config.nodeId;
  const workerManager = new WorkerManager(config);
  await workerManager.init();

  const roomManager = new RoomManager(config, workerManager, metrics);
  const redisCoord = new RedisCoordinator(config);
  const controlClient = new ControlPlaneClient(config, redisCoord);

  const httpServer = http.createServer(async (req, res) => {
    const reqPath = (req.url ?? "").split("?")[0];
    const corsOrigin = resolveCorsOrigin(req, config.corsOrigins);

    if (reqPath === "/health" && req.method === "GET") {
      const workerCount = workerManager.getWorkerPids().length;
      const redisOk = await redisCoord.ping();
      const healthy = workerCount > 0 && redisOk;
      const headers: Record<string, string> = {
        "Content-Type": "application/json"
      };
      if (corsOrigin) {
        headers["Access-Control-Allow-Origin"] = corsOrigin;
      }
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          status: healthy ? "ok" : "degraded",
          service: "yourvoice-media-plane",
          workers: workerCount,
          redis: { ok: redisOk }
        })
      );
      return;
    }

    if (reqPath === "/ready" && req.method === "GET") {
      const workerCount = workerManager.getWorkerPids().length;
      const redisOk = await redisCoord.ping();
      const ready = workerCount > 0 && redisOk && !signalingServer.isDraining();
      res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: ready ? "ready" : "not_ready",
          draining: signalingServer.isDraining(),
          workers: workerCount,
          redis: { ok: redisOk }
        })
      );
      return;
    }

    if (reqPath === "/metrics/prometheus" && req.method === "GET") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(metrics.toPrometheusText(roomManager.getStatsCounts()));
      return;
    }

    if (reqPath === "/internal/drain" && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }
      signalingServer.beginDrain();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "draining", nodeId: config.nodeId }));
      return;
    }

    if (reqPath === "/metrics" && req.method === "GET") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }

      const snapshot = metrics.snapshot(roomManager.getStatsCounts());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snapshot));
      return;
    }

    const closeMatch = reqPath.match(/^\/internal\/rooms\/([^/]+)\/close$/);
    if (closeMatch && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }

      const roomId = decodeURIComponent(closeMatch[1]);
      await signalingServer.forceCloseRoom(roomId, "closed_by_control_plane");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", roomId }));
      return;
    }

    const kickMatch = reqPath.match(/^\/internal\/rooms\/([^/]+)\/participants\/([^/]+)\/kick$/);
    if (kickMatch && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }

      const roomId = decodeURIComponent(kickMatch[1]);
      const participantId = decodeURIComponent(kickMatch[2]);
      await signalingServer.kickParticipant(roomId, participantId, "kicked_by_moderator");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", roomId, participantId }));
      return;
    }

    const aiAttachMatch = reqPath.match(/^\/internal\/rooms\/([^/]+)\/ai-bridge\/attach$/);
    if (aiAttachMatch && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        project_id: string;
        participant_id: string;
        external_user_id: string;
        display_name: string;
        session_id: string;
        max_participants: number;
        room_expires_at: string;
        target_ip: string;
        target_rtp_port: number;
        ssrc?: number;
      };
      const roomId = decodeURIComponent(aiAttachMatch[1]);
      const result = await signalingServer.attachAIBridge({
        roomId,
        projectId: body.project_id,
        participantId: body.participant_id,
        externalUserId: body.external_user_id,
        displayName: body.display_name,
        sessionId: body.session_id,
        maxParticipants: body.max_participants,
        expiresAtIso: body.room_expires_at,
        targetIp: body.target_ip,
        targetRtpPort: body.target_rtp_port,
        ssrc: body.ssrc
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    const aiDetachMatch = reqPath.match(/^\/internal\/rooms\/([^/]+)\/ai-bridge\/detach$/);
    if (aiDetachMatch && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        participant_id: string;
      };
      const roomId = decodeURIComponent(aiDetachMatch[1]);
      await signalingServer.detachAIBridge(roomId, body.participant_id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", roomId, participant_id: body.participant_id }));
      return;
    }

    const aiEventsMatch = reqPath.match(/^\/internal\/rooms\/([^/]+)\/ai-events$/);
    if (aiEventsMatch && req.method === "POST") {
      const secret = req.headers["x-internal-secret"];
      if (
        typeof secret !== "string" ||
        !constantTimeEquals(secret, config.internalApiSecret)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        type: string;
        payload: unknown;
      };
      const roomId = decodeURIComponent(aiEventsMatch[1]);
      signalingServer.broadcastAIEvent(roomId, body.type, body.payload);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "Not found" }));
  });

  const signalingServer = new SignalingServer(
    httpServer,
    config,
    roomManager,
    controlClient,
    redisCoord,
    metrics
  );

  workerManager.setOnWorkerDied((pid) => {
    void signalingServer.handleWorkerDied(pid);
  });

  try {
    await redisCoord.connect(
      (roomId) => {
        logger.info("Received room close broadcast from Redis", { roomId });
        void signalingServer.forceCloseRoom(roomId, "closed_by_control_plane");
      },
      (roomId, participantId, reason) => {
        logger.info("Received participant kick broadcast from Redis", {
          roomId,
          participantId
        });
        void signalingServer.kickParticipant(roomId, participantId, reason);
      }
    );
    await redisCoord.registerNodeHeartbeat(
      config.nodeId,
      config.publicSignalingUrl,
      0,
      false
    );
  } catch (err) {
    logger.warn("Redis coordinator unavailable at startup; continuing without pub/sub", {
      error: err instanceof Error ? err.message : String(err)
    });
  }

  await new Promise<void>((resolve) => {
    httpServer.listen(config.port, config.host, () => resolve());
  });

  logger.info("YourVoice Media Plane listening", {
    host: config.host,
    port: config.port,
    wsPath: "/ws"
  });

  return {
    config,
    httpServer,
    workerManager,
    roomManager,
    signalingServer,
    redisCoord,
    async stop() {
      await signalingServer.close();
      await redisCoord.close();
      await workerManager.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

// Run when invoked directly
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith("index.js") || process.argv[1].endsWith("index.ts"));

if (isMain) {
  startMediaServer()
    .then((server) => {
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info("Shutting down media plane...");
        await server.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    })
    .catch((err) => {
      logger.error("Failed to start media plane", {
        error: err instanceof Error ? err.message : String(err)
      });
      process.exit(1);
    });
}
