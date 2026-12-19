import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  FolderKanban,
  Radio,
  RefreshCw,
  Server,
  Users
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { useAuth } from "../../app/AuthContext";
import { useMediaSession } from "../../app/MediaSessionContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorBanner,
  PageHeader,
  StatusDot
} from "../../components/ui/Primitives";
import { billingApi, healthApi, projectsApi, roomsApi } from "../../services/api/endpoints";
import { formatBytes, formatDateTime, formatDuration, shortUuid } from "../../utils/format";

export function DashboardPage() {
  const { token, selectedProjectId, setSelectedProjectId } = useAuth();
  const { snapshot } = useMediaSession();
  const [projectId, setProjectId] = useState(selectedProjectId);

  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: () => projectsApi.list(token!),
    enabled: Boolean(token)
  });

  const roomsQuery = useQuery({
    queryKey: ["rooms", "all"],
    queryFn: () => roomsApi.list(token!),
    enabled: Boolean(token)
  });

  const healthQuery = useQuery({
    queryKey: ["v1-health"],
    queryFn: () => healthApi.controlHealth(token!),
    enabled: Boolean(token),
    refetchInterval: 10_000
  });

  const activePid = projectId || projectsQuery.data?.[0]?.id || "";

  const usageQuery = useQuery({
    queryKey: ["project-usage", activePid],
    queryFn: () => projectsApi.getUsage(token!, activePid),
    enabled: Boolean(token && activePid)
  });

  const sessionsQuery = useQuery({
    queryKey: ["project-sessions", activePid],
    queryFn: () => projectsApi.listSessions(token!, activePid),
    enabled: Boolean(token && activePid)
  });

  const exportQuery = useQuery({
    queryKey: ["project-usage-export", activePid],
    queryFn: () => billingApi.exportUsageJson(token!, activePid),
    enabled: Boolean(token && activePid)
  });

  const projects = projectsQuery.data ?? [];
  const rooms = roomsQuery.data ?? [];
  const activeRooms = rooms.filter((r) => r.status === "active");
  const sessions = sessionsQuery.data ?? [];
  const activeSessions = sessions.filter((s) => s.status === "active");
  const health = healthQuery.data;

  const chartData = (exportQuery.data?.line_items ?? []).slice(-12).map((item) => ({
    label: new Date(item.recorded_at).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit"
    }),
    seconds: item.duration_seconds,
    bytesKb: Math.round((item.audio_bytes_sent + item.audio_bytes_received) / 1024)
  }));

  const refreshAll = () => {
    void projectsQuery.refetch();
    void roomsQuery.refetch();
    void healthQuery.refetch();
    if (activePid) {
      void usageQuery.refetch();
      void sessionsQuery.refetch();
      void exportQuery.refetch();
    }
  };

  return (
    <div>
      <PageHeader
        title="Platform Overview"
        description="Real-time control plane, LiveKit provider health, and active workspace inventory."
        actions={
          <div className="flex items-center gap-3">
            {projects.length > 0 && (
              <div className="w-60">
                <ProjectSelector
                  label=""
                  value={activePid}
                  onChange={(pid) => {
                    setProjectId(pid);
                    setSelectedProjectId(pid);
                  }}
                />
              </div>
            )}
            <Button size="sm" variant="secondary" onClick={refreshAll}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        }
      />

      {(projectsQuery.error || healthQuery.error || roomsQuery.error) && (
        <div className="mb-5">
          <ErrorBanner
            message={
              (projectsQuery.error as Error)?.message ??
              (healthQuery.error as Error)?.message ??
              (roomsQuery.error as Error)?.message
            }
            onRetry={refreshAll}
          />
        </div>
      )}

      {/* KPI Row */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Projects</span>
            <FolderKanban className="h-4 w-4 text-zinc-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-white">
            {projectsQuery.isLoading ? "—" : projects.length}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            Owned active projects
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Active Rooms</span>
            <Radio className="h-4 w-4 text-violet-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-white">
            {roomsQuery.isLoading ? "—" : activeRooms.length}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {rooms.length} total rooms · {health?.media_provider.active_room_count ?? 0} provider rooms live
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Active Sessions / Peers</span>
            <Users className="h-4 w-4 text-blue-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-white">
            {healthQuery.isLoading
              ? "—"
              : `${activeSessions.length} / ${health?.database_counts.joined_participants ?? 0}`}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {health?.database_counts.joined_participants ?? 0} DB joined participants
          </div>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Infrastructure Health</span>
            <Server className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Badge tone={health?.status === "ok" ? "success" : "warning"}>
              <StatusDot tone={health?.status === "ok" ? "success" : "warning"} />
              {health?.status ?? "Checking"}
            </Badge>
          </div>
          <div className="mt-2 text-[11px] text-zinc-500">
            PG: {health?.postgres.ok ? "ok" : "down"} · Redis: {health?.redis.ok ? "ok" : "down"} ·
            Provider ({health?.media_provider.provider ?? "—"}): {health?.media_provider.ok ? "ok" : "down"}
            {health?.media_provider.simulated ? " (mock)" : ""}
          </div>
        </Card>
      </div>

      {/* Infrastructure + Usage Row */}
      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Recorded Media Usage History"
            description="Persisted usage records from GET /v1/projects/{id}/usage/export."
            action={
              activePid ? (
                <Link to="/usage" className="text-xs font-medium text-violet-400 hover:text-violet-300">
                  Full Analytics →
                </Link>
              ) : null
            }
          />
          <div className="p-5">
            {!activePid ? (
              <EmptyState
                icon={<FolderKanban className="h-5 w-5" />}
                title="No project selected"
                description="Create your first project to track room sessions, audio minutes, and usage analytics."
                action={
                  <Link to="/projects">
                    <Button variant="primary" size="sm">Create Project</Button>
                  </Link>
                }
              />
            ) : exportQuery.isLoading ? (
              <div className="py-12 text-center text-xs text-zinc-500">Loading usage records...</div>
            ) : chartData.length === 0 ? (
              <EmptyState
                icon={<Activity className="h-5 w-5" />}
                title="No usage records yet"
                description="Actual usage bars will appear after participants complete audio sessions in this project."
                action={
                  <Link to="/tools/voice-playground">
                    <Button variant="secondary" size="sm">Open Live Voice Playground</Button>
                  </Link>
                }
              />
            ) : (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData}>
                    <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                    <XAxis dataKey="label" tick={{ fill: "#71717a", fontSize: 11 }} />
                    <YAxis tick={{ fill: "#71717a", fontSize: 11 }} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "#14151a",
                        borderColor: "rgba(255,255,255,0.1)",
                        fontSize: "12px"
                      }}
                    />
                    <Bar dataKey="seconds" name="Duration (s)" fill="#7c5cff" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Media Provider Status"
            description="Live status via Control Plane /v1/health."
          />
          <dl className="divide-y divide-white/[0.06] px-5 text-xs">
            <div className="flex justify-between py-2.5">
              <dt className="text-zinc-400">Provider</dt>
              <dd className="font-mono text-zinc-200">
                {health?.media_provider.provider ?? "—"}
                {health?.media_provider.simulated ? " (simulated)" : ""}
              </dd>
            </div>
            <div className="flex justify-between py-2.5">
              <dt className="text-zinc-400">Provider Latency</dt>
              <dd className="font-mono text-zinc-200">
                {health?.media_provider.latency_ms != null
                  ? `${health.media_provider.latency_ms} ms`
                  : "—"}
              </dd>
            </div>
            <div className="flex justify-between py-2.5">
              <dt className="text-zinc-400">Active Provider Rooms</dt>
              <dd className="font-mono text-zinc-200">
                {health?.media_provider.active_room_count ?? "—"}
              </dd>
            </div>
            <div className="flex justify-between py-2.5">
              <dt className="text-zinc-400">Project Duration Total</dt>
              <dd className="font-mono text-zinc-200">
                {usageQuery.data ? formatDuration(usageQuery.data.total_duration_seconds) : "—"}
              </dd>
            </div>
            <div className="flex justify-between py-2.5">
              <dt className="text-zinc-400">Project Audio TX / RX</dt>
              <dd className="font-mono text-zinc-200">
                {usageQuery.data
                  ? `${formatBytes(usageQuery.data.total_audio_bytes_sent)} / ${formatBytes(
                      usageQuery.data.total_audio_bytes_received
                    )}`
                  : "—"}
              </dd>
            </div>
          </dl>
        </Card>
      </div>

      {/* Recent Rooms & Session Events */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="Recent Rooms"
            description="Latest rooms across your owned projects."
            action={
              <Link to="/rooms" className="text-xs font-medium text-violet-400 hover:text-violet-300">
                Manage Rooms →
              </Link>
            }
          />
          {rooms.length === 0 ? (
            <div className="p-5">
              <EmptyState
                icon={<Radio className="h-5 w-5" />}
                title="No rooms created"
                description="Create an audio-only room to mint participant tokens and test WebRTC audio."
                action={
                  <Link to="/rooms">
                    <Button size="sm" variant="primary">Create Room</Button>
                  </Link>
                }
              />
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {rooms.slice(0, 6).map((room) => (
                <Link
                  key={room.id}
                  to={`/rooms/${room.id}`}
                  className="flex items-center justify-between px-5 py-3 text-xs transition-colors hover:bg-white/[0.03]"
                >
                  <div>
                    <div className="font-medium text-zinc-100">
                      {room.external_name || shortUuid(room.id, 12)}
                    </div>
                    <div className="font-mono text-[11px] text-zinc-500">
                      {room.id}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-[11px] text-zinc-400">
                      {room.active_participants}/{room.max_participants} peers
                    </span>
                    <Badge tone={room.status === "active" ? "success" : "neutral"}>
                      {room.status}
                    </Badge>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Recent Session Events"
            description="Real LiveKit media events captured from your browser session."
            action={
              <Link to="/tools/events" className="text-xs font-medium text-violet-400 hover:text-violet-300">
                Event Logs →
              </Link>
            }
          />
          {snapshot.events.length === 0 ? (
            <div className="p-5 text-xs text-zinc-500">
              No live media events recorded in this session yet. Join a room in the{" "}
              <Link to="/tools/voice-playground" className="text-violet-400 hover:underline">
                Live Voice Playground
              </Link>{" "}
              to observe real-time events.
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {snapshot.events.slice(0, 6).map((ev) => (
                <div key={ev.id} className="flex items-start justify-between gap-3 px-5 py-2.5 text-xs">
                  <div>
                    <span className="font-mono text-[11px] font-medium text-zinc-200">{ev.event}</span>
                    <p className="mt-0.5 text-[11px] text-zinc-400">{ev.message}</p>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                    {formatDateTime(ev.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
