export type AudioLevelCallback = (level: number, speaking: boolean) => void;

/**
 * Monitors an audio MediaStreamTrack using Web Audio API AnalyserNode.
 * Used for both local microphone speaking indicators and remote stream verification.
 */
export function attachAudioLevelMonitor(
  track: MediaStreamTrack,
  onLevel: AudioLevelCallback
): () => void {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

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
    for (let i = 0; i < data.length; i++) {
      const norm = (data[i] - 128) / 128;
      sumSq += norm * norm;
    }
    const rms = Math.sqrt(sumSq / data.length);
    const level = Math.min(1, rms * 4);
    onLevel(level, rms > 0.015);
  }, 100);

  return () => {
    stopped = true;
    window.clearInterval(interval);
    try {
      source.disconnect();
      analyser.disconnect();
      void ctx.close();
    } catch {
      // ignore cleanup errors
    }
  };
}
