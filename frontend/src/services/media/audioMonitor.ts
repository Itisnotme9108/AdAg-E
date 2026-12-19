export type AudioLevelCallback = (level: number, speaking: boolean) => void;

export function attachAudioLevelMonitor(
  track: MediaStreamTrack,
  onLevel: AudioLevelCallback
): () => void {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) {
    return () => {};
  }

  const ctx = new AudioCtx();
  const stream = new MediaStream([track]);
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);
  let stopped = false;

  const interval = window.setInterval(() => {
    if (stopped) return;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    analyser.getByteTimeDomainData(data);
    let sumSq = 0;
    for (let i = 0; i < data.length; i += 1) {
      const norm = (data[i] - 128) / 128;
      sumSq += norm * norm;
    }
    const rms = Math.sqrt(sumSq / data.length);
    const level = Math.min(1, rms * 4);
    onLevel(level, rms > 0.015);
  }, 100);

  return () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(interval);
    try {
      source.disconnect();
      analyser.disconnect();
      if (ctx.state !== "closed") {
        void ctx.close().catch(() => {});
      }
    } catch {
      // Ignore cleanup errors on already-closed AudioContext
    }
  };
}

export function supportsAudioOutputSelection(): boolean {
  if (typeof HTMLMediaElement === "undefined") return false;
  return "setSinkId" in HTMLMediaElement.prototype;
}

export async function applyAudioOutputDevice(
  element: HTMLAudioElement,
  deviceId: string
): Promise<boolean> {
  const sinkable = element as HTMLAudioElement & {
    setSinkId?: (id: string) => Promise<void>;
  };
  if (typeof sinkable.setSinkId !== "function" || !deviceId) {
    return false;
  }
  await sinkable.setSinkId(deviceId);
  return true;
}
