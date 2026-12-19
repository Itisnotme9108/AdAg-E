import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Download, RefreshCw } from "lucide-react";
import { useState } from "react";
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
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  ErrorBanner,
  Input,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { billingApi, projectsApi } from "../../services/api/endpoints";
import { formatBytes, formatCents, formatDateTime, formatDuration } from "../../utils/format";

export function UsagePage() {
  const { token, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [projectId, setProjectId] = useState(selectedProjectId);
  const [topUpCents, setTopUpCents] = useState("1000");
  const [topUpNote, setTopUpNote] = useState("Developer credit top-up");
  const [selectedPlan, setSelectedPlan] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const usageQuery = useQuery({
    queryKey: ["project-usage", projectId],
    queryFn: () => projectsApi.getUsage(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const billingQuery = useQuery({
    queryKey: ["project-billing", projectId],
    queryFn: () => billingApi.getOverview(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const plansQuery = useQuery({
    queryKey: ["billing-plans"],
    queryFn: () => billingApi.listPlans(token!),
    enabled: Boolean(token)
  });

  const exportQuery = useQuery({
    queryKey: ["project-usage-export", projectId],
    queryFn: () => billingApi.exportUsageJson(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const refreshAll = () => {
    void usageQuery.refetch();
    void billingQuery.refetch();
    void exportQuery.refetch();
  };

  const changePlanMutation = useMutation({
    mutationFn: (slug: string) => billingApi.changePlan(token!, projectId, slug),
    onSuccess: (sub) => {
      setActionError(null);
      setActionSuccess(`Switched project plan to ${sub.plan_name}.`);
      void queryClient.invalidateQueries({ queryKey: ["project-billing", projectId] });
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to switch plan");
    }
  });

  const creditMutation = useMutation({
    mutationFn: () =>
      billingApi.adjustCredits(token!, projectId, Number(topUpCents), topUpNote.trim() || "Credit adjustment"),
    onSuccess: (entry) => {
      setActionError(null);
      setActionSuccess(`Updated credit balance to ${formatCents(entry.balance_after_cents)}.`);
      void queryClient.invalidateQueries({ queryKey: ["project-billing", projectId] });
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to adjust credits");
    }
  });

  const handleDownloadCsv = async () => {
    if (!token || !projectId) return;
    try {
      const csv = await billingApi.exportUsageCsv(token, projectId);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `yourvideo-usage-${projectId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "CSV download failed");
    }
  };

  const usage = usageQuery.data;
  const billing = billingQuery.data;
  const plans = plansQuery.data ?? [];
  const lineItems = exportQuery.data?.line_items ?? [];
  const chartData = lineItems.slice(-15).map((item) => ({
    label: new Date(item.recorded_at).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit"
    }),
    durationSeconds: item.duration_seconds,
    bytesSentKb: Math.round(item.audio_bytes_sent / 1024),
    bytesRecvKb: Math.round(item.audio_bytes_received / 1024)
  }));

  return (
    <div>
      <PageHeader
        title="Usage & Analytics"
        description="Metered WebRTC audio duration, RTP byte counters, plan quotas, and invoice exports."
        actions={
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-60">
              <ProjectSelector value={projectId} onChange={setProjectId} />
            </div>
            <Button size="sm" variant="secondary" disabled={!projectId} onClick={refreshAll}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!projectId}
              onClick={() => void handleDownloadCsv()}
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </Button>
          </div>
        }
      />

      {actionError && (
        <div className="mb-4">
          <ErrorBanner message={actionError} onDismiss={() => setActionError(null)} />
        </div>
      )}
      {actionSuccess && (
        <div className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
          {actionSuccess}
        </div>
      )}

      {!projectId ? (
        <EmptyState
          icon={<BarChart3 className="h-5 w-5" />}
          title="Select a project"
          description="Usage metrics and billing quotas are scoped per project."
        />
      ) : (
        <div className="space-y-6">
          {/* Aggregate Usage Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card className="p-4">
              <div className="text-[11px] text-zinc-500">Total Audio Duration</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
                {usage ? formatDuration(usage.total_duration_seconds) : "—"}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">
                {usage?.record_count ?? 0} usage records
              </div>
            </Card>
            <Card className="p-4">
              <div className="text-[11px] text-zinc-500">Audio Bytes Sent</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
                {usage ? formatBytes(usage.total_audio_bytes_sent) : "—"}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">Uplink RTP metered</div>
            </Card>
            <Card className="p-4">
              <div className="text-[11px] text-zinc-500">Audio Bytes Received</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
                {usage ? formatBytes(usage.total_audio_bytes_received) : "—"}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">Downlink RTP metered</div>
            </Card>
            <Card className="p-4">
              <div className="text-[11px] text-zinc-500">Plan & Credit Balance</div>
              <div className="mt-1.5 flex items-center gap-2 font-mono text-2xl font-semibold text-white">
                <span>
                  {billing ? formatCents(billing.subscription.credit_balance_cents) : "—"}
                </span>
                {billing && <Badge tone="accent">{billing.subscription.plan_slug}</Badge>}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">
                {billing
                  ? `${billing.period_usage.audio_minutes}/${billing.subscription.monthly_audio_minutes_limit} monthly audio mins`
                  : ""}
              </div>
            </Card>
          </div>

          {/* Chart + Subscription Controls */}
          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader
                title="Metered Session Duration & RTP Volume"
                description="Built exclusively from persisted usage export line items."
              />
              <div className="p-5">
                {chartData.length === 0 ? (
                  <EmptyState
                    icon={<BarChart3 className="h-5 w-5" />}
                    title="No usage line items recorded"
                    description="Complete a voice session in Live Voice Playground to record duration and RTP bytes."
                  />
                ) : (
                  <div className="h-64 w-full">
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
                        <Bar dataKey="durationSeconds" name="Duration (s)" fill="#7c5cff" radius={[4, 4, 0, 0]} />
                        <Bar dataKey="bytesRecvKb" name="Audio RX (KB)" fill="#3b82f6" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            </Card>

            <Card>
              <CardHeader
                title="Subscription & Credits"
                description="Manage plan tier and prepaid credit balance."
              />
              <div className="space-y-4 p-5 text-xs">
                <div className="space-y-2">
                  <Select
                    label="Plan Tier"
                    value={selectedPlan || billing?.subscription.plan_slug || "free"}
                    onChange={(e) => setSelectedPlan(e.target.value)}
                  >
                    {plans.map((pl) => (
                      <option key={pl.id} value={pl.slug}>
                        {pl.name} ({pl.max_concurrent_rooms} rooms · {pl.monthly_audio_minutes_limit} mins)
                      </option>
                    ))}
                  </Select>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="w-full"
                    loading={changePlanMutation.isPending}
                    onClick={() =>
                      changePlanMutation.mutate(
                        selectedPlan || billing?.subscription.plan_slug || "free"
                      )
                    }
                  >
                    Apply Plan
                  </Button>
                </div>

                <div className="space-y-2 border-t border-white/[0.07] pt-4">
                  <Input
                    label="Credit Adjustment (cents)"
                    type="number"
                    value={topUpCents}
                    onChange={(e) => setTopUpCents(e.target.value)}
                  />
                  <Input
                    label="Description"
                    value={topUpNote}
                    onChange={(e) => setTopUpNote(e.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    className="w-full"
                    loading={creditMutation.isPending}
                    onClick={() => creditMutation.mutate()}
                  >
                    Adjust Credits
                  </Button>
                </div>
              </div>
            </Card>
          </div>

          {/* Credit Ledger */}
          <Card className="overflow-hidden">
            <CardHeader
              title="Recent Credit Ledger"
              description="Append-only grants, top-ups, and usage debits."
            />
            {!billing || billing.recent_ledger.length === 0 ? (
              <div className="p-5 text-xs text-zinc-500">No ledger entries yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                    <tr>
                      <th className="px-5 py-3 font-medium">Type</th>
                      <th className="px-5 py-3 font-medium">Description</th>
                      <th className="px-5 py-3 font-medium">Amount</th>
                      <th className="px-5 py-3 font-medium">Balance After</th>
                      <th className="px-5 py-3 font-medium">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {billing.recent_ledger.map((e) => (
                      <tr key={e.id}>
                        <td className="px-5 py-2.5">
                          <Badge tone={e.amount_cents >= 0 ? "success" : "neutral"}>
                            {e.entry_type}
                          </Badge>
                        </td>
                        <td className="px-5 py-2.5 text-zinc-300">{e.description}</td>
                        <td
                          className={`px-5 py-2.5 font-mono ${
                            e.amount_cents >= 0 ? "text-emerald-400" : "text-zinc-300"
                          }`}
                        >
                          {e.amount_cents >= 0 ? "+" : ""}
                          {formatCents(e.amount_cents)}
                        </td>
                        <td className="px-5 py-2.5 font-mono text-zinc-300">
                          {formatCents(e.balance_after_cents)}
                        </td>
                        <td className="px-5 py-2.5 text-zinc-400">{formatDateTime(e.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
