import { ShieldCheck, UserCircle } from "lucide-react";
import { useAuth } from "../../app/AuthContext";
import { Badge, Card, CardHeader, CopyButton, PageHeader } from "../../components/ui/Primitives";
import { ENV } from "../../config/env";
import { formatDateTime, parseJwtClaims } from "../../utils/format";

export function ProfilePage() {
  const { user, token } = useAuth();
  const claims = token ? parseJwtClaims(token) : null;

  return (
    <div>
      <PageHeader
        title="Profile"
        description="Authenticated developer identity returned from GET /v1/auth/me."
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader
            title="Developer Account"
            description="Read-only profile details (profile update endpoints are not exposed by backend)."
            action={
              <Badge tone={user?.status === "active" ? "success" : "warning"}>
                {user?.status ?? "unknown"}
              </Badge>
            }
          />
          <dl className="divide-y divide-white/[0.06] px-5 text-xs">
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Name</dt>
              <dd className="flex items-center gap-2 font-medium text-zinc-100">
                <UserCircle className="h-4 w-4 text-zinc-500" />
                {user?.name ?? "—"}
              </dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Email</dt>
              <dd className="font-mono text-zinc-200">{user?.email ?? "—"}</dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">User ID</dt>
              <dd className="flex items-center gap-2 font-mono text-zinc-300">
                <span>{user?.id ?? "—"}</span>
                {user?.id && <CopyButton value={user.id} label="Copy" />}
              </dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Created</dt>
              <dd className="text-zinc-300">{formatDateTime(user?.created_at)}</dd>
            </div>
          </dl>
        </Card>

        <Card>
          <CardHeader
            title="Session Security"
            description="Current browser session lifecycle without exposing secret JWT values."
          />
          <dl className="divide-y divide-white/[0.06] px-5 text-xs">
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Storage Mode</dt>
              <dd className="flex items-center gap-1.5 text-emerald-400">
                <ShieldCheck className="h-3.5 w-3.5" />
                Tab-scoped sessionStorage
              </dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Token Type</dt>
              <dd className="font-mono text-zinc-200">{claims?.type ?? "user_auth"}</dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Token Expiration</dt>
              <dd className="text-zinc-300">
                {claims?.exp ? new Date(claims.exp * 1000).toLocaleString() : "—"}
              </dd>
            </div>
          </dl>
        </Card>
      </div>
    </div>
  );
}

export function SettingsPage() {
  const { logout } = useAuth();

  return (
    <div>
      <PageHeader
        title="Settings"
        description="Frontend runtime endpoint configuration and security posture."
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader
            title="Environment Endpoints"
            description="Configured via Vite build/runtime environment variables (VITE_*)."
          />
          <dl className="divide-y divide-white/[0.06] px-5 text-xs">
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Control Plane Base URL</dt>
              <dd className="font-mono text-zinc-200">{ENV.apiBaseUrl}</dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-zinc-400">Media Provider</dt>
              <dd className="font-mono text-zinc-200">LiveKit Cloud (backend-managed)</dd>
            </div>
          </dl>
        </Card>

        <Card>
          <CardHeader
            title="Security Controls"
            description="Session & credential safeguards enforced by the console."
          />
          <div className="space-y-2.5 p-5 text-xs text-zinc-400">
            <p>
              • Access tokens and API key secrets are never written to console logs, analytics, or
              error telemetry.
            </p>
            <p>
              • Plaintext API keys and webhook signing secrets are displayed once at creation and
              must be copied immediately.
            </p>
            <div className="pt-2">
              <button
                type="button"
                onClick={logout}
                className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/20"
              >
                Clear Session & Sign Out
              </button>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
