import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { RoomManager } from "../src/media/roomManager.js";
import { WorkerManager } from "../src/media/workerManager.js";
import { MetricsRegistry } from "../src/metrics.js";

describe("MediaConfig Production Validation", () => {
  it("rejects default secrets and localhost addresses in production", () => {
    expect(() =>
      loadConfig({
        YOURVOICE_ENV: "production",
        INTERNAL_API_SECRET: "dev-internal-control-media-secret-change-me",
        CONTROL_INTERNAL_URL: "http://control-plane:8000",
        REDIS_URL: "redis://redis.internal:6379/0",
        MEDIASOUP_ANNOUNCED_IP: "203.0.113.10"
      })
    ).toThrow(/INTERNAL_API_SECRET/);

    expect(() =>
      loadConfig({
        YOURVOICE_ENV: "production",
        INTERNAL_API_SECRET: "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
        CONTROL_INTERNAL_URL: "http://127.0.0.1:8000",
        REDIS_URL: "redis://redis.internal:6379/0",
        MEDIASOUP_ANNOUNCED_IP: "203.0.113.10"
      })
    ).toThrow(/CONTROL_INTERNAL_URL/);

    expect(() =>
      loadConfig({
        YOURVOICE_ENV: "production",
        INTERNAL_API_SECRET: "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
        CONTROL_INTERNAL_URL: "http://control-plane:8000",
        REDIS_URL: "redis://redis.internal:6379/0",
        MEDIASOUP_ANNOUNCED_IP: "127.0.0.1"
      })
    ).toThrow(/MEDIASOUP_ANNOUNCED_IP/);

    const valid = loadConfig({
      YOURVOICE_ENV: "production",
      INTERNAL_API_SECRET: "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
      CONTROL_INTERNAL_URL: "http://control-plane:8000",
      REDIS_URL: "redis://redis.internal:6379/0",
      MEDIASOUP_ANNOUNCED_IP: "203.0.113.10",
      CORS_ORIGINS: "https://app.example.com"
    });
    expect(valid.announcedIp).toBe("203.0.113.10");
  });
});

