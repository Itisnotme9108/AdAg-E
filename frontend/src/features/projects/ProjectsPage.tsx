import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, FolderKanban, KeyRound, Plus, RefreshCw, ShieldAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { useAuth } from "../../app/AuthContext";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  PageHeader
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { projectsApi } from "../../services/api/endpoints";
import type { ProjectCredentials } from "../../types/api";
import { formatDateTime, formatDuration } from "../../utils/format";

export function ProjectsPage() {
  const { token, setSelectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: () => projectsApi.list(token!),
    enabled: Boolean(token)
  });

  const createMutation = useMutation({
    mutationFn: (projectName: string) => projectsApi.create(token!, projectName),
    onSuccess: (created) => {
      setSelectedProjectId(created.id);
      setName("");
      setCreateOpen(false);
      setFormError(null);
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Failed to create project");
    }
  });

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFormError("Project name is required.");
      return;
    }
    createMutation.mutate(name.trim());
  };

  const projects = projectsQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Projects"
        description="Isolated developer tenants with independent app IDs, API keys, rooms, and billing ledgers."
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            New Project
          </Button>
        }
      />

      {projectsQuery.error && (
        <div className="mb-4">
          <ErrorBanner
            message={(projectsQuery.error as Error).message}
            onRetry={() => void projectsQuery.refetch()}
          />
        </div>
      )}

      {projectsQuery.isLoading ? (
        <Card className="p-8 text-center text-xs text-zinc-500">Loading projects...</Card>
      ) : projects.length === 0 ? (
        <EmptyState
          icon={<FolderKanban className="h-5 w-5" />}
          title="No projects yet"
          description="Create a project to receive an App ID, generate API keys, and launch real-time audio/video rooms."
          action={
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              Create First Project
            </Button>
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Project Name</th>
                  <th className="px-5 py-3 font-medium">Project ID</th>
                  <th className="px-5 py-3 font-medium">App ID</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Created</th>
                  <th className="px-5 py-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {projects.map((proj) => (
                  <tr key={proj.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-medium text-zinc-100">{proj.name}</td>
                    <td className="px-5 py-3 font-mono text-[11px] text-zinc-400">{proj.id}</td>
                    <td className="px-5 py-3 font-mono text-[11px] text-violet-300">{proj.app_id}</td>
                    <td className="px-5 py-3">
                      <Badge tone={proj.status === "active" ? "success" : "danger"}>
                        {proj.status}
                      </Badge>
                    </td>
                    <td className="px-5 py-3 text-zinc-400">{formatDateTime(proj.created_at)}</td>
                    <td className="px-5 py-3 text-right">
                      <Link
                        to={`/projects/${proj.id}`}
                        onClick={() => setSelectedProjectId(proj.id)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-violet-400 hover:text-violet-300"
                      >
                        Inspect <ArrowRight className="h-3 w-3" />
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
        title="Create Project"
        description="Creates an isolated YourVideo application with a unique App ID and default Free plan."
        onClose={() => {
          setCreateOpen(false);
          setFormError(null);
        }}
      >
        <form onSubmit={(e) => void handleCreate(e)} className="space-y-4">
          {formError && <ErrorBanner message={formError} onDismiss={() => setFormError(null)} />}
          <Input
            label="Project Name"
            placeholder="Production Voice App"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              Create Project
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function ProjectDetailPage() {
  const { projectId = "" } = useParams();
  const { token, setSelectedProjectId } = useAuth();
  const [rotatedCreds, setRotatedCreds] = useState<ProjectCredentials | null>(null);
  const [rotateError, setRotateError] = useState<string | null>(null);

  const projectQuery = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => projectsApi.get(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const roomsQuery = useQuery({
    queryKey: ["project-rooms", projectId],
    queryFn: () => projectsApi.listRooms(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const sessionsQuery = useQuery({
    queryKey: ["project-sessions", projectId],
    queryFn: () => projectsApi.listSessions(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const rotateMutation = useMutation({
    mutationFn: () => projectsApi.rotateCredentials(token!, projectId),
    onSuccess: (creds) => {
      setRotateError(null);
      setRotatedCreds(creds);
    },
    onError: (err) => {
      setRotateError(err instanceof ApiError ? err.message : "Failed to rotate credentials");
    }
  });

  const project = projectQuery.data;
  const rooms = roomsQuery.data ?? [];
  const sessions = sessionsQuery.data ?? [];

  if (projectQuery.isLoading) {
    return <Card className="p-8 text-center text-xs text-zinc-500">Loading project details...</Card>;
  }

  if (projectQuery.error || !project) {
    return (
      <ErrorBanner
        message={(projectQuery.error as Error)?.message ?? "Project not found"}
        onRetry={() => void projectQuery.refetch()}
      />
    );
  }

  return (
    <div>
      <PageHeader
        title={project.name}
        description={`App ID: ${project.app_id}`}
        actions={
          <div className="flex items-center gap-2">
            <Link to="/api-keys" onClick={() => setSelectedProjectId(project.id)}>
              <Button size="sm" variant="secondary">
                <KeyRound className="h-3.5 w-3.5" />
                API Keys
              </Button>
            </Link>
            <Button
              size="sm"
              variant="secondary"
              loading={rotateMutation.isPending}
              onClick={() => rotateMutation.mutate()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Rotate App Secret
            </Button>
          </div>
        }
      />

      {rotateError && (
        <div className="mb-4">
          <ErrorBanner message={rotateError} onDismiss={() => setRotateError(null)} />
        </div>
      )}

      {rotatedCreds && (
        <Card className="mb-6 border-amber-500/30 bg-amber-500/5 p-5">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1 space-y-2 text-xs">
              <div className="font-semibold text-amber-200">New App Secret Generated (Shown Once)</div>
              <p className="text-amber-300/80">{rotatedCreds.note}</p>
              <div className="flex flex-wrap items-center gap-2 rounded border border-white/10 bg-[#09090b] p-2.5 font-mono text-[11px] text-zinc-100">
                <span className="break-all">{rotatedCreds.app_secret}</span>
                <CopyButton value={rotatedCreds.app_secret} label="Copy Secret" />
              </div>
              <Button size="sm" variant="ghost" onClick={() => setRotatedCreds(null)}>
                I have stored it securely
              </Button>
            </div>
          </div>
        </Card>
      )}

      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-zinc-500">Project ID</div>
          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-xs text-zinc-200">
            <span className="truncate">{project.id}</span>
            <CopyButton value={project.id} label="Copy" />
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-zinc-500">App ID</div>
          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-xs text-violet-300">
            <span className="truncate">{project.app_id}</span>
            <CopyButton value={project.app_id} label="Copy" />
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-zinc-500">Status & Created</div>
          <div className="mt-1.5 flex items-center gap-2 text-xs text-zinc-300">
            <Badge tone={project.status === "active" ? "success" : "danger"}>{project.status}</Badge>
            <span className="text-zinc-500">{formatDateTime(project.created_at)}</span>
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title={`Associated Rooms (${rooms.length})`}
            description="Rooms provisioned inside this project."
            action={
              <Link to="/rooms" className="text-xs text-violet-400 hover:text-violet-300">
                Open Rooms →
              </Link>
            }
          />
          {rooms.length === 0 ? (
            <div className="p-5 text-xs text-zinc-500">No rooms created in this project yet.</div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {rooms.map((r) => (
                <Link
                  key={r.id}
                  to={`/rooms/${r.id}`}
                  className="flex items-center justify-between px-5 py-3 text-xs hover:bg-white/[0.02]"
                >
                  <div>
                    <div className="font-medium text-zinc-100">{r.external_name || r.id}</div>
                    <div className="font-mono text-[11px] text-zinc-500">
                      Max {r.max_participants} · Expires {formatDateTime(r.expires_at)}
                    </div>
                  </div>
                  <Badge tone={r.status === "active" ? "success" : "neutral"}>{r.status}</Badge>
                </Link>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader
            title={`Associated Sessions (${sessions.length})`}
            description="Room session history for this project."
          />
          {sessions.length === 0 ? (
            <div className="p-5 text-xs text-zinc-500">No sessions recorded in this project yet.</div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {sessions.map((s) => {
                const dur = s.ended_at
                  ? (Date.parse(s.ended_at) - Date.parse(s.started_at)) / 1000
                  : (Date.now() - Date.parse(s.started_at)) / 1000;
                return (
                  <div key={s.id} className="flex items-center justify-between px-5 py-3 text-xs">
                    <div>
                      <div className="font-mono text-[11px] text-zinc-200">{s.id}</div>
                      <div className="text-[11px] text-zinc-500">
                        Peak {s.peak_participants} · {formatDuration(dur)} ·{" "}
                        {formatDateTime(s.started_at)}
                      </div>
                    </div>
                    <Badge tone={s.status === "active" ? "success" : "neutral"}>{s.status}</Badge>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
