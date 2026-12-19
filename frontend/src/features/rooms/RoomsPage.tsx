import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Plus, Radio } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../app/AuthContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { projectsApi, roomsApi } from "../../services/api/endpoints";
import type { MediaConfig, ParticipantPermissions } from "../../types/api";
import { formatDateTime, shortUuid } from "../../utils/format";

const DEFAULT_MEDIA_CONFIG: MediaConfig = {
  audio: true,
  video: true,
  screen_share: true
};

const DEFAULT_PERMS: ParticipantPermissions = {
  can_join: true,
  can_publish: true,
  can_publish_audio: true,
  can_publish_video: true,
  can_share_screen: true,
  can_subscribe: true,
  can_mute_self: true,
  can_disconnect_participants: false,
  can_manage_room: false
};

export function RoomsPage() {
  const { token, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [filterProjectId, setFilterProjectId] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [createOpen, setCreateOpen] = useState(false);

  const [createProjectId, setCreateProjectId] = useState(selectedProjectId);
  const [externalName, setExternalName] = useState("");
  const [maxParticipants, setMaxParticipants] = useState(16);
  const [ttlSeconds, setTtlSeconds] = useState(7200);
  const [mediaConfig, setMediaConfig] = useState<MediaConfig>(DEFAULT_MEDIA_CONFIG);
  const [perms, setPerms] = useState<ParticipantPermissions>(DEFAULT_PERMS);
  const [formError, setFormError] = useState<string | null>(null);

  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: () => projectsApi.list(token!),
    enabled: Boolean(token)
  });

  const roomsQuery = useQuery({
    queryKey: ["rooms", filterProjectId || "all"],
    queryFn: () => roomsApi.list(token!, filterProjectId || undefined),
    enabled: Boolean(token)
  });

  const createMutation = useMutation({
    mutationFn: () =>
      roomsApi.create(token!, {
        project_id: createProjectId || undefined,
        external_name: externalName.trim() || undefined,
        max_participants: Number(maxParticipants),
        media_config: mediaConfig,
        ttl_seconds: Number(ttlSeconds),
        default_permissions: perms
      }),
    onSuccess: () => {
      setCreateOpen(false);
      setExternalName("");
      setFormError(null);
      void queryClient.invalidateQueries({ queryKey: ["rooms"] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Failed to create room");
    }
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    createMutation.mutate();
  };

  const rooms = (roomsQuery.data ?? []).filter((r) =>
    statusFilter === "all" ? true : r.status === statusFilter
  );

  return (
    <div>
      <PageHeader
        title="Rooms"
        description="Provision real-time audio/video rooms on LiveKit Cloud, configure permissions, and inspect active sessions."
        actions={
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-56">
              <ProjectSelector
                label="Filter Project"
                value={filterProjectId}
                onChange={setFilterProjectId}
                includeAllOption
              />
            </div>
            <div className="w-36">
              <Select
                label="Status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="all">All</option>
                <option value="active">Active</option>
                <option value="closed">Closed</option>
                <option value="expired">Expired</option>
              </Select>
            </div>
            <Button
              variant="primary"
              disabled={(projectsQuery.data ?? []).length === 0}
              onClick={() => {
                if (!createProjectId && projectsQuery.data?.[0]) {
                  setCreateProjectId(projectsQuery.data[0].id);
                }
                setCreateOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              Create Room
            </Button>
          </div>
        }
      />

      {roomsQuery.error && (
        <div className="mb-4">
          <ErrorBanner
            message={(roomsQuery.error as Error).message}
            onRetry={() => void roomsQuery.refetch()}
          />
        </div>
      )}

      {roomsQuery.isLoading ? (
        <Card className="p-8 text-center text-xs text-zinc-500">Loading rooms...</Card>
      ) : rooms.length === 0 ? (
        <EmptyState
          icon={<Radio className="h-5 w-5" />}
          title="No rooms found"
          description={
            (projectsQuery.data ?? []).length === 0
              ? "Create a project first before creating rooms."
              : "Create a room to mint signed participant tokens and connect over LiveKit Cloud."
          }
          action={
            (projectsQuery.data ?? []).length > 0 ? (
              <Button variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                Create Room
              </Button>
            ) : (
              <Link to="/projects">
                <Button variant="primary">Go to Projects</Button>
              </Link>
            )
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Room</th>
                  <th className="px-5 py-3 font-medium">Room ID</th>
                  <th className="px-5 py-3 font-medium">Participants</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Expires</th>
                  <th className="px-5 py-3 text-right font-medium">Manage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {rooms.map((room) => (
                  <tr key={room.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-medium text-zinc-100">
                      {room.external_name || `Room ${shortUuid(room.id)}`}
                    </td>
                    <td className="px-5 py-3 font-mono text-[11px] text-zinc-400">{room.id}</td>
                    <td className="px-5 py-3 font-mono text-zinc-300">
                      {room.active_participants} / {room.max_participants}
                    </td>
                    <td className="px-5 py-3">
                      <Badge
                        tone={
                          room.status === "active"
                            ? "success"
                            : room.status === "failed"
                              ? "danger"
                              : "neutral"
                        }
                      >
                        {room.status}
                      </Badge>
                    </td>
                    <td className="px-5 py-3 text-zinc-400">{formatDateTime(room.expires_at)}</td>
                    <td className="px-5 py-3 text-right">
                      <Link
                        to={`/rooms/${room.id}`}
                        className="inline-flex items-center gap-1 font-medium text-violet-400 hover:text-violet-300"
                      >
                        Open <ArrowRight className="h-3 w-3" />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal
        open={createOpen}
        title="Create Room"
        description="Creates a real-time audio/video room under the selected project."
        onClose={() => {
          setCreateOpen(false);
          setFormError(null);
        }}
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {formError && <ErrorBanner message={formError} onDismiss={() => setFormError(null)} />}
          <ProjectSelector
            label="Target Project"
            value={createProjectId}
            onChange={setCreateProjectId}
          />
          <Input
            label="External Name (optional)"
            placeholder="daily-standup"
            value={externalName}
            onChange={(e) => setExternalName(e.target.value)}
            maxLength={128}
          />
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Max Participants (2–200)"
              type="number"
              min={2}
              max={200}
              value={maxParticipants}
              onChange={(e) => setMaxParticipants(Number(e.target.value))}
              required
            />
            <Input
              label="TTL Seconds (60–86400)"
              type="number"
              min={60}
              max={86400}
              value={ttlSeconds}
              onChange={(e) => setTtlSeconds(Number(e.target.value))}
              required
            />
          </div>

          <div className="space-y-2 rounded-md border border-white/10 bg-[#0b0c10] p-3">
            <div className="text-[11px] font-medium text-zinc-300">Room Media Capabilities</div>
            <div className="grid grid-cols-3 gap-2 text-xs text-zinc-300">
              {(
                [
                  ["audio", "Audio"],
                  ["video", "Video"],
                  ["screen_share", "Screen Share"]
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={mediaConfig[key]}
                    onChange={(e) => setMediaConfig((m) => ({ ...m, [key]: e.target.checked }))}
                    className="rounded border-zinc-700 bg-zinc-900 text-violet-500"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-2 rounded-md border border-white/10 bg-[#0b0c10] p-3">
            <div className="text-[11px] font-medium text-zinc-300">Default Participant Permissions</div>
            <div className="grid grid-cols-2 gap-2 text-xs text-zinc-300">
              {(
                [
                  ["can_join", "Allow join"],
                  ["can_publish", "Allow publish"],
                  ["can_publish_audio", "Publish audio"],
                  ["can_publish_video", "Publish video"],
                  ["can_share_screen", "Share screen"],
                  ["can_subscribe", "Subscribe"],
                  ["can_mute_self", "Mute self"],
                  ["can_disconnect_participants", "Disconnect others"]
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={perms[key]}
                    onChange={(e) => setPerms((p) => ({ ...p, [key]: e.target.checked }))}
                    className="rounded border-zinc-700 bg-zinc-900 text-violet-500"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              Create Room
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
