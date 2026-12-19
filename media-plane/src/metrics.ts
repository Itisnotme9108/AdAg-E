export interface MediaMetricsSnapshot {
  nodeId?: string;
  draining?: boolean;
  activeRooms: number;
  activeParticipants: number;
  connectionFailures: number;
  mediaServerErrors: number;
  audioProducerCount: number;
  audioConsumerCount: number;
  packetLossRatio: number;
  avgRttMs: number;
  cpuPercent: number;
  memoryRssMb: number;
  iceStates: Record<string, number>;
  transportStates: Record<string, number>;
  workerPids: number[];
}

export class MetricsRegistry {
  public connectionFailures = 0;
  public mediaServerErrors = 0;
  public draining = false;
  public nodeId = "";
  private iceStateCounts = new Map<string, number>();
  private transportStateCounts = new Map<string, number>();
  private lastCpuUsage = process.cpuUsage();
  private lastCpuTime = Date.now();
  private packetLossSamples = 0;
  private packetLossSum = 0;
  private rttSamples = 0;
  private rttSumMs = 0;

  public recordIceState(state: string): void {
    this.iceStateCounts.set(state, (this.iceStateCounts.get(state) ?? 0) + 1);
  }

  public recordTransportState(state: string): void {
    this.transportStateCounts.set(
      state,
      (this.transportStateCounts.get(state) ?? 0) + 1
    );
  }

  public recordQualitySample(packetLossRatio: number, rttMs?: number): void {
    this.packetLossSamples += 1;
    this.packetLossSum += Math.max(0, packetLossRatio);
    if (typeof rttMs === "number" && rttMs >= 0) {
      this.rttSamples += 1;
      this.rttSumMs += rttMs;
    }
  }

  public sampleCpuPercent(): number {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - this.lastCpuTime);
    const delta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuTime = now;
    const totalCpuMs = (delta.user + delta.system) / 1000;
    return Number(Math.min(100, (totalCpuMs / elapsedMs) * 100).toFixed(2));
  }

  public snapshot(counts: {
    activeRooms: number;
    activeParticipants: number;
    audioProducerCount: number;
    audioConsumerCount: number;
    workerPids: number[];
  }): MediaMetricsSnapshot {
    const cpuPercent = this.sampleCpuPercent();
    const memoryRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    return {
      nodeId: this.nodeId || undefined,
      draining: this.draining,
      activeRooms: counts.activeRooms,
      activeParticipants: counts.activeParticipants,
      connectionFailures: this.connectionFailures,
      mediaServerErrors: this.mediaServerErrors,
      audioProducerCount: counts.audioProducerCount,
      audioConsumerCount: counts.audioConsumerCount,
      packetLossRatio:
        this.packetLossSamples > 0
          ? Number((this.packetLossSum / this.packetLossSamples).toFixed(4))
          : 0,
      avgRttMs:
        this.rttSamples > 0 ? Number((this.rttSumMs / this.rttSamples).toFixed(2)) : 0,
      cpuPercent,
      memoryRssMb,
      iceStates: Object.fromEntries(this.iceStateCounts.entries()),
      transportStates: Object.fromEntries(this.transportStateCounts.entries()),
      workerPids: counts.workerPids
    };
  }

  public toPrometheusText(counts: {
    activeRooms: number;
    activeParticipants: number;
    audioProducerCount: number;
    audioConsumerCount: number;
    workerPids: number[];
  }): string {
    const s = this.snapshot(counts);
    return [
      "# TYPE yourvoice_media_active_rooms gauge",
      `yourvoice_media_active_rooms ${s.activeRooms}`,
      "# TYPE yourvoice_media_active_peers gauge",
      `yourvoice_media_active_peers ${s.activeParticipants}`,
      "# TYPE yourvoice_media_audio_producers gauge",
      `yourvoice_media_audio_producers ${s.audioProducerCount}`,
      "# TYPE yourvoice_media_audio_consumers gauge",
      `yourvoice_media_audio_consumers ${s.audioConsumerCount}`,
      "# TYPE yourvoice_media_workers_alive gauge",
      `yourvoice_media_workers_alive ${s.workerPids.length}`,
      "# TYPE yourvoice_media_packet_loss_ratio gauge",
      `yourvoice_media_packet_loss_ratio ${s.packetLossRatio}`,
      "# TYPE yourvoice_media_rtt_ms gauge",
      `yourvoice_media_rtt_ms ${s.avgRttMs}`,
      "# TYPE yourvoice_media_worker_cpu_percent gauge",
      `yourvoice_media_worker_cpu_percent ${s.cpuPercent}`,
      "# TYPE yourvoice_media_memory_rss_mb gauge",
      `yourvoice_media_memory_rss_mb ${s.memoryRssMb}`,
      "# TYPE yourvoice_media_connection_failures_total counter",
      `yourvoice_media_connection_failures_total ${s.connectionFailures}`,
      "# TYPE yourvoice_media_errors_total counter",
      `yourvoice_media_errors_total ${s.mediaServerErrors}`,
      ""
    ].join("\n");
  }
}
