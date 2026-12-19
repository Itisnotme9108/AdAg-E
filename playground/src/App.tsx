import { useCallback, useEffect, useState } from "react";
import { MediaRoom } from "./components/MediaRoom";
import { AgentPanel } from "./components/AgentPanel";

const CONTROL_API_URL =
  import.meta.env.VITE_CONTROL_API_URL ?? "http://127.0.0.1:8000";

interface ProjectItem {
  id: string;
  name: string;
}

interface TelemetryHealth {
  status: string;
  postgres?: { ok: boolean };
  redis?: { ok: boolean };
  media_provider?: {
    provider?: string;
    configured?: boolean;
    ok?: boolean;
    simulated?: boolean;
    latency_ms?: number | null;
    active_room_count?: number | null;
  };
}

export default function App() {
  const [controlOnline, setControlOnline] = useState(false);
  const [email, setEmail] = useState("dev@yourvideo.local");
  const [password, setPassword] = useState("DeveloperPass123!");
  const [devJwt, setDevJwt] = useState("");
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectId, setProjectId] = useState("");
  const [helperMsg, setHelperMsg] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryHealth | null>(null);

  const [roomId, setRoomId] = useState("");
  const [providerUrl, setProviderUrl] = useState("");
  const [token, setToken] = useState("");
  const [simulated, setSimulated] = useState(false);
  const [participantName, setParticipantName] = useState("Alice");
  const [allowVideo, setAllowVideo] = useState(true);
  const [allowScreen, setAllowScreen] = useState(true);

  const checkServers = useCallback(async () => {
    try {
      const r = await fetch(`${CONTROL_API_URL}/health`);
      setControlOnline(r.ok);
    } catch {
      setControlOnline(false);
    }
    if (devJwt) {
      try {
        const h = await fetch(`${CONTROL_API_URL}/v1/health`, {
          headers: { Authorization: `Bearer ${devJwt}` }
        });
        if (h.ok) setTelemetry((await h.json()) as TelemetryHealth);
      } catch {
        // ignore transient poll error
      }
    }
  }, [devJwt]);

  useEffect(() => {
    void checkServers();
    const timer = window.setInterval(() => void checkServers(), 5000);
    return () => window.clearInterval(timer);
  }, [checkServers]);

  const mintTokenForRoom = async (jwt: string, targetRoomId: string, name: string) => {
    const joinResp = await fetch(`${CONTROL_API_URL}/v1/rooms/${targetRoomId}/join`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`
      },
      body: JSON.stringify({
        participant_id: `guest_${Math.random().toString(36).slice(2, 8)}`,
        display_name: name
      })
    });
    if (!joinResp.ok) {
      throw new Error(`Mint token failed: ${await joinResp.text()}`);
    }
    const data = (await joinResp.json()) as {
      token: string;
      provider_url: string;
      simulated: boolean;
    };
    setToken(data.token);
    setProviderUrl(data.provider_url);
    setSimulated(Boolean(data.simulated));
  };

  const handleQuickSetup = async () => {
    setHelperMsg(null);
    try {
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
      if (!authResp.ok) throw new Error(`Auth failed: ${await authResp.text()}`);
      const jwt = ((await authResp.json()) as { access_token: string }).access_token;
      setDevJwt(jwt);

      const projListResp = await fetch(`${CONTROL_API_URL}/v1/projects`, {
        headers: { Authorization: `Bearer ${jwt}` }
      });
      const existing = (await projListResp.json()) as ProjectItem[];
      let projList = existing;
      let activePid = projectId || existing[0]?.id;
      if (!activePid) {
        const createProj = await fetch(`${CONTROL_API_URL}/v1/projects`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jwt}`
          },
          body: JSON.stringify({ name: "Playground Sandbox" })
        });
        const created = (await createProj.json()) as ProjectItem;
        projList = [created, ...existing];
        activePid = created.id;
      }
      setProjects(projList);
      setProjectId(activePid);

      const roomResp = await fetch(`${CONTROL_API_URL}/v1/rooms`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`
        },
        body: JSON.stringify({
          project_id: activePid,
          max_participants: 10,
          media_config: {
            audio: true,
            video: allowVideo,
            screen_share: allowScreen
          },
          default_permissions: {
            can_join: true,
            can_publish: true,
            can_publish_audio: true,
            can_publish_video: allowVideo,
            can_share_screen: allowScreen,
            can_subscribe: true,
            can_mute_self: true,
            can_disconnect_participants: false,
            can_manage_room: false
          }
        })
      });
      if (!roomResp.ok) throw new Error(`Create room failed: ${await roomResp.text()}`);
      const room = (await roomResp.json()) as { id: string };
      setRoomId(room.id);

      await mintTokenForRoom(jwt, room.id, participantName || "Alice");
      setHelperMsg(`Created room ${room.id} and minted short-lived participant token.`);
    } catch (err) {
      setHelperMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">
            YourVideo <span className="text-indigo-400">Playground</span>
          </h1>
          <p className="text-xs text-slate-400">
            Real-Time Audio / Video Infrastructure Tester (FastAPI + LiveKit Cloud)
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <span
            data-testid="control-status"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              controlOnline
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                controlOnline ? "bg-emerald-400" : "bg-rose-400"
              }`}
            />
            Control API: {controlOnline ? "online" : "offline"}
          </span>

          <span
            data-testid="provider-status"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              telemetry?.media_provider?.ok
                ? telemetry.media_provider.simulated
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                  : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-slate-700 bg-slate-800 text-slate-300"
            }`}
          >
            Provider:{" "}
            {telemetry?.media_provider
              ? `${telemetry.media_provider.provider}${
                  telemetry.media_provider.simulated ? " (mock)" : ""
                }`
              : "sign in to inspect"}
          </span>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-3">
        <aside className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
          <h2 className="text-sm font-semibold text-white">Control Plane Sandbox</h2>
          <p className="mt-1 text-xs text-slate-400">
            Authenticate as a developer, pick a project, create an A/V room, and mint a short-lived
            participant token. LiveKit secrets stay strictly on the backend.
          </p>

          <div className="mt-3 space-y-2.5">
            <label className="block text-xs text-slate-300">
              Developer Email
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
            </label>
            <label className="block text-xs text-slate-300">
              Developer Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
            </label>

            {projects.length > 0 && (
              <label className="block text-xs text-slate-300">
                Project
                <select
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="flex gap-4 pt-1 text-xs text-slate-300">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={allowVideo}
                  onChange={(e) => setAllowVideo(e.target.checked)}
                />
                Video
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={allowScreen}
                  onChange={(e) => setAllowScreen(e.target.checked)}
                />
                Screen Share
              </label>
            </div>

            <button
              type="button"
              data-testid="quick-setup-btn"
              onClick={() => void handleQuickSetup()}
              className="w-full rounded-lg border border-indigo-500/50 bg-indigo-600/20 px-3 py-2 text-xs font-semibold text-indigo-200 hover:bg-indigo-600/30"
            >
              Create Room &amp; Mint Token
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
              <div className="rounded border border-slate-800 bg-slate-950/90 p-2.5 font-mono text-[11px] text-slate-300">
                <div className="mb-1 font-semibold text-indigo-300">
                  Backend Health ({telemetry.status})
                </div>
                <div>
                  DB: {telemetry.postgres?.ok ? "ok" : "down"} · Redis:{" "}
                  {telemetry.redis?.ok ? "ok" : "down"}
                </div>
                <div>
                  Provider: {telemetry.media_provider?.provider ?? "—"} (
                  {telemetry.media_provider?.ok ? "ok" : "down"}
                  {telemetry.media_provider?.simulated ? ", mock" : ""})
                </div>
              </div>
            )}
          </div>
        </aside>

        <div className="space-y-6 lg:col-span-2">
          <MediaRoom
            controlApiUrl={CONTROL_API_URL}
            authToken={devJwt}
            roomId={roomId}
            onRoomIdChange={setRoomId}
            providerUrl={providerUrl}
            onProviderUrlChange={setProviderUrl}
            token={token}
            onTokenChange={setToken}
            simulated={simulated}
            participantName={participantName}
            onParticipantNameChange={setParticipantName}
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
