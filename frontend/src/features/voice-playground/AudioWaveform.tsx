const BAR_WEIGHTS = [0.38, 0.62, 0.85, 1.0, 0.72, 0.92, 0.65, 0.88, 0.54, 0.78, 0.48, 0.34];

export function AudioWaveform({
  level,
  muted = false,
  tone = "emerald",
  label,
  testId
}: {
  level: number;
  muted?: boolean;
  tone?: "emerald" | "cyan" | "zinc";
  label?: string;
  testId?: string;
}) {
  const clamped = muted ? 0 : Math.max(0, Math.min(1, level));
  const isActive = clamped > 0.015;

  const barColor =
    !isActive
      ? "bg-zinc-700/70"
      : tone === "cyan"
        ? "bg-cyan-400"
        : tone === "zinc"
          ? "bg-zinc-300"
          : "bg-emerald-400";

  return (
    <div className="flex items-center gap-2" data-testid={testId}>
      {label && <span className="text-[11px] font-medium text-zinc-400">{label}</span>}
      <div
        className="flex h-5 items-center gap-[3px]"
        aria-label={label ?? "Audio activity"}
        data-active={isActive ? "true" : "false"}
      >
        {BAR_WEIGHTS.map((weight, idx) => {
          const pct = isActive ? Math.max(18, Math.round(clamped * weight * 100)) : 12;
          return (
            <span
              key={idx}
              className={`w-[2.5px] rounded-full transition-[height,background-color] duration-75 ${barColor}`}
              style={{ height: `${pct}%` }}
            />
          );
        })}
      </div>
      <span className="w-8 text-right font-mono text-[10px] text-zinc-500">
        {Math.round(clamped * 100)}%
      </span>
    </div>
  );
}
