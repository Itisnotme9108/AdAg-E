import { useCallback, useEffect, useState } from "react";
import { VoiceRoom } from "./components/VoiceRoom";
import { AgentPanel } from "./components/AgentPanel";

const CONTROL_API_URL =
  import.meta.env.VITE_CONTROL_API_URL ?? "http://127.0.0.1:8000";
const DEFAULT_SIGNALING_URL =
  import.meta.env.VITE_SIGNALING_URL ?? "ws://127.0.0.1:3001/ws";

interface ServerStatus {
  controlOnline: boolean;
  mediaOnline: boolean;
}

interface TelemetryHealth {
  status: string;
  postgres?: { ok: boolean };
  redis?: { ok: boolean };
  database_counts?: { active_rooms?: number; joined_participants?: number };
  media_plane?: {
    reachable?: boolean;
    activeRooms?: number;
    activeParticipants?: number;
    cpuPercent?: number;
    memoryRssMb?: number;
    workerPids?: number[];
  };
}

export default function App() {
  const [serverStatus, setServerStatus] = useState<ServerStatus>({
    controlOnline: false,
    mediaOnline: false
  });

  // Dev helper credentials (stored only in memory during session, never hardcoded master secrets)
  const [email, setEmail] = useState("dev@yourvoice.local");
  const [password, setPassword] = useState("DeveloperPass123!");
  const [devJwt, setDevJwt] = useState<string>("");
  const [projectId, setProjectId] = useState<string>("");
  const [helperMsg, setHelperMsg] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryHealth | null>(null);

  // VoiceRoom state
  const [roomId, setRoomId] = useState("");
  const [token, setToken] = useState("");
  const [participantName, setParticipantName] = useState("Alice");
  const [iceServers, setIceServers] = useState<RTCIceServer[]>([
    { urls: "stun:127.0.0.1:3478" }
  ]);

  const checkServers = useCallback(async () => {
    const [ctrl, media] = await Promise.allSettled([
      fetch(`${CONTROL_API_URL}/health`),
      fetch(
        DEFAULT_SIGNALING_URL.replace(/^ws/, "http").replace(/\/ws$/, "/health")
      )
    ]);
    setServerStatus({
      controlOnline: ctrl.status === "fulfilled" && ctrl.value.ok,
      mediaOnline: media.status === "fulfilled" && media.value.ok
    });
    if (devJwt) {
      try {
        const h = await fetch(`${CONTROL_API_URL}/v1/health`, {
          headers: { Authorization: `Bearer ${devJwt}` }
        });
        if (h.ok) {
          setTelemetry((await h.json()) as TelemetryHealth);
        }
      } catch {
        // ignore transient telemetry poll errors
      }
    }
  }, [devJwt]);

  useEffect(() => {
    void checkServers();
    const timer = window.setInterval(() => void checkServers(), 5000);
    return () => window.clearInterval(timer);
  }, [checkServers]);

  const handleQuickSetup = async () => {
    setHelperMsg(null);
    try {
      // 1. Login or register dev user
      let authResp = await fetch(`${CONTROL_API_URL}/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      if (authResp.status === 401) {
        authResp = await fetch(`${CONTROL_API_URL}/v1/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, name: "Playground Dev", password })
        });
      }
      if (!authResp.ok) {
        throw new Error(`Auth failed: ${await authResp.text()}`);
      }
      const authData = (await authResp.json()) as { access_token: string };
      const jwt = authData.access_token;
      setDevJwt(jwt);

      // 2. Get or create project
      const projListResp = await fetch(`${CONTROL_API_URL}/v1/projects`, {
        headers: { Authorization: `Bearer ${jwt}` }
      });
      const projects = (await projListResp.json()) as Array<{ id: string }>;
      let projId = projects[0]?.id;
      if (!projId) {
        const createProj = await fetch(`${CONTROL_API_URL}/v1/projects`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jwt}`
          },
          body: JSON.stringify({ name: "Playground Sandbox" })
        });
        projId = ((await createProj.json()) as { id: string }).id;
      }
      setProjectId(projId);

      // 3. Create audio room
      const roomResp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`
        },
        body: JSON.stringify({
          project_id: projId,
          max_participants: 10,
          audio_only: true
        })
      });
      if (!roomResp.ok) {
        throw new Error(`Create room failed: ${await roomResp.text()}`);
      }
      const room = (await roomResp.json()) as { id: string };
      setRoomId(room.id);

      // 4. Mint token for current participant
      await mintTokenForRoom(jwt, room.id, participantName || "Alice");
      setHelperMsg(`Created room ${room.id} and minted token.`);
    } catch (err) {
      setHelperMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const mintTokenForRoom = async (
    jwt: string,
    targetRoomId: string,
    name: string
  ) => {
    const joinResp = await fetch(`${CONTROL_API_URL}/v1/rooms/${targetRoomId}/join`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`
      },
      body: JSON.stringify({
        participant_id: `${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}_${Math.floor(Math.random() * 10000)}`,
        display_name: name
      })
    });
    if (!joinResp.ok) {
      throw new Error(`Mint token failed: ${await joinResp.text()}`);
    }
    const data = (await joinResp.json()) as {
      token: string;
      ice_servers: RTCIceServer[];
    };
    setToken(data.token);
    if (Array.isArray(data.ice_servers) && data.ice_servers.length > 0) {
      setIceServers(data.ice_servers);
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">
            YourVoice <span className="text-indigo-400">Playground</span>
          </h1>
          <p className="text-xs text-slate-400">
            Self-hosted Audio-Only WebRTC Infrastructure (FastAPI + mediasoup SFU)
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <span
            data-testid="control-status"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              serverStatus.controlOnline
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                serverStatus.controlOnline ? "bg-emerald-400" : "bg-rose-400"
              }`}
            />
            Control API: {serverStatus.controlOnline ? "online" : "offline"}
          </span>

          <span
            data-testid="media-status"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              serverStatus.mediaOnline
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                serverStatus.mediaOnline ? "bg-emerald-400" : "bg-rose-400"
              }`}
            />
            Media SFU: {serverStatus.mediaOnline ? "online" : "offline"}
          </span>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Dev Token / Room Provisioning Helper */}
        <aside className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
          <h2 className="text-sm font-semibold text-white">
            Control Plane Sandbox
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Create a room and mint a signed short-lived access token via Control
            API. Never embed API secrets in client code.
          </p>

          <div className="mt-3 space-y-2.5">
            <label className="block text-xs text-slate-300">
              Developer Email
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />
            </label>
            <label className="block text-xs text-slate-300">
              Developer Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />
            </label>

            <button
              type="button"
              data-testid="quick-setup-btn"
              onClick={() => void handleQuickSetup()}
              className="w-full rounded-lg border border-indigo-500/50 bg-indigo-600/20 px-3 py-2 text-xs font-semibold text-indigo-200 hover:bg-indigo-600/30"
            >
              Create Room & Mint Token
            </button>

            {projectId && (
              <div className="rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-400">
                Project: {projectId}
              </div>
            )}

            {helperMsg && (
              <div className="rounded border border-slate-700 bg-slate-950 p-2 text-xs text-slate-300">
                {helperMsg}
              </div>
            )}

            {telemetry && (
              <div
                data-testid="health-dashboard"
                className="rounded border border-slate-800 bg-slate-950/90 p-2.5 font-mono text-[11px] text-slate-300"
              >
                <div className="mb-1 font-semibold text-indigo-300">
                  SFU Health ({telemetry.status})
                </div>
                <div>
                  DB: {telemetry.postgres?.ok ? "ok" : "down"} · Redis:{" "}
                  {telemetry.redis?.ok ? "ok" : "down"}
                </div>
                <div>
                  Rooms: {telemetry.media_plane?.activeRooms ?? 0} · Peers:{" "}
                  {telemetry.media_plane?.activeParticipants ?? 0}
                </div>
                <div>
                  CPU: {telemetry.media_plane?.cpuPercent ?? 0}% · RSS:{" "}
                  {telemetry.media_plane?.memoryRssMb ?? 0}MB
                </div>
              </div>
            )}
          </div>
        </aside>

        <div className="space-y-6 lg:col-span-2">
          <VoiceRoom
            controlApiUrl={CONTROL_API_URL}
            defaultSignalingUrl={DEFAULT_SIGNALING_URL}
            roomId={roomId}
            onRoomIdChange={setRoomId}
            token={token}
            onTokenChange={setToken}
            participantName={participantName}
            onParticipantNameChange={setParticipantName}
            iceServers={iceServers}
            canQuickMint={Boolean(devJwt)}
            onQuickMintToken={async (rid, name) => {
              await mintTokenForRoom(devJwt, rid, name);
            }}
          />
          <AgentPanel
            controlApiUrl={CONTROL_API_URL}
            authToken={devJwt}
            roomId={roomId}
          />
        </div>
      </div>
    </div>
  );
}
