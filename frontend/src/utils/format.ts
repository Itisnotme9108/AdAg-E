export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

export function formatRelativeTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const diffSec = Math.round((d.getTime() - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return diffSec >= 0 ? `in ${abs}s` : `${abs}s ago`;
  const mins = Math.round(abs / 60);
  if (mins < 60) return diffSec >= 0 ? `in ${mins}m` : `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return diffSec >= 0 ? `in ${hrs}h` : `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return diffSec >= 0 ? `in ${days}d` : `${days}d ago`;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents) / 100;
  return `${neg ? "-" : ""}$${abs.toFixed(2)}`;
}

export function shortUuid(id: string | null | undefined, len = 8): string {
  if (!id) return "—";
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

export interface RoomTokenClaims {
  room_id?: string;
  display_name?: string;
  external_user_id?: string;
  sub?: string;
  name?: string;
  video?: {
    room?: string;
    roomJoin?: boolean;
    canPublish?: boolean;
    canSubscribe?: boolean;
    canPublishSources?: string[];
  };
  exp?: number;
  type?: string;
}

export function getTokenIdentity(claims: RoomTokenClaims | null | undefined): {
  roomId: string;
  displayName: string;
  externalUserId: string;
} {
  return {
    roomId: claims?.room_id ?? claims?.video?.room ?? "",
    displayName: claims?.display_name ?? claims?.name ?? "",
    externalUserId: claims?.external_user_id ?? claims?.sub ?? ""
  };
}

export function generateParticipantId(prefix = "peer"): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}_${rand}`;
}

export function parseJwtClaims(token: string): RoomTokenClaims | null {
  try {
    const parts = token.trim().split(".");
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const json = atob(padded);
    return JSON.parse(json) as RoomTokenClaims;
  } catch {
    return null;
  }
}

export function isJwtExpired(token: string, skewSeconds = 10): boolean {
  const claims = parseJwtClaims(token);
  if (!claims || typeof claims.exp !== "number") return false;
  return Date.now() >= (claims.exp - skewSeconds) * 1000;
}

export function encodeInviteCode(roomId: string, token: string, providerUrl?: string): string {
  const payload = JSON.stringify(
    providerUrl ? { roomId, token, providerUrl } : { roomId, token }
  );
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return `yv_inv_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export function decodeInviteCode(
  input: string
): { roomId: string; token: string; providerUrl?: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("yv_inv_")) return null;
  try {
    const b64 = trimmed.slice("yv_inv_".length).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      roomId?: string;
      token?: string;
      providerUrl?: string;
    };
    if (parsed.roomId && parsed.token) {
      return {
        roomId: parsed.roomId,
        token: parsed.token,
        ...(parsed.providerUrl ? { providerUrl: parsed.providerUrl } : {})
      };
    }
    return null;
  } catch {
    return null;
  }
}
