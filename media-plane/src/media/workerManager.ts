import * as mediasoup from "mediasoup";
import type { types as mediasoupTypes } from "mediasoup";
import type { MediaConfig } from "../config.js";
import { logger } from "../logger.js";

/**
 * Audio-only RTP codecs for the mediasoup Router.
 * Intentionally excludes all video codecs to enforce audio-only rooms.
 */
export const AUDIO_ONLY_MEDIA_CODECS: mediasoupTypes.RtpCodecCapability[] = [
  {
    kind: "audio",
    mimeType: "audio/opus",
    preferredPayloadType: 111,
    clockRate: 48000,
    channels: 2,
    parameters: {
      minptime: 10,
      useinbandfec: 1,
      usedtx: 1
    }
  }
];

export class WorkerManager {
  private workers: Array<mediasoupTypes.Worker | null> = [];
  private nextWorkerIdx = 0;
  private closing = false;
  private respawnCounts = new Map<number, { windowStart: number; count: number }>();
  private respawnTimers = new Set<NodeJS.Timeout>();
  private onWorkerDied?: (pid: number) => void;

  constructor(private readonly config: MediaConfig) {}

  public setOnWorkerDied(handler: (pid: number) => void): void {
    this.onWorkerDied = handler;
  }

  public async init(): Promise<void> {
    if (this.workers.some((w) => w !== null && !w.closed)) return;
    this.closing = false;
    this.workers = [];

    for (let i = 0; i < this.config.workerCount; i++) {
      const worker = await this.spawnWorker(i);
      this.workers.push(worker);
    }
  }

  private async spawnWorker(index: number): Promise<mediasoupTypes.Worker> {
    const worker = await mediasoup.createWorker({
      logLevel: "warn",
      logTags: ["info", "ice", "dtls", "rtp", "srtp", "rtcp"],
      rtcMinPort: this.config.rtcMinPort,
      rtcMaxPort: this.config.rtcMaxPort
    });

    const pid = worker.pid;
    worker.on("died", (error) => {
      logger.error("mediasoup worker died unexpectedly", {
        workerIndex: index,
        pid,
        error: error.message
      });
      if (this.workers[index] === worker) {
        this.workers[index] = null;
      }
      this.onWorkerDied?.(pid);
      if (!this.closing) {
        this.scheduleRespawn(index);
      }
    });

    logger.info("mediasoup worker spawned", {
      workerIndex: index,
      pid,
      rtcMinPort: this.config.rtcMinPort,
      rtcMaxPort: this.config.rtcMaxPort
    });

    return worker;
  }

  private scheduleRespawn(index: number): void {
    const now = Date.now();
    const tracker = this.respawnCounts.get(index) ?? { windowStart: now, count: 0 };
    if (now - tracker.windowStart > 60_000) {
      tracker.windowStart = now;
      tracker.count = 0;
    }
    tracker.count += 1;
    this.respawnCounts.set(index, tracker);

    if (tracker.count > 5) {
      logger.error("mediasoup worker exceeded respawn limit; leaving slot offline", {
        workerIndex: index
      });
      return;
    }

    const delayMs = Math.min(5000, 500 * tracker.count);
    const timer = setTimeout(() => {
      this.respawnTimers.delete(timer);
      if (this.closing) return;
      void this.spawnWorker(index)
        .then((replacement) => {
          if (this.closing) {
            replacement.close();
            return;
          }
          this.workers[index] = replacement;
          logger.info("mediasoup replacement worker ready", {
            workerIndex: index,
            pid: replacement.pid
          });
        })
        .catch((err) => {
          logger.error("Failed to respawn mediasoup worker", {
            workerIndex: index,
            error: err instanceof Error ? err.message : String(err)
          });
        });
    }, delayMs);
    this.respawnTimers.add(timer);
  }

  public getNextWorker(): mediasoupTypes.Worker {
    const live = this.workers.filter((w): w is mediasoupTypes.Worker => w !== null && !w.closed);
    if (live.length === 0) {
      throw new Error("NO_LIVE_WORKERS: No mediasoup workers available");
    }
    const worker = live[this.nextWorkerIdx % live.length];
    this.nextWorkerIdx += 1;
    return worker;
  }

  public async createAudioRouterWithPid(): Promise<{
    router: mediasoupTypes.Router;
    workerPid: number;
  }> {
    const worker = this.getNextWorker();
    const router = await worker.createRouter({
      mediaCodecs: AUDIO_ONLY_MEDIA_CODECS
    });
    return { router, workerPid: worker.pid };
  }

  public async createAudioRouterOnOtherWorker(
    excludePids: Set<number>
  ): Promise<{ router: mediasoupTypes.Router; workerPid: number }> {
    const live = this.workers.filter((w): w is mediasoupTypes.Worker => w !== null && !w.closed);
    if (live.length === 0) {
      throw new Error("NO_LIVE_WORKERS: No mediasoup workers available");
    }
    const candidate = live.find((w) => !excludePids.has(w.pid)) ?? this.getNextWorker();
    const router = await candidate.createRouter({
      mediaCodecs: AUDIO_ONLY_MEDIA_CODECS
    });
    return { router, workerPid: candidate.pid };
  }

  public async createAudioRouter(): Promise<mediasoupTypes.Router> {
    const { router } = await this.createAudioRouterWithPid();
    return router;
  }

  public getWorkerPids(): number[] {
    return this.workers
      .filter((w): w is mediasoupTypes.Worker => w !== null && !w.closed)
      .map((w) => w.pid);
  }

  public async close(): Promise<void> {
    this.closing = true;
    for (const timer of this.respawnTimers) {
      clearTimeout(timer);
    }
    this.respawnTimers.clear();
    for (const worker of this.workers) {
      if (worker && !worker.closed) {
        worker.close();
      }
    }
    this.workers = [];
  }
}
