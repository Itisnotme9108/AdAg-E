import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, RotateCw, ShieldAlert, Trash2, Webhook } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useAuth } from "../../app/AuthContext";
import { ProjectSelector } from "../../components/ProjectSelector";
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
import { webhooksApi } from "../../services/api/endpoints";
import type { WebhookCreated } from "../../types/api";
import { formatDateTime } from "../../utils/format";

const WEBHOOK_EVENTS = [
  "room.started",
  "participant.joined",
  "participant.left",
  "room.closed",
  "usage.recorded",
  "agent.started",
  "agent.stopped"
];

export function WebhooksPage() {
  const { token, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [projectId, setProjectId] = useState(selectedProjectId);
  const [createOpen, setCreateOpen] = useState(false);
  const [url, setUrl] = useState("http://127.0.0.1:9001/webhooks");
  const [events, setEvents] = useState<string[]>([
    "room.started",
    "participant.joined",
    "participant.left",
    "room.closed"
  ]);
  const [revealedSecret, setRevealedSecret] = useState<WebhookCreated | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const webhooksQuery = useQuery({
    queryKey: ["webhooks", projectId],
    queryFn: () => webhooksApi.list(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const deliveriesQuery = useQuery({
    queryKey: ["webhook-deliveries", projectId],
    queryFn: () => webhooksApi.listDeliveries(token!, projectId, 50),
    enabled: Boolean(token && projectId)
  });

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["webhooks", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["webhook-deliveries", projectId] });
  };

  const createMutation = useMutation({
    mutationFn: () => webhooksApi.create(token!, projectId, { url: url.trim(), events }),
    onSuccess: (created) => {
      setErrorMsg(null);
      setCreateOpen(false);
      setRevealedSecret(created);
      refreshAll();
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to create webhook");
    }
  });

  const toggleStatusMutation = useMutation({
    mutationFn: ({ id, nextStatus }: { id: string; nextStatus: "active" | "disabled" }) =>
      webhooksApi.update(token!, projectId, id, { status: nextStatus }),
    onSuccess: () => {
      setErrorMsg(null);
      refreshAll();
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to update webhook");
    }
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => webhooksApi.delete(token!, projectId, id),
    onSuccess: () => {
      setErrorMsg(null);
      refreshAll();
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to delete webhook");
    }
  });

  const redeliverMutation = useMutation({
    mutationFn: (deliveryId: string) => webhooksApi.redeliver(token!, projectId, deliveryId),
    onSuccess: () => {
      setErrorMsg(null);
      refreshAll();
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Redelivery failed");
    }
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    createMutation.mutate();
  };

  const endpoints = webhooksQuery.data ?? [];
  const deliveries = deliveriesQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Webhooks"
        description="Configure durable HMAC-signed outbox endpoints (`X-YourVideo-Signature`) and inspect delivery attempts."
        actions={
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-60">
              <ProjectSelector value={projectId} onChange={setProjectId} />
            </div>
            <Button size="sm" variant="secondary" disabled={!projectId} onClick={refreshAll}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
            <Button variant="primary" disabled={!projectId} onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              Add Webhook
            </Button>
          </div>
        }
      />

      {errorMsg && (
        <div className="mb-4">
          <ErrorBanner message={errorMsg} onDismiss={() => setErrorMsg(null)} />
        </div>
      )}

      {revealedSecret && (
        <Card className="mb-6 border-amber-500/40 bg-amber-500/5 p-5">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1 space-y-2 text-xs">
              <div className="font-semibold text-amber-200">
                Webhook Signing Secret (Shown Once)
              </div>
              <p className="text-amber-200/80">{revealedSecret.note}</p>
              <div className="flex items-center justify-between gap-2 rounded border border-white/10 bg-[#09090b] px-3 py-2">
                <code className="break-all font-mono text-[11px] text-emerald-300">
                  {revealedSecret.signing_secret}
                </code>
                <CopyButton value={revealedSecret.signing_secret} label="Copy Secret" />
              </div>
              <Button size="sm" variant="ghost" onClick={() => setRevealedSecret(null)}>
                Dismiss
              </Button>
            </div>
          </div>
        </Card>
      )}

      {!projectId ? (
        <EmptyState
          icon={<Webhook className="h-5 w-5" />}
          title="Select a project"
          description="Webhooks are configured per project."
        />
      ) : (
        <div className="space-y-6">
          <Card>
            <CardHeader
              title={`Configured Endpoints (${endpoints.length})`}
              description="Active endpoints receive room, participant, usage, and agent lifecycle callbacks."
            />
            {endpoints.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  icon={<Webhook className="h-5 w-5" />}
                  title="No webhook endpoints"
                  description="Add an HTTP(S) webhook URL to receive signed event callbacks."
                  action={
                    <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                      Add Endpoint
                    </Button>
                  }
                />
              </div>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {endpoints.map((ep) => (
                  <div
                    key={ep.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-zinc-100">{ep.url}</span>
                        <Badge tone={ep.status === "active" ? "success" : "neutral"}>
                          {ep.status}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-zinc-500">
                        Events: {ep.events.length > 0 ? ep.events.join(", ") : "All events"} ·
                        Created {formatDateTime(ep.created_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          toggleStatusMutation.mutate({
                            id: ep.id,
                            nextStatus: ep.status === "active" ? "disabled" : "active"
                          })
                        }
                      >
                        {ep.status === "active" ? "Disable" : "Enable"}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => deleteMutation.mutate(ep.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card className="overflow-hidden">
            <CardHeader
              title={`Delivery Outbox (${deliveries.length})`}
              description="Recent webhook delivery attempts and retry statuses."
            />
            {deliveries.length === 0 ? (
              <div className="p-5 text-xs text-zinc-500">No webhook deliveries recorded yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                    <tr>
                      <th className="px-5 py-3 font-medium">Event</th>
                      <th className="px-5 py-3 font-medium">Status</th>
                      <th className="px-5 py-3 font-medium">Attempts</th>
                      <th className="px-5 py-3 font-medium">Last Error / HTTP</th>
                      <th className="px-5 py-3 font-medium">Created</th>
                      <th className="px-5 py-3 text-right font-medium">Retry</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {deliveries.map((d) => (
                      <tr key={d.id}>
                        <td className="px-5 py-2.5 font-mono text-[11px] text-zinc-200">
                          {d.event_type}
                        </td>
                        <td className="px-5 py-2.5">
                          <Badge
                            tone={
                              d.status === "delivered"
                                ? "success"
                                : d.status === "pending"
                                  ? "warning"
                                  : "danger"
                            }
                          >
                            {d.status}
                          </Badge>
                        </td>
                        <td className="px-5 py-2.5 font-mono text-zinc-300">{d.attempt_count}</td>
                        <td className="px-5 py-2.5 font-mono text-[11px] text-zinc-400">
                          {d.last_status_code ? `HTTP ${d.last_status_code}` : ""}
                          {d.last_error ? ` ${d.last_error}` : !d.last_status_code ? "—" : ""}
                        </td>
                        <td className="px-5 py-2.5 text-zinc-400">{formatDateTime(d.created_at)}</td>
                        <td className="px-5 py-2.5 text-right">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => redeliverMutation.mutate(d.id)}
                          >
                            <RotateCw className="h-3 w-3" />
                            Redeliver
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      <Modal
        open={createOpen}
        title="Add Webhook Endpoint"
        description="Subscribe an endpoint URL to YourVideo lifecycle events."
        onClose={() => setCreateOpen(false)}
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <Input
            label="Target URL"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://api.yourapp.com/yourvideo/webhooks"
            required
          />
          <div className="space-y-2 rounded-md border border-white/10 bg-[#0b0c10] p-3">
            <div className="text-[11px] font-medium text-zinc-300">
              Subscribed Events (leave unchecked for all events)
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs text-zinc-300">
              {WEBHOOK_EVENTS.map((ev) => (
                <label key={ev} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={events.includes(ev)}
                    onChange={(e) =>
                      setEvents((prev) =>
                        e.target.checked ? [...prev, ev] : prev.filter((x) => x !== ev)
                      )
                    }
                    className="rounded border-zinc-700 bg-zinc-900 text-violet-500"
                  />
                  <span className="font-mono text-[11px]">{ev}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              Create Webhook
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
