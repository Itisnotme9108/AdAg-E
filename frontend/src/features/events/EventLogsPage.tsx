import { useQuery } from "@tanstack/react-query";
import { ScrollText, Trash2 } from "lucide-react";
import { useState } from "react";
import { useAuth } from "../../app/AuthContext";
import { useMediaSession } from "../../app/MediaSessionContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { webhooksApi } from "../../services/api/endpoints";
import type { EventSeverity } from "../../services/mediasoup/voiceEngine";
import { formatDateTime } from "../../utils/format";

const SEVERITY_TONE: Record<EventSeverity, "info" | "success" | "warning" | "danger"> = {
  info: "info",
  success: "success",
  warn: "warning",
  error: "danger"
};

export function EventLogsPage() {
  const { token, selectedProjectId } = useAuth();
  const { snapshot, clearEvents } = useMediaSession();
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [projectId, setProjectId] = useState(selectedProjectId);

  const deliveriesQuery = useQuery({
    queryKey: ["webhook-deliveries", projectId],
    queryFn: () => webhooksApi.listDeliveries(token!, projectId, 30),
    enabled: Boolean(token && projectId)
  });

  const filteredEvents = snapshot.events.filter((e) =>
    severityFilter === "all" ? true : e.severity === severityFilter
  );

  const deliveries = deliveriesQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="Event Logs"
        description="Real-time WebSocket signaling & WebRTC lifecycle events alongside persisted webhook delivery records (no credentials or tokens logged)."
        actions={
          <div className="flex items-end gap-3">
            <div className="w-40">
              <Select
                label="Severity"
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value)}
              >
                <option value="all">All Severities</option>
                <option value="info">info</option>
                <option value="success">success</option>
                <option value="warn">warn</option>
                <option value="error">error</option>
              </Select>
            </div>
            <Button size="sm" variant="secondary" onClick={clearEvents}>
              <Trash2 className="h-3.5 w-3.5" />
              Clear Session Events
            </Button>
          </div>
        }
      />

      <div className="space-y-6">
        <Card>
          <CardHeader
            title={`Live Media & Signaling Events (${filteredEvents.length})`}
            description="Emitted directly by SignalingClient and VoiceEngine during WebRTC sessions."
          />
          {filteredEvents.length === 0 ? (
            <div className="p-5">
              <EmptyState
                icon={<ScrollText className="h-5 w-5" />}
                title="No signaling events captured yet"
                description="Join a room in Live Voice Playground to observe real WebSocket, transport, producer, consumer, and peer events."
              />
            </div>
          ) : (
            <div className="max-h-[420px] divide-y divide-white/[0.05] overflow-y-auto">
              {filteredEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Badge tone={SEVERITY_TONE[ev.severity]}>{ev.severity}</Badge>
                    <span className="font-mono text-[11px] font-medium text-zinc-100">
                      {ev.event}
                    </span>
                    <span className="truncate text-zinc-400">{ev.message}</span>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-zinc-500">
                    {formatDateTime(ev.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader
            title={`Persisted Webhook Events (${deliveries.length})`}
            description="Control plane lifecycle events recorded for webhook outbox delivery."
            action={
              <div className="w-56">
                <ProjectSelector label="" value={projectId} onChange={setProjectId} />
              </div>
            }
          />
          {deliveries.length === 0 ? (
            <div className="p-5 text-xs text-zinc-500">
              No persisted webhook delivery events for this project.
            </div>
          ) : (
            <div className="divide-y divide-white/[0.05]">
              {deliveries.map((d) => (
                <div
                  key={d.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-xs"
                >
                  <div className="flex items-center gap-3">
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
                    <span className="font-mono text-[11px] text-zinc-200">{d.event_type}</span>
                    <span className="font-mono text-[11px] text-zinc-500">{d.event_id}</span>
                  </div>
                  <span className="font-mono text-[11px] text-zinc-500">
                    {formatDateTime(d.created_at)}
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
