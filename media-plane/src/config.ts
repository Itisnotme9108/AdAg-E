import dotenv from "dotenv";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config();

const DEV_INTERNAL_SECRET = "dev-internal-control-media-secret-change-me";
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

export interface MediaConfig {
  yourvoiceEnv: string;
  nodeId: string;
  publicSignalingUrl: string;
  host: string;
  port: number;
  controlInternalUrl: string;
  internalApiSecret: string;
  redisUrl: string;
  corsOrigins: string[];
  workerCount: number;
  maxPeersPerWorker: number;
  maxWsConnectionsPerIp: number;
  maxPeersPerProject: number;
  wsMessagesPerSecondLimit: number;
  listenIp: string;
  announcedIp: string;
  rtcMinPort: number;
  rtcMaxPort: number;
  enableTcpFallback: boolean;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  joinTimeoutMs: number;
}

function extractHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function validateMediaConfig(config: MediaConfig): MediaConfig {
  const env = config.yourvoiceEnv.trim().toLowerCase();
  const isProd = env === "production" || env === "staging";

  if (!Number.isInteger(config.port) || config.port < (isProd ? 1 : 0) || config.port > 65535) {
    throw new Error("MEDIA_PORT must be a valid TCP port");
  }
  if (config.rtcMinPort < 1024 || config.rtcMaxPort > 65535 || config.rtcMinPort >= config.rtcMaxPort) {
    throw new Error("MEDIASOUP_MIN_PORT / MEDIASOUP_MAX_PORT range is invalid");
  }
  if (config.heartbeatTimeoutMs <= config.heartbeatIntervalMs) {
    throw new Error("WS_HEARTBEAT_TIMEOUT_MS must exceed WS_HEARTBEAT_INTERVAL_MS");
  }

  if (!isProd) {
    return config;
  }

  const secret = config.internalApiSecret.trim();
  if (
    secret.length < 32 ||
    secret === DEV_INTERNAL_SECRET ||
    secret.toLowerCase().startsWith("dev-") ||
    secret.toLowerCase().includes("change-me")
  ) {
    throw new Error(
      `INTERNAL_API_SECRET must be a non-default secret of at least 32 characters in ${env}`
    );
  }

  const controlHost = extractHostname(config.controlInternalUrl);
  if (!controlHost || LOCALHOST_HOSTS.has(controlHost)) {
    throw new Error("CONTROL_INTERNAL_URL cannot point to localhost in production");
  }

  const redisHost = extractHostname(config.redisUrl);
  if (!redisHost || LOCALHOST_HOSTS.has(redisHost)) {
    throw new Error("REDIS_URL cannot point to localhost in production");
  }

  if (!config.announcedIp || LOCALHOST_HOSTS.has(config.announcedIp.trim().toLowerCase())) {
    throw new Error("MEDIASOUP_ANNOUNCED_IP must be a routable non-localhost address in production");
  }

  if (config.corsOrigins.includes("*")) {
    throw new Error("CORS_ORIGINS cannot contain '*' in production");
  }

  return config;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MediaConfig {
  const yourvoiceEnv = env.YOURVOICE_ENV ?? env.NODE_ENV ?? "development";
  const corsRaw = env.CORS_ORIGINS ?? (yourvoiceEnv === "production" ? "" : "*");
  const config: MediaConfig = {
    yourvoiceEnv,
    nodeId: env.MEDIA_NODE_ID ?? `${os.hostname()}-${process.pid}`,
    publicSignalingUrl: env.PUBLIC_SIGNALING_URL ?? "ws://127.0.0.1:3001/ws",
    host: env.MEDIA_HOST ?? "127.0.0.1",
    port: Number(env.MEDIA_PORT ?? "3001"),
    controlInternalUrl: env.CONTROL_INTERNAL_URL ?? "http://127.0.0.1:8000",
    internalApiSecret: env.INTERNAL_API_SECRET ?? DEV_INTERNAL_SECRET,
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379/0",
    corsOrigins: corsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    workerCount: Math.max(1, Number(env.MEDIASOUP_WORKER_COUNT ?? "1")),
    maxPeersPerWorker: Math.max(1, Number(env.MEDIASOUP_MAX_PEERS_PER_WORKER ?? "100")),
    maxWsConnectionsPerIp: Math.max(1, Number(env.MAX_WS_CONNECTIONS_PER_IP ?? "100")),
    maxPeersPerProject: Math.max(1, Number(env.MAX_PEERS_PER_PROJECT ?? "500")),
    wsMessagesPerSecondLimit: Math.max(5, Number(env.WS_MESSAGES_PER_SECOND_LIMIT ?? "50")),
    listenIp: env.MEDIASOUP_LISTEN_IP ?? "127.0.0.1",
    announcedIp: env.MEDIASOUP_ANNOUNCED_IP ?? "127.0.0.1",
    rtcMinPort: Number(env.MEDIASOUP_MIN_PORT ?? "40000"),
    rtcMaxPort: Number(env.MEDIASOUP_MAX_PORT ?? "40100"),
    enableTcpFallback: (env.MEDIASOUP_ENABLE_TCP ?? "true") !== "false",
    heartbeatIntervalMs: Number(env.WS_HEARTBEAT_INTERVAL_MS ?? "15000"),
    heartbeatTimeoutMs: Number(env.WS_HEARTBEAT_TIMEOUT_MS ?? "45000"),
    joinTimeoutMs: Number(env.WS_JOIN_TIMEOUT_MS ?? "15000")
  };
  return validateMediaConfig(config);
}
