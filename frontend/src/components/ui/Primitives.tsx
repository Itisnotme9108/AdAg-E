import { AlertCircle, Check, Copy, Loader2, X } from "lucide-react";
import { useState, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "accent" | "info";

const BADGE_STYLES: Record<BadgeTone, string> = {
  neutral: "border-white/10 bg-zinc-900 text-zinc-300",
  success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400",
  warning: "border-amber-500/30 bg-amber-500/10 text-amber-400",
  danger: "border-red-500/30 bg-red-500/10 text-red-400",
  accent: "border-violet-500/30 bg-violet-500/15 text-violet-300",
  info: "border-blue-500/30 bg-blue-500/10 text-blue-400"
};

export function Badge({
  children,
  tone = "neutral",
  className = "",
  ...rest
}: HTMLAttributes<HTMLSpanElement> & {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      {...rest}
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium tracking-tight ${BADGE_STYLES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function StatusDot({
  tone = "neutral"
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "accent";
}) {
  const colors = {
    neutral: "bg-zinc-500",
    success: "bg-emerald-400",
    warning: "bg-amber-400",
    danger: "bg-red-400",
    accent: "bg-violet-400"
  };
  return <span className={`inline-block h-1.5 w-1.5 rounded-full ${colors[tone]}`} />;
}

export function Card({
  children,
  className = "",
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div {...rest} className={`rounded-lg border border-white/[0.08] bg-[#121318] ${className}`}>
      {children}
    </div>
  );
}

export function CardHeader({
  title,
  description,
  action
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.07] px-5 py-4">
      <div>
        <h2 className="text-sm font-semibold tracking-tight text-zinc-100">{title}</h2>
        {description && <p className="mt-0.5 text-xs text-zinc-400">{description}</p>}
      </div>
      {action}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

const BTN_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-violet-600 text-white hover:bg-violet-500 border border-violet-500/40 shadow-sm disabled:bg-violet-600/40",
  secondary:
    "bg-[#1a1b23] text-zinc-200 hover:bg-[#22242f] border border-white/10 disabled:opacity-50",
  ghost: "bg-transparent text-zinc-300 hover:bg-white/[0.05] border border-transparent",
  danger:
    "bg-red-500/15 text-red-300 hover:bg-red-500/25 border border-red-500/30 disabled:opacity-50"
};

const BTN_SIZES: Record<ButtonSize, string> = {
  sm: "px-2.5 py-1.5 text-xs",
  md: "px-3.5 py-2 text-xs"
};

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  children,
  className = "",
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}) {
  return (
    <button
      disabled={disabled || loading}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:cursor-not-allowed ${BTN_VARIANTS[variant]} ${BTN_SIZES[size]} ${className}`}
      {...rest}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      {children}
    </button>
  );
}

export function Input({
  label,
  hint,
  className = "",
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  label?: string;
  hint?: string;
}) {
  return (
    <label className="block space-y-1.5">
      {label && <span className="block text-xs font-medium text-zinc-300">{label}</span>}
      <input
        className={`w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none disabled:opacity-50 ${className}`}
        {...props}
      />
      {hint && <span className="block text-[11px] text-zinc-500">{hint}</span>}
    </label>
  );
}

export function Select({
  label,
  className = "",
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & {
  label?: string;
}) {
  return (
    <label className="block space-y-1.5">
      {label && <span className="block text-xs font-medium text-zinc-300">{label}</span>}
      <select
        className={`w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 text-xs text-zinc-100 focus:border-violet-500 focus:outline-none disabled:opacity-50 ${className}`}
        {...props}
      >
        {children}
      </select>
    </label>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  onDismiss
}: {
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-200">
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
        <span className="leading-relaxed">{message}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {onRetry && (
          <Button size="sm" variant="danger" onClick={onRetry}>
            Retry
          </Button>
        )}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="rounded p-1 text-red-300 hover:bg-red-500/20"
            aria-label="Dismiss error"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-white/10 bg-[#0d0e13] px-6 py-10 text-center">
      <div className="mb-3 rounded-lg border border-white/10 bg-[#14151c] p-2.5 text-zinc-400">
        {icon}
      </div>
      <h3 className="text-sm font-medium text-zinc-200">{title}</h3>
      <p className="mt-1 max-w-md text-xs text-zinc-500">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function CopyButton({
  value,
  label = "Copy"
}: {
  value: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <Button type="button" size="sm" variant="secondary" onClick={() => void handleCopy()}>
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

export function PageHeader({
  title,
  description,
  actions
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-white/[0.07] pb-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-white">{title}</h1>
        {description && <p className="mt-1 text-xs text-zinc-400">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Modal({
  open,
  title,
  description,
  onClose,
  children
}: {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-lg rounded-lg border border-white/10 bg-[#121318] shadow-2xl">
        <div className="flex items-start justify-between border-b border-white/[0.08] px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-white">{title}</h3>
            {description && <p className="mt-0.5 text-xs text-zinc-400">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}
