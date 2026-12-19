import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  ChevronRight,
  FolderKanban,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  Mic,
  Radio,
  ScrollText,
  Settings,
  Sparkles,
  Terminal,
  UserCircle,
  Users,
  Webhook,
  X
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../app/AuthContext";
import { useMediaSession } from "../app/MediaSessionContext";
import { Badge, StatusDot } from "../components/ui/Primitives";
import { healthApi } from "../services/api/endpoints";

interface NavItem {
  label: string;
  to: string;
  icon: ReactNode;
  end?: boolean;
}

interface NavSection {
  title: string;
  items: NavItem[];
}

const NAV_SECTIONS: NavSection[] = [
  {
    title: "Overview",
    items: [{ label: "Dashboard", to: "/", icon: <LayoutDashboard className="h-4 w-4" />, end: true }]
  },
  {
    title: "Workspace",
    items: [
      { label: "Projects", to: "/projects", icon: <FolderKanban className="h-4 w-4" /> },
      { label: "API Keys", to: "/api-keys", icon: <KeyRound className="h-4 w-4" /> },
      { label: "Rooms", to: "/rooms", icon: <Radio className="h-4 w-4" /> },
      { label: "Sessions", to: "/sessions", icon: <ListChecks className="h-4 w-4" /> },
      { label: "Participants", to: "/participants", icon: <Users className="h-4 w-4" /> },
      { label: "Usage and Analytics", to: "/usage", icon: <BarChart3 className="h-4 w-4" /> },
      { label: "Webhooks", to: "/webhooks", icon: <Webhook className="h-4 w-4" /> }
    ]
  },
  {
    title: "Developer Tools",
    items: [
      { label: "API Playground", to: "/tools/api-playground", icon: <Terminal className="h-4 w-4" /> },
      { label: "Live Media Playground", to: "/tools/voice-playground", icon: <Mic className="h-4 w-4" /> },
      { label: "Connection Diagnostics", to: "/tools/diagnostics", icon: <Activity className="h-4 w-4" /> },
      { label: "Event Logs", to: "/tools/events", icon: <ScrollText className="h-4 w-4" /> }
    ]
  },
  {
    title: "Demonstrations",
    items: [{ label: "Client Demo", to: "/demo", icon: <Sparkles className="h-4 w-4" /> }]
  },
  {
    title: "Account",
    items: [
      { label: "Profile", to: "/account/profile", icon: <UserCircle className="h-4 w-4" /> },
      { label: "Settings", to: "/account/settings", icon: <Settings className="h-4 w-4" /> }
    ]
  }
];

function getBreadcrumbs(pathname: string): Array<{ label: string; to?: string }> {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/") return [{ label: "Overview" }, { label: "Dashboard" }];
  const parts = clean.split("/").filter(Boolean);
  const labelMap: Record<string, string> = {
    projects: "Projects",
    "api-keys": "API Keys",
    rooms: "Rooms",
    sessions: "Sessions",
    participants: "Participants",
    usage: "Usage & Analytics",
    webhooks: "Webhooks",
    tools: "Developer Tools",
    "api-playground": "API Playground",
    "voice-playground": "Live Media Playground",
    diagnostics: "Connection Diagnostics",
    events: "Event Logs",
    account: "Account",
    profile: "Profile",
    settings: "Settings"
  };

  return parts.map((segment, idx) => ({
    label: labelMap[segment] ?? segment,
    to: idx === 0 && parts.length > 1 && segment !== "tools" && segment !== "account" ? `/${segment}` : undefined
  }));
}

