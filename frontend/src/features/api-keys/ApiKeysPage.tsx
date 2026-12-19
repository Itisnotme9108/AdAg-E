import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useAuth } from "../../app/AuthContext";
import { ProjectSelector } from "../../components/ProjectSelector";
import {
  Badge,
  Button,
  Card,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  PageHeader
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { projectsApi } from "../../services/api/endpoints";
import type { ApiKeyCreated } from "../../types/api";
import { formatDateTime } from "../../utils/format";

export function ApiKeysPage() {
  const { token, selectedProjectId } = useAuth();
  const queryClient = useQueryClient();
  const [projectId, setProjectId] = useState(selectedProjectId);
  const [createOpen, setCreateOpen] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [revealedKey, setRevealedKey] = useState<ApiKeyCreated | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const keysQuery = useQuery({
    queryKey: ["api-keys", projectId],
    queryFn: () => projectsApi.listApiKeys(token!, projectId),
    enabled: Boolean(token && projectId)
  });

  const createMutation = useMutation({
    mutationFn: (name: string) => projectsApi.createApiKey(token!, projectId, name),
    onSuccess: (created) => {
      setErrorMsg(null);
      setKeyName("");
      setCreateOpen(false);
      setRevealedKey(created);
      void queryClient.invalidateQueries({ queryKey: ["api-keys", projectId] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to create API key");
    }
  });

  const revokeMutation = useMutation({
    mutationFn: (keyId: string) => projectsApi.revokeApiKey(token!, projectId, keyId),
    onSuccess: () => {
      setErrorMsg(null);
      void queryClient.invalidateQueries({ queryKey: ["api-keys", projectId] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to revoke API key");
    }
  });

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!projectId) {
      setErrorMsg("Select a project first.");
      return;
    }
    if (!keyName.trim()) {
      setErrorMsg("Key name is required.");
      return;
    }
    createMutation.mutate(keyName.trim());
  };

  const keys = keysQuery.data ?? [];

  return (
    <div>
      <PageHeader
        title="API Keys"
        description="Server-to-server project credentials (`X-API-Key`). Plaintext secrets are displayed once upon creation."
        actions={
          <div className="flex items-end gap-3">
            <div className="w-60">
              <ProjectSelector value={projectId} onChange={setProjectId} />
            </div>
            <Button
              variant="primary"
              disabled={!projectId}
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              Generate API Key
            </Button>
          </div>
        }
      />

      {errorMsg && (
        <div className="mb-4">
          <ErrorBanner message={errorMsg} onDismiss={() => setErrorMsg(null)} />
        </div>
      )}

      {revealedKey && (
        <Card className="mb-6 border-amber-500/40 bg-amber-500/5 p-5">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1 space-y-2.5 text-xs">
              <div className="font-semibold text-amber-200">
                Save your API key now — it will never be shown again
              </div>
              <p className="text-amber-200/80">
                Key <span className="font-medium text-white">{revealedKey.name}</span> was created.
                Never commit this key to source control or embed it in browser client apps.
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-white/10 bg-[#09090b] px-3 py-2.5">
                <code className="break-all font-mono text-xs text-emerald-300">
                  {revealedKey.api_key}
                </code>
                <CopyButton value={revealedKey.api_key} label="Copy API Key" />
              </div>
              <Button size="sm" variant="ghost" onClick={() => setRevealedKey(null)}>
                Done, dismiss secret
              </Button>
            </div>
          </div>
        </Card>
      )}

      {!projectId ? (
        <EmptyState
          icon={<KeyRound className="h-5 w-5" />}
          title="Select or create a project"
          description="API keys are scoped to a single project."
        />
      ) : keysQuery.isLoading ? (
        <Card className="p-8 text-center text-xs text-zinc-500">Loading API keys...</Card>
      ) : keys.length === 0 ? (
        <EmptyState
          icon={<KeyRound className="h-5 w-5" />}
          title="No API keys for this project"
          description="Generate a scoped API key to authenticate backend API requests with X-API-Key."
          action={
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              Generate Key
            </Button>
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] bg-[#0e0f14] text-[11px] uppercase tracking-wider text-zinc-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Name</th>
                  <th className="px-5 py-3 font-medium">Prefix</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium">Created</th>
                  <th className="px-5 py-3 font-medium">Last Used</th>
                  <th className="px-5 py-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {keys.map((k) => (
                  <tr key={k.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-medium text-zinc-100">{k.name}</td>
                    <td className="px-5 py-3 font-mono text-[11px] text-zinc-300">
                      {k.key_prefix}••••••••
                    </td>
                    <td className="px-5 py-3">
                      <Badge tone={k.status === "active" ? "success" : "danger"}>
                        {k.status}
                      </Badge>
                    </td>
                    <td className="px-5 py-3 text-zinc-400">{formatDateTime(k.created_at)}</td>
                    <td className="px-5 py-3 text-zinc-400">
                      {k.last_used_at ? formatDateTime(k.last_used_at) : "Never"}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {k.status === "active" ? (
                        <Button
                          size="sm"
                          variant="danger"
                          loading={revokeMutation.isPending}
                          onClick={() => revokeMutation.mutate(k.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Revoke
                        </Button>
                      ) : (
                        <span className="text-[11px] text-zinc-500">
                          Revoked {formatDateTime(k.revoked_at)}
                        </span>
                      )}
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
        title="Generate Scoped API Key"
        description="Creates an active `yvid_live_...` key strictly isolated to the selected project."
        onClose={() => setCreateOpen(false)}
      >
        <form onSubmit={(e) => void handleCreate(e)} className="space-y-4">
          <Input
            label="Key Name"
            placeholder="backend-server-prod"
            value={keyName}
            onChange={(e) => setKeyName(e.target.value)}
            maxLength={120}
            required
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>
              Generate Key
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
