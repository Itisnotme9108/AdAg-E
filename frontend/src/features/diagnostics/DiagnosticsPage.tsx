import { useQuery } from "@tanstack/react-query";
import { Activity, RefreshCw } from "lucide-react";
import { useAuth } from "../../app/AuthContext";
import { useMediaSession } from "../../app/MediaSessionContext";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  PageHeader,
  StatusDot,
  type BadgeTone
} from "../../components/ui/Primitives";
import { healthApi } from "../../services/api/endpoints";
import { formatBytes } from "../../utils/format";

function stateBadge(
  value: string
): { label: string; tone: BadgeTone; dot: "neutral" | "success" | "warning" | "danger" } {
  const v = value.toLowerCase();
  if (v === "ok" || v === "ready" || v === "connected" || v === "active" || v === "live" || v === "granted") {
    return { label: "Healthy", tone: "success", dot: "success" };
  }
  if (v === "connecting" || v === "new" || v === "checking" || v === "connecting_ws" || v === "joining_room" || v === "negotiating_transports") {
    return { label: "Connecting", tone: "warning", dot: "warning" };
  }
  if (v === "failed" || v === "denied" || v === "error" || v === "not_ready" || v === "down") {
    return { label: "Failed", tone: "danger", dot: "danger" };
  }
  if (v === "not_available" || v === "none" || v === "not_created" || v === "unknown") {
    return { label: "Not available", tone: "neutral", dot: "neutral" };
  }
  if (v === "not_implemented") {
    return { label: "Not implemented", tone: "neutral", dot: "neutral" };
  }
  return { label: "Disconnected", tone: "neutral", dot: "neutral" };
}