describe("mediasoup Worker and Audio-Only RoomManager", () => {
  const config = loadConfig();
  const workerManager = new WorkerManager({ ...config, workerCount: 1 });
  const metrics = new MetricsRegistry();
  const roomManager = new RoomManager(config, workerManager, metrics);

  beforeAll(async () => {
    await workerManager.init();
  });

  afterAll(async () => {
    await workerManager.close();
  });

  it("spawns real mediasoup-worker and creates audio-only router with Opus", async () => {
    const pids = workerManager.getWorkerPids();
    expect(pids.length).toBe(1);
    expect(pids[0]).toBeGreaterThan(0);

    const room = await roomManager.getOrCreateRoom({
      roomId: "test-room-1",
      projectId: "proj-1",
      maxParticipants: 2,
      expiresAtIso: new Date(Date.now() + 60_000).toISOString()
    });

    const codecs = room.router.rtpCapabilities.codecs ?? [];
    expect(codecs.some((c) => c.mimeType === "audio/opus")).toBe(true);
    expect(codecs.some((c) => c.kind === "video")).toBe(false);

    const peer1 = await roomManager.addPeer(room, {
      participantId: "p1",
      externalUserId: "alice",
      displayName: "Alice",
      projectId: "proj-1",
      sessionId: "sess-1",
      permissions: {
        join: true,
        publishAudio: true,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });

    const sendTransport = await roomManager.createWebRtcTransport(room, peer1, "send");
    expect(sendTransport.id).toBeTruthy();
    expect(sendTransport.iceCandidates.length).toBeGreaterThan(0);

    // Reconnecting solo peer must NOT close the room router
    const peer1Reconnect = await roomManager.addPeer(room, {
      participantId: "p1",
      externalUserId: "alice",
      displayName: "Alice",
      projectId: "proj-1",
      sessionId: "sess-1",
      permissions: {
        join: true,
        publishAudio: false,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });
    expect(room.router.closed).toBe(false);
    await expect(roomManager.createWebRtcTransport(room, peer1Reconnect, "send")).rejects.toThrow(
      /PERMISSION_DENIED/
    );

    const peer2 = await roomManager.addPeer(room, {
      participantId: "p2",
      externalUserId: "bob",
      displayName: "Bob",
      projectId: "proj-1",
      sessionId: "sess-1",
      permissions: {
        join: true,
        publishAudio: true,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });
    expect(peer2.participantId).toBe("p2");

    // 3rd participant rejected due to maxParticipants=2
    await expect(
      roomManager.addPeer(room, {
        participantId: "p3",
        externalUserId: "charlie",
        displayName: "Charlie",
        projectId: "proj-1",
        sessionId: "sess-1",
        permissions: {
          join: true,
          publishAudio: true,
          subscribeAudio: true,
          muteSelf: true,
          disconnectParticipant: false
        }
      })
    ).rejects.toThrow("ROOM_FULL");

    await roomManager.removePeer("test-room-1", "p1");
    await roomManager.removePeer("test-room-1", "p2");
    expect(roomManager.getRoom("test-room-1")).toBeUndefined();
  });

  it("handles unexpected worker termination and respawns replacement worker", async () => {
    const localConfig = loadConfig();
    const wm = new WorkerManager({ ...localConfig, workerCount: 1 });
    const localMetrics = new MetricsRegistry();
    const rm = new RoomManager(localConfig, wm, localMetrics);

    const diedPids: number[] = [];
    wm.setOnWorkerDied((pid) => {
      diedPids.push(pid);
      for (const r of rm.getRoomsByWorkerPid(pid)) {
        void rm.closeRoom(r.roomId);
      }
    });

    await wm.init();
    const initialPid = wm.getWorkerPids()[0];
    expect(initialPid).toBeGreaterThan(0);

    await rm.getOrCreateRoom({
      roomId: "worker-crash-room",
      projectId: "proj-1",
      maxParticipants: 4,
      expiresAtIso: new Date(Date.now() + 60_000).toISOString()
    });
    expect(rm.getRoomsByWorkerPid(initialPid).length).toBe(1);

    // Simulate OS crash of mediasoup-worker subprocess
    process.kill(initialPid, "SIGKILL");

    await expect
      .poll(() => diedPids.includes(initialPid) && wm.getWorkerPids().length === 1, {
        timeout: 5000,
        intervals: [100]
      })
      .toBe(true);

    const newPid = wm.getWorkerPids()[0];
    expect(newPid).toBeGreaterThan(0);
    expect(newPid).not.toBe(initialPid);
    expect(rm.getRoom("worker-crash-room")).toBeUndefined();

    // New room can be created cleanly on the replacement worker
    const recoveredRoom = await rm.getOrCreateRoom({
      roomId: "worker-recovered-room",
      projectId: "proj-1",
      maxParticipants: 4,
      expiresAtIso: new Date(Date.now() + 60_000).toISOString()
    });
    expect(recoveredRoom.workerPid).toBe(newPid);

    await rm.closeRoom("worker-recovered-room");
    await wm.close();
  });

  it("enforces internal endpoint auth, cleans up WS disconnect, and notifies clients on worker death", async () => {
    const http = await import("node:http");
    const { WebSocket } = await import("ws");
    const { startMediaServer } = await import("../src/index.js");

    // Mock tiny local Control Plane HTTP server for this unit test
    const recordedEvents: Array<Record<string, unknown>> = [];
    const mockControlServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        if (req.url === "/internal/v1/tokens/verify") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              valid: true,
              project_id: "proj-ws",
              room_id: parsed.room_id,
              participant_id: "part-ws-1",
              external_user_id: "ws_user_1",
              display_name: "WS User 1",
              session_id: "sess-ws-1",
              max_participants: 4,
              room_expires_at: new Date(Date.now() + 60_000).toISOString(),
              permissions: {
                join: true,
                publishAudio: true,
                subscribeAudio: true,
                muteSelf: true,
                disconnectParticipant: false
              }
            })
          );
          return;
        }
        if (req.url === "/internal/v1/sessions/events") {
          recordedEvents.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", persisted: true }));
          return;
        }
        if (req.url === "/internal/v1/rooms/active-check") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ inactive_room_ids: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockControlServer.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockControlServer.address() as { port: number }).port;

    const prevEnv = { ...process.env };
    process.env.MEDIA_PORT = "0";
    process.env.CONTROL_INTERNAL_URL = `http://127.0.0.1:${mockPort}`;
    process.env.MEDIASOUP_MIN_PORT = "40200";
    process.env.MEDIASOUP_MAX_PORT = "40250";

    const server = await startMediaServer();
    const mediaPort = (server.httpServer.address() as { port: number }).port;

    try {
      // Internal endpoints reject missing/wrong secret
      const unauthMetrics = await fetch(`http://127.0.0.1:${mediaPort}/metrics`);
      expect(unauthMetrics.status).toBe(401);
      const unauthClose = await fetch(
        `http://127.0.0.1:${mediaPort}/internal/rooms/room-1/close`,
        { method: "POST" }
      );
      expect(unauthClose.status).toBe(401);

      // Connect WS and join room, then disconnect unexpectedly
      const ws1 = new WebSocket(`ws://127.0.0.1:${mediaPort}/ws`);
      await new Promise<void>((resolve) => ws1.once("open", resolve));
      ws1.send(
        JSON.stringify({
          protocolVersion: "1.0",
          requestId: "req-join-1",
          type: "room.join",
          payload: { roomId: "ws-room-1", token: "valid-mock-room-token-12345" }
        })
      );
      const joinedMsg = await new Promise<Record<string, unknown>>((resolve) => {
        ws1.once("message", (d) => resolve(JSON.parse(d.toString())));
      });
      expect(joinedMsg.type).toBe("room.joined");
      expect(server.roomManager.getStatsCounts().activeParticipants).toBe(1);

      ws1.terminate();
      await expect
        .poll(() => server.roomManager.getStatsCounts().activeParticipants, {
          timeout: 3000,
          intervals: [50]
        })
        .toBe(0);
      expect(server.roomManager.getRoom("ws-room-1")).toBeUndefined();
      await expect
        .poll(() => recordedEvents.some((e) => e.event === "participant_left"), {
          timeout: 3000,
          intervals: [50]
        })
        .toBe(true);

      // Join again and kill worker -> client receives room.closed and room_closed event is emitted
      const ws2 = new WebSocket(`ws://127.0.0.1:${mediaPort}/ws`);
      await new Promise<void>((resolve) => ws2.once("open", resolve));
      const closedPromise = new Promise<Record<string, unknown>>((resolve) => {
        ws2.on("message", (d) => {
          const m = JSON.parse(d.toString()) as Record<string, unknown>;
          if (m.type === "room.closed") resolve(m);
        });
      });
      ws2.send(
        JSON.stringify({
          protocolVersion: "1.0",
          requestId: "req-join-2",
          type: "room.join",
          payload: { roomId: "ws-room-2", token: "valid-mock-room-token-12345" }
        })
      );
      await expect
        .poll(() => server.roomManager.getStatsCounts().activeRooms, {
          timeout: 3000,
          intervals: [50]
        })
        .toBe(1);

      const workerPid = server.workerManager.getWorkerPids()[0];
      process.kill(workerPid, "SIGKILL");

      const closedEvent = await closedPromise;
      expect((closedEvent.payload as Record<string, unknown>).reason).toBe("media_worker_died");
      await expect
        .poll(
          () =>
            recordedEvents.some(
              (e) =>
                e.event === "room_closed" &&
                (e.metadata as Record<string, unknown> | undefined)?.reason === "media_worker_died"
            ),
          { timeout: 3000, intervals: [50] }
        )
        .toBe(true);
    } finally {
      Object.assign(process.env, prevEnv);
      await server.stop();
      await new Promise<void>((resolve) => mockControlServer.close(() => resolve()));
    }
  });

  it("supports multi-worker PipeTransport routing, draining, IP limits, and Prometheus metrics", async () => {
    const localConfig = {
      ...loadConfig(),
      workerCount: 2,
      maxPeersPerWorker: 1,
      rtcMinPort: 40300,
      rtcMaxPort: 40360
    };
    const wm = new WorkerManager(localConfig);
    const metrics = new MetricsRegistry();
    metrics.nodeId = "test-node-1";
    const rm = new RoomManager(localConfig, wm, metrics);
    await wm.init();
    expect(wm.getWorkerPids().length).toBe(2);

    const room = await rm.getOrCreateRoom({
      roomId: "pipe-room-1",
      projectId: "proj-pipe",
      maxParticipants: 4,
      expiresAtIso: new Date(Date.now() + 60_000).toISOString()
    });

    const p1 = await rm.addPeer(room, {
      participantId: "pipe-p1",
      externalUserId: "u1",
      displayName: "U1",
      projectId: "proj-pipe",
      sessionId: "s1",
      permissions: {
        join: true,
        publishAudio: true,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });
    const p2 = await rm.addPeer(room, {
      participantId: "pipe-p2",
      externalUserId: "u2",
      displayName: "U2",
      projectId: "proj-pipe",
      sessionId: "s1",
      permissions: {
        join: true,
        publishAudio: true,
        subscribeAudio: true,
        muteSelf: true,
        disconnectParticipant: false
      }
    });
    expect(p1.workerPid).not.toBe(p2.workerPid);
    expect(room.workerRouters.size).toBe(2);

    // Pipe producer across workers via real mediasoup PipeTransport
    const sendTr1 = await rm.createWebRtcTransport(room, p1, "send");
    const prod1 = await rm.createAudioProducer(p1, sendTr1.id, {
      codecs: [
        {
          mimeType: "audio/opus",
          payloadType: 111,
          clockRate: 48000,
          channels: 2
        }
      ],
      encodings: [{ ssrc: 12345678 }]
    });
    const recvTr2 = await rm.createWebRtcTransport(room, p2, "recv");
    const { consumer } = await rm.createAudioConsumer(
      room,
      p2,
      recvTr2.id,
      prod1.id,
      room.router.rtpCapabilities
    );
    expect(consumer.id).toBeTruthy();
    expect(room.pipedProducers.size).toBe(1);

    const prom = metrics.toPrometheusText(rm.getStatsCounts());
    expect(prom).toContain("yourvoice_media_active_rooms 1");
    expect(prom).toContain("yourvoice_media_workers_alive 2");

    // Verify AIMediaBridge PlainTransport attach/tap/detach
    const aiAttached = await rm.attachAIBridgePeer({
      roomId: "pipe-room-1",
      projectId: "proj-pipe",
      participantId: "ai-agent-1",
      externalUserId: "agent_1",
      displayName: "AI Assistant",
      sessionId: "s1",
      maxParticipants: 4,
      expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
      targetIp: "127.0.0.1",
      targetRtpPort: 45000
    });
    expect(aiAttached.producerId).toBeTruthy();
    expect(aiAttached.ingestPort).toBeGreaterThan(0);
    expect(aiAttached.bridge.consumers.has(prod1.id)).toBe(true);
    await rm.detachAIBridgePeer("pipe-room-1", "ai-agent-1");
    expect(rm.aiBridge.getSession("pipe-room-1:ai-agent-1")).toBeUndefined();

    await rm.closeRoom("pipe-room-1");
    await wm.close();
  });
});
