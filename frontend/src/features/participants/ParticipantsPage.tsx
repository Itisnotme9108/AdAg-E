import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, UserMinus, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { useAuth } from "../../app/AuthContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { projectsApi, roomsApi } from "../../services/api/endpoints";
import { formatDateTime } from "../../utils/format";

export function ParticipantsPage() {
  const { token, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [projectId, setProjectId] = useState(selectedProjectId);
  const [roomId, setRoomId] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  const roomsQuery = useQuery({
    queryKey: ["project-rooms", projectId],
    queryFn: () => projectsApi.listRooms(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const rooms = roomsQuery.data ?? [];

  useEffect(() => {
    if (rooms.length > 0 && !rooms.some((r) => r.id === roomId)) {
      setRoomId(rooms[0].id);
    } else if (rooms.length === 0) {
      setRoomId("");
    }
  }, [rooms, roomId]);

  const participantsQuery = useQuery({
    queryKey: ["room-participants", roomId, statusFilter],
    queryFn: () => roomsApi.listParticipants(token!, roomId, statusFilter || undefined),
    enabled: Boolean(token && roomId)
  });

  const kickMutation = useMutation({
    mutationFn: (pid: string) => roomsApi.kickParticipant(token!, roomId, pid, "kicked_by_admin"),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["room-participants", roomId] });
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to kick participant");
    }
  });

  const participants = participantsQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Participants"
        description="Inspect and moderate room participants (GET /v1/rooms/{room_id}/participants)."
        actions={
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-52">
              <ProjectSelector value={projectId} onChange={setProjectId} />
            </div>
            <div className="w-52">
              <Select
                label="Room"
                value={roomId}
                onChange={(e) => setRoomId(e.target.value)}
                disabled={rooms.length === 0}
              >
                {rooms.length === 0 ? (
                  <option value="">No rooms in project</option>
                ) : (
                  rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.external_name || r.id.slice(0, 8)} ({r.status})
                    </option>
                  ))
                )}
              </Select>
            </div>
            <div className="w-32">
              <Select
                label="Status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">All</option>
                <option value="joined">joined</option>
                <option value="invited">invited</option>
                <option value="left">left</option>
              </Select>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={!roomId}
              onClick={() => void participantsQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        }
      />

      {actionError && (
        <div className="mb-4">
          <ErrorBanner message={actionError} onDismiss={() => setActionError(null)} />
        </div>
      )}

      {!roomId ? (
        <EmptyState
          icon={<Users className="h-5 w-5" />}
          title="Select a project and room"
          description="Participant records are scoped to a room."
        />
      ) : participantsQuery.isLoading ? (
        <Card className="p-8 text-center text-xs text-zinc-500">Loading participants...</Card>
      ) : participants.length === 0 ? (
        <EmptyState
          icon={<Users className="h-5 w-5" />}
          title="No participants match this filter"
          description="Mint a room access token in Rooms or join via the Live Media Playground."
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Display Name</th>
                  <th className="px-5 py-3 font-medium">External ID</th>
                  <th className="px-5 py-3 font-medium">LiveKit Identity</th>
                  <th className="px-5 py-3 font-medium">Type</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Media</th>
                  <th className="px-5 py-3 font-medium">Permissions</th>
                  <th className="px-5 py-3 font-medium">Joined / Left</th>
                  <th className="px-5 py-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {participants.map((p) => (
                  <tr key={p.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-medium text-zinc-100">{p.display_name}</td>
                    <td className="px-5 py-3 font-mono text-[11px] text-zinc-400">
                      {p.external_user_id}
                    </td>
                    <td className="px-5 py-3 font-mono text-[10px] text-zinc-500">
                      {p.provider_participant_id ? `${p.provider_participant_id.slice(0, 12)}…` : "—"}
                    </td>
                    <td className="px-5 py-3 text-zinc-300">{p.participant_type}</td>
                    <td className="px-5 py-3">
                      <Badge
                        tone={
                          p.status === "joined"
                            ? "success"
                            : p.status === "invited"
                              ? "info"
                              : "neutral"
                        }
                      >
                        {p.status}
                      </Badge>
                    </td>
                    <td className="px-5 py-3 font-mono text-[10px] text-zinc-400">
                      {(p.published_media_types ?? []).length > 0
                        ? (p.published_media_types ?? []).join(", ")
                        : "—"}
                    </td>
                    <td className="px-5 py-3 font-mono text-[10px] text-zinc-400">
                      {[
                        p.permissions.can_publish_audio && "mic",
                        p.permissions.can_publish_video && "cam",
                        p.permissions.can_share_screen && "screen",
                        p.permissions.can_subscribe && "sub",
                        p.permissions.can_disconnect_participants && "mod"
                      ]
                        .filter(Boolean)
                        .join(", ")}
                    </td>
                    <td className="px-5 py-3 text-[11px] text-zinc-400">
                      {p.joined_at ? formatDateTime(p.joined_at) : "—"}
                      {p.left_at ? ` → ${formatDateTime(p.left_at)}` : ""}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {p.status !== "left" && (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => kickMutation.mutate(p.id)}
                        >
                          <UserMinus className="h-3.5 w-3.5" />
                          Kick
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
