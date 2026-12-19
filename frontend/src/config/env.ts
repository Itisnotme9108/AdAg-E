export const ENV = {
  apiBaseUrl: (import.meta.env.VITE_API_BASE_URL ?? "http://127.0.0.1:8000").replace(/\/+$/, ""),
  mediaWsUrl: import.meta.env.VITE_MEDIA_WS_URL ?? "ws://127.0.0.1:3001/ws"
} as const;

export function getMediaHealthUrl(wsUrl: string = ENV.mediaWsUrl): string {
  try {
    const parsed = new URL(wsUrl);
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = "/health";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "http://127.0.0.1:3001/health";
  }
}
