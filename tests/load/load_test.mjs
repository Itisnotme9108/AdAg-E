const CONTROL_API_URL = process.env.CONTROL_API_URL ?? "http://127.0.0.1:8000";
const MEDIA_HTTP_URL = process.env.MEDIA_HTTP_URL ?? "http://127.0.0.1:3001";
const INTERNAL_API_SECRET =
  process.env.INTERNAL_API_SECRET ?? "dev-internal-control-media-secret-change-me";
const CONCURRENT_ROOMS = Number(process.env.CONCURRENT_ROOMS ?? "5");
const PEERS_PER_ROOM = Number(process.env.PEERS_PER_ROOM ?? "4");
const HOLD_MS = Number(process.env.HOLD_MS ?? "1500");

async function apiJson(path, init = {}) {
  const resp = await fetch(`${CONTROL_API_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${path}: ${await resp.text()}`);
  }
  return await resp.json();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function joinPeerWs(signalingUrl, roomId, token) {
  const start = Date.now();
  const ws = new WebSocket(signalingUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(e), { once: true });
  });

  const sendReq = (type, payload) =>
    new Promise((resolve, reject) => {
      const requestId = `load_${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => reject(new Error(`Timeout ${type}`)), 10_000);
      const onMsg = (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.requestId === requestId) {
          clearTimeout(timer);
          ws.removeEventListener("message", onMsg);
          if (msg.type === "error") reject(new Error(msg.payload?.message ?? "error"));
          else resolve(msg.payload);
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ protocolVersion: "1.0", requestId, type, payload }));
    });

  await sendReq("room.join", { roomId, token });
  await sendReq("transport.create", { direction: "send" });
  await sendReq("transport.create", { direction: "recv" });
  return { ws, sendReq, latencyMs: Date.now() - start };
}

async function main() {
  const tag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const reg = await apiJson("/v1/auth/register", {
    method: "POST",
    body: JSON.stringify({
      email: `load_${tag}@yourvoice.test`,
      name: "Load Tester",
      password: "StrongPassword123!"
    })
  });
  const proj = await apiJson("/v1/projects", {
    method: "POST",
    headers: { Authorization: `Bearer ${reg.access_token}` },
    body: JSON.stringify({ name: `Load ${tag}` })
  });
  const keyResp = await apiJson(`/v1/projects/${proj.id}/api-keys`, {
    method: "POST",
    headers: { Authorization: `Bearer ${reg.access_token}` },
    body: JSON.stringify({ name: "load-key" })
  });
  const apiKey = keyResp.api_key;

  const rooms = [];
  for (let r = 0; r < CONCURRENT_ROOMS; r++) {
    const room = await apiJson("/v1/rooms", {
      method: "POST",
      headers: { "X-API-Key": apiKey },
      body: JSON.stringify({ max_participants: Math.max(2, PEERS_PER_ROOM) })
    });
    rooms.push(room.id);
  }

  const peerTasks = [];
  const latencies = [];
  let errors = 0;

  for (const roomId of rooms) {
    for (let p = 0; p < PEERS_PER_ROOM; p++) {
      peerTasks.push(
        (async () => {
          try {
            const j = await apiJson(`/v1/rooms/${roomId}/join`, {
              method: "POST",
              headers: { "X-API-Key": apiKey },
              body: JSON.stringify({
                participant_id: `load_p_${p}`,
                display_name: `Peer ${p}`
              })
            });
            const conn = await joinPeerWs(j.signaling_url, roomId, j.token);
            latencies.push(conn.latencyMs);
            return conn;
          } catch (err) {
            errors += 1;
            return null;
          }
        })()
      );
    }
  }

  const conns = (await Promise.all(peerTasks)).filter(Boolean);
  await new Promise((r) => setTimeout(r, HOLD_MS));

  const metricsResp = await fetch(`${MEDIA_HTTP_URL}/metrics`, {
    headers: { "X-Internal-Secret": INTERNAL_API_SECRET }
  });
  const metrics = await metricsResp.json();

  await Promise.all(
    conns.map(async (c) => {
      try {
        await c.sendReq("room.leave", { reason: "load_complete" });
      } catch {}
      c.ws.close();
    })
  );
  await Promise.all(
    rooms.map((id) =>
      apiJson(`/v1/rooms/${id}/close`, {
        method: "POST",
        headers: { "X-API-Key": apiKey }
      }).catch(() => {})
    )
  );

  latencies.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        concurrentRooms: CONCURRENT_ROOMS,
        peersPerRoom: PEERS_PER_ROOM,
        totalTargetPeers: CONCURRENT_ROOMS * PEERS_PER_ROOM,
        connectedPeers: conns.length,
        errors,
        joinLatencyP50Ms: percentile(latencies, 50),
        joinLatencyP95Ms: percentile(latencies, 95),
        mediaMetricsAtPeak: {
          activeRooms: metrics.activeRooms,
          activeParticipants: metrics.activeParticipants,
          cpuPercent: metrics.cpuPercent,
          memoryRssMb: metrics.memoryRssMb,
          workerPids: metrics.workerPids
        }
      },
      null,
      2
    )
  );
  if (errors > 0 || conns.length !== CONCURRENT_ROOMS * PEERS_PER_ROOM) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
