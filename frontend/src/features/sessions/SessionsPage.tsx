import { useQuery } from "@tanstack/react-query";
import { ListChecks, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../app/AuthContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  PageHeader
} from "../../components/ui/Primitives";
import { projectsApi } from "../../services/api/endpoints";
import { formatDateTime, formatDuration } from "../../utils/format";

export function SessionsPage() {
  const { token, selectedProjectId } = useAuth();
  const [projectId, setProjectId] = useState(selectedProjectId);

  const sessionsQuery = useQuery({
    queryKey: ["project-sessions", projectId],
    queryFn: () => projectsApi.listSessions(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const sessions = sessionsQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Sessions"
        description="Active and completed room session instances per project (GET /v1/projects/{id}/sessions)."
        actions={
          <div className="flex items-end gap-3">
            <div className="w-60">
              <ProjectSelector value={projectId} onChange={setProjectId} />
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={!projectId}
              onClick={() => void sessionsQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        }
      />

      {sessionsQuery.error && (
        <div className="mb-4">
          <ErrorBanner
            message={(sessionsQuery.error as Error).message}
            onRetry={() => void sessionsQuery.refetch()}
          />
        </div>
      )}

      {!projectId ? (
        <EmptyState
          icon={<ListChecks className="h-5 w-5" />}
          title="Select a project"
          description="Sessions are queried per project."
        />
      ) : sessionsQuery.isLoading ? (
        <Card className="p-8 text-center text-xs text-zinc-500">Loading sessions...</Card>
      ) : sessions.length === 0 ? (
        <EmptyState
          icon={<ListChecks className="h-5 w-5" />}
          title="No room sessions recorded"
          description="Room sessions begin automatically when the first participant connects over media signaling."
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Session ID</th>
                  <th className="px-5 py-3 font-medium">Room</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Peak Peers</th>
                  <th className="px-5 py-3 font-medium">Duration</th>
                  <th className="px-5 py-3 font-medium">Started</th>
                  <th className="px-5 py-3 font-medium">Ended</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {sessions.map((s) => {
                  const durSec = s.ended_at
                    ? (Date.parse(s.ended_at) - Date.parse(s.started_at)) / 1000
                    : (Date.now() - Date.parse(s.started_at)) / 1000;
                  return (
                    <tr key={s.id} className="hover:bg-white/[0.02]">
                      <td className="px-5 py-3 font-mono text-[11px] text-zinc-300">{s.id}</td>
                      <td className="px-5 py-3 font-mono text-[11px]">
                        <Link
                          to={`/rooms/${s.room_id}`}
                          className="text-violet-400 hover:text-violet-300"
                        >
                          {s.room_id}
                        </Link>
                      </td>
                      <td className="px-5 py-3">
                        <Badge
                          tone={
                            s.status === "active"
                              ? "success"
                              : s.status === "failed"
                                ? "danger"
                                : "neutral"
                          }
                        >
                          {s.status}
                        </Badge>
                      </td>
                      <td className="px-5 py-3 font-mono text-zinc-200">{s.peak_participants}</td>
                      <td className="px-5 py-3 font-mono text-zinc-300">
                        {formatDuration(durSec)}
                      </td>
                      <td className="px-5 py-3 text-zinc-400">{formatDateTime(s.started_at)}</td>
                      <td className="px-5 py-3 text-zinc-400">{formatDateTime(s.ended_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