export function DiagnosticsPage() {
  const { token } = useAuth();
  const { snapshot } = useMediaSession();

  const readyQuery = useQuery({
    queryKey: ["ready"],
    queryFn: () => healthApi.readiness(),
    refetchInterval: 5000,
    retry: false
  });

  const mediaHealthQuery = useQuery({
    queryKey: ["media-health"],
    queryFn: () => healthApi.mediaHealth(),
    refetchInterval: 5000,
    retry: false
  });

  const v1HealthQuery = useQuery({
    queryKey: ["v1-health"],
    queryFn: () => healthApi.controlHealth(token!),
    enabled: Boolean(token),
    refetchInterval: 5000,
    retry: false
  });

  const refreshAll = () => {
    void readyQuery.refetch();
    void mediaHealthQuery.refetch();
    void v1HealthQuery.refetch();
  };

  const d = snapshot.diagnostics;

  const backendRows = [
    {
      name: "Control Plane Readiness (/ready)",
      raw: readyQuery.data?.status ?? (readyQuery.isError ? "failed" : "connecting"),
      detail: readyQuery.isError ? "Unreachable" : readyQuery.data?.status ?? "Checking..."
    },
    {
      name: "PostgreSQL Connectivity",
      raw: readyQuery.data?.postgres.ok ? "ok" : readyQuery.data ? "failed" : "connecting",
      detail: readyQuery.data?.postgres.ok ? "Connected (SELECT 1)" : "Unavailable"
    },
    {
      name: "Redis Connectivity",
      raw: readyQuery.data?.redis.ok ? "ok" : readyQuery.data ? "failed" : "connecting",
      detail: readyQuery.data?.redis.ok ? "Connected (PING)" : "Unavailable"
    },
    {
      name: "Media Plane Health (:3001/health)",
      raw: mediaHealthQuery.data?.status ?? (mediaHealthQuery.isError ? "failed" : "connecting"),
      detail: mediaHealthQuery.data
        ? `${mediaHealthQuery.data.workers} worker(s), Redis ${mediaHealthQuery.data.redis.ok ? "ok" : "down"}`
        : "Unreachable"
    },
    {
      name: "Control↔Media Internal Telemetry (/v1/health)",
      raw: v1HealthQuery.data?.media_plane.reachable ? "ok" : v1HealthQuery.data ? "failed" : "not_available",
      detail: v1HealthQuery.data?.media_plane.reachable
        ? `Node ${v1HealthQuery.data.media_plane.nodeId ?? "unknown"} · CPU ${v1HealthQuery.data.media_plane.cpuPercent ?? 0}% · RSS ${v1HealthQuery.data.media_plane.memoryRssMb ?? 0} MB`
        : v1HealthQuery.data?.media_plane.error ?? "Unavailable"
    }
  ];

  const clientMediaRows = [
    { name: "Media WebSocket State", raw: d.wsState, detail: d.wsState },
    { name: "WebRTC Call State", raw: d.mediaPhase, detail: d.mediaPhase },
    { name: "Send Transport State", raw: d.sendTransportState, detail: d.sendTransportState },
    { name: "Receive Transport State", raw: d.recvTransportState, detail: d.recvTransportState },
    {
      name: "ICE Connection State (Send / Recv)",
      raw:
        d.sendIceState === "connected" || d.sendIceState === "completed" || d.recvIceState === "connected"
          ? "connected"
          : d.sendIceState,
      detail: `${d.sendIceState} / ${d.recvIceState}`
    },
    {
      name: "DTLS State (Send / Recv)",
      raw:
        d.sendDtlsState === "connected" || d.recvDtlsState === "connected"
          ? "connected"
          : d.sendDtlsState,
      detail: `${d.sendDtlsState} / ${d.recvDtlsState}`
    },
    { name: "Audio Producer State", raw: d.producerState, detail: d.producerState },
    {
      name: "Audio Consumer Count",
      raw: d.consumerCount > 0 ? "active" : d.wsState === "connected" ? "disconnected" : "not_available",
      detail: `${d.consumerCount} active consumer(s)`
    },
    { name: "Microphone Permission", raw: d.micPermission, detail: d.micPermission },
    { name: "Local Audio Track State", raw: d.localTrackState, detail: d.localTrackState }
  ];

  return (
    <div>
      <PageHeader
        title="Connection Diagnostics"
        description="Live infrastructure health and browser WebRTC RTCPeerConnection statistics (zero fabricated metrics)."
        actions={
          <Button size="sm" variant="secondary" onClick={refreshAll}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh Checks
          </Button>
        }
      />

      {/* WebRTC Real-Time Metrics Strip */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Round-Trip Time (RTT)</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
            {d.rttMs !== null ? `${d.rttMs} ms` : "Not available"}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">From ICE candidate-pair stats</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Packet Loss / Jitter</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
            {d.packetLossRatio !== null ? `${(d.packetLossRatio * 100).toFixed(2)}%` : "Not available"}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            Jitter: {d.jitterMs !== null ? `${d.jitterMs} ms` : "Not available"}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Bitrate (TX / RX)</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
            {d.bitrateSentKbps !== null
              ? `${d.bitrateSentKbps} / ${d.bitrateReceivedKbps ?? 0} kbps`
              : "Not available"}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">Measured 1s interval delta</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Cumulative Audio RTP</div>
          <div
            data-testid="diag-rtp-bytes"
            className="mt-1.5 font-mono text-xl font-semibold text-white"
          >
            {formatBytes(d.bytesSent)} / {formatBytes(d.bytesReceived)}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {d.packetsSent} sent · {d.packetsReceived} recv packets
          </div>
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="Backend & Infrastructure Probes"
            description="Verified live responses from Control Plane, PostgreSQL, Redis, and Media SFU."
          />
          <div className="divide-y divide-white/[0.06]">
            {backendRows.map((row) => {
              const badge = stateBadge(row.raw);
              return (
                <div key={row.name} className="flex items-center justify-between gap-3 px-5 py-3 text-xs">
                  <div>
                    <div className="font-medium text-zinc-200">{row.name}</div>
                    <div className="font-mono text-[11px] text-zinc-500">{row.detail}</div>
                  </div>
                  <Badge tone={badge.tone}>
                    <StatusDot tone={badge.dot} />
                    {badge.label}
                  </Badge>
                </div>
              );
            })}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Active Browser WebRTC Session Diagnostics"
            description="Inspects the active Live Voice Playground mediasoup-client session."
            action={<Activity className="h-4 w-4 text-zinc-500" />}
          />
          <div className="divide-y divide-white/[0.06]">
            {clientMediaRows.map((row) => {
              const badge = stateBadge(row.raw);
              return (
                <div key={row.name} className="flex items-center justify-between gap-3 px-5 py-3 text-xs">
                  <div>
                    <div className="font-medium text-zinc-200">{row.name}</div>
                    <div className="font-mono text-[11px] text-zinc-500">{row.detail}</div>
                  </div>
                  <Badge tone={badge.tone}>
                    <StatusDot tone={badge.dot} />
                    {badge.label}
                  </Badge>
                </div>
              );
            })}
          </div>
        </Card>
      </div>
    </div>
  );
}