export function ConsoleLayout() {
  const { user, logout } = useAuth();
  const { snapshot } = useMediaSession();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const readyQuery = useQuery({
    queryKey: ["ready"],
    queryFn: () => healthApi.readiness(),
    refetchInterval: 15_000,
    retry: false
  });

  const breadcrumbs = getBreadcrumbs(location.pathname);
  const apiHealthy = readyQuery.data?.status === "ready";
  const providerStatus = readyQuery.data?.media_provider;
  const mediaHealthy = Boolean(providerStatus?.ok);

  const handleSignOut = () => {
    logout();
    navigate("/login");
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-[#0c0d11] text-zinc-300">
      <div className="flex h-14 items-center justify-between border-b border-white/[0.07] px-4">
        <Link to="/" className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md border border-violet-500/40 bg-violet-600/20 text-violet-300">
            <Radio className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight text-white">YourVideo</div>
            <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              A/V Infrastructure
            </div>
          </div>
        </Link>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="rounded p-1 text-zinc-400 hover:bg-white/10 lg:hidden"
          aria-label="Close navigation"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {NAV_SECTIONS.map((section) => (
          <div key={section.title}>
            <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              {section.title}
            </div>
            <div className="space-y-0.5">
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-violet-500/15 text-white border border-violet-500/25"
                        : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200 border border-transparent"
                    }`
                  }
                >
                  {item.icon}
                  <span>{item.label}</span>
                </NavLink>
              ))}
            </div>
          </div>
        ))}

        <div className="px-2.5">
          <button
            type="button"
            onClick={handleSignOut}
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-red-500/10 hover:text-red-300"
          >
            <LogOut className="h-4 w-4" />
            <span>Sign Out</span>
          </button>
        </div>
      </nav>

      <div className="border-t border-white/[0.07] p-3">
        <div className="rounded-md border border-white/[0.07] bg-[#121318] px-3 py-2">
          <div className="truncate text-xs font-medium text-zinc-200">{user?.name ?? "Developer"}</div>
          <div className="truncate text-[11px] text-zinc-500">{user?.email ?? ""}</div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#09090b] text-[#f4f4f6]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 border-r border-white/[0.07] lg:block">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="w-64 border-r border-white/[0.08]">{sidebarContent}</div>
          <div className="flex-1 bg-black/60" onClick={() => setMobileOpen(false)} />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-white/[0.07] bg-[#09090b]/95 px-4 backdrop-blur-sm lg:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="rounded-md border border-white/10 p-1.5 text-zinc-400 hover:bg-white/[0.05] lg:hidden"
              aria-label="Open navigation"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-1.5 text-xs text-zinc-400">
              {breadcrumbs.map((crumb, idx) => (
                <span key={`${crumb.label}-${idx}`} className="flex items-center gap-1.5">
                  {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-zinc-600" />}
                  {crumb.to ? (
                    <Link to={crumb.to} className="hover:text-zinc-200">
                      {crumb.label}
                    </Link>
                  ) : (
                    <span className={idx === breadcrumbs.length - 1 ? "font-medium text-zinc-200" : ""}>
                      {crumb.label}
                    </span>
                  )}
                </span>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {snapshot.wsState === "connected" && (
              <Link to="/tools/voice-playground">
                <Badge tone="accent">
                  <StatusDot tone="accent" />
                  Live Call ({snapshot.participants.length})
                </Badge>
              </Link>
            )}
            <Badge tone={apiHealthy ? "success" : "danger"}>
              <StatusDot tone={apiHealthy ? "success" : "danger"} />
              Control {apiHealthy ? "Ready" : "Unavailable"}
            </Badge>
            <Badge tone={mediaHealthy ? (providerStatus?.simulated ? "warning" : "success") : "danger"}>
              <StatusDot tone={mediaHealthy ? (providerStatus?.simulated ? "warning" : "success") : "danger"} />
              {providerStatus
                ? `${providerStatus.provider}${providerStatus.simulated ? " (mock)" : ""} ${mediaHealthy ? "Online" : "Offline"}`
                : "Media Provider Unknown"}
            </Badge>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6">
          <div
            className={`mx-auto ${
              location.pathname.startsWith("/tools/voice-playground")
                ? "max-w-[1600px]"
                : "max-w-7xl"
            }`}
          >
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
