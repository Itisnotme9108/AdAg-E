import { AlertTriangle, Bot, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Button, Input, Select } from "../../components/ui/Primitives";
import type { AgentConfig, AgentProviderCatalog, AgentSession } from "../../types/api";

export interface AIConfigFormValues {
  display_name: string;
  llm_provider: string;
  model: string;
  stt_provider: string;
  tts_provider: string;
  voice: string;
  language: string;
  auto_detect_language: boolean;
  system_prompt: string;
  barge_in_enabled: boolean;
  context_window_turns: number;
  vad_silence_ms: number;
}

function buildInitialValues(
  catalog: AgentProviderCatalog | undefined,
  editingAgent: AgentSession | null
): AIConfigFormValues {
  if (editingAgent) {
    const cfg = editingAgent.config;
    return {
      display_name: String(cfg.display_name ?? "YourVoice AI Agent"),
      llm_provider: String(cfg.llm_provider ?? catalog?.defaults?.llm_provider ?? "gemini"),
      model: String(cfg.model ?? catalog?.defaults?.model ?? "gemini-2.5-flash"),
      stt_provider: String(cfg.stt_provider ?? catalog?.defaults?.stt_provider ?? "gemini"),
      tts_provider: String(cfg.tts_provider ?? catalog?.defaults?.tts_provider ?? "local_speech"),
      voice: String(cfg.voice ?? catalog?.defaults?.voice ?? ""),
      language: String(cfg.language ?? catalog?.defaults?.language ?? "en"),
      auto_detect_language: cfg.auto_detect_language ?? true,
      system_prompt: String(
        cfg.system_prompt ??
          "You are a concise, helpful real-time AI voice assistant inside a YourVoice room."
      ),
      barge_in_enabled: cfg.barge_in_enabled ?? true,
      context_window_turns: Number(cfg.context_window_turns ?? 10),
      vad_silence_ms: Number(cfg.vad_silence_ms ?? catalog?.defaults?.vad_silence_ms ?? 450)
    };
  }

  return {
    display_name: "Gemini Voice Assistant",
    llm_provider: catalog?.defaults?.llm_provider ?? catalog?.llm_providers[0]?.id ?? "",
    model: catalog?.defaults?.model ?? catalog?.llm_providers[0]?.models[0]?.id ?? "",
    stt_provider: catalog?.defaults?.stt_provider ?? catalog?.stt_providers[0]?.id ?? "",
    tts_provider: catalog?.defaults?.tts_provider ?? catalog?.tts_providers[0]?.id ?? "",
    voice: catalog?.defaults?.voice ?? catalog?.tts_providers[0]?.voices[0]?.id ?? "",
    language: catalog?.defaults?.language ?? "en",
    auto_detect_language: true,
    system_prompt:
      "You are a helpful, concise multilingual voice assistant. Answer clearly in 1-2 short spoken sentences.",
    barge_in_enabled: true,
    context_window_turns: 10,
    vad_silence_ms: catalog?.defaults?.vad_silence_ms ?? 450
  };
}

export function AIConfigDrawer({
  open,
  catalog,
  catalogLoading,
  editingAgent,
  submitting,
  errorMessage,
  onClose,
  onSubmit
}: {
  open: boolean;
  catalog: AgentProviderCatalog | undefined;
  catalogLoading: boolean;
  editingAgent: AgentSession | null;
  submitting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSubmit: (values: Partial<AgentConfig>, mode: "create" | "update") => Promise<void>;
}) {
  const [form, setForm] = useState<AIConfigFormValues>(() =>
    buildInitialValues(catalog, editingAgent)
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(buildInitialValues(catalog, editingAgent));
      setValidationError(null);
    }
  }, [open, catalog, editingAgent]);

  const selectedLlm = useMemo(
    () => catalog?.llm_providers.find((p) => p.id === form.llm_provider),
    [catalog, form.llm_provider]
  );
  const selectedTts = useMemo(
    () => catalog?.tts_providers.find((p) => p.id === form.tts_provider),
    [catalog, form.tts_provider]
  );

  if (!open) return null;

  const runtimeUnavailable = !catalogLoading && (!catalog || !catalog.ai_runtime_reachable);

  const handleLlmProviderChange = (providerId: string) => {
    const providerObj = catalog?.llm_providers.find((p) => p.id === providerId);
    const nextModel = providerObj?.default_model ?? providerObj?.models[0]?.id ?? "";
    setForm((prev) => ({
      ...prev,
      llm_provider: providerId,
      model: nextModel
    }));
  };

  const handleTtsProviderChange = (ttsId: string) => {
    const ttsObj = catalog?.tts_providers.find((p) => p.id === ttsId);
    const matchingVoice =
      ttsObj?.voices.find((v) => v.language === form.language) ?? ttsObj?.voices[0];
    setForm((prev) => ({
      ...prev,
      tts_provider: ttsId,
      voice: matchingVoice?.id ?? ""
    }));
  };

  const handleLanguageChange = (nextLang: string) => {
    setForm((prev) => {
      const currentTts = catalog?.tts_providers.find((p) => p.id === prev.tts_provider);
      const currentSupports =
        !currentTts?.supported_languages || currentTts.supported_languages.includes(nextLang);
      let nextTtsId = prev.tts_provider;
      let nextVoice = prev.voice;

      if (!currentSupports) {
        const compatible = catalog?.tts_providers.find((p) =>
          p.supported_languages?.includes(nextLang)
        );
        if (compatible) {
          nextTtsId = compatible.id;
          const v =
            compatible.voices.find((opt) => opt.language === nextLang) ?? compatible.voices[0];
          nextVoice = v?.id ?? "";
        }
      } else if (currentTts) {
        const matchingVoice = currentTts.voices.find((v) => v.language === nextLang);
        if (matchingVoice) {
          nextVoice = matchingVoice.id;
        }
      }

      return {
        ...prev,
        language: nextLang,
        tts_provider: nextTtsId,
        voice: nextVoice
      };
    });
  };

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (!form.display_name.trim()) {
      setValidationError("Participant display name is required.");
      return;
    }
    if (!form.llm_provider || !form.stt_provider || !form.tts_provider) {
      setValidationError("Backend AI runtime providers must be available before starting an agent.");
      return;
    }
    if (form.context_window_turns < 1 || form.context_window_turns > 30) {
      setValidationError("Conversation context turns must be between 1 and 30.");
      return;
    }

    await onSubmit(
      {
        display_name: form.display_name.trim(),
        llm_provider: form.llm_provider,
        model: form.model || undefined,
        stt_provider: form.stt_provider,
        tts_provider: form.tts_provider,
        voice: form.voice || null,
        language: form.language,
        auto_detect_language: form.auto_detect_language,
        system_prompt: form.system_prompt.trim(),
        barge_in_enabled: form.barge_in_enabled,
        context_window_turns: Number(form.context_window_turns),
        vad_silence_ms: Number(form.vad_silence_ms),
        tools: ["book_appointment"],
        idle_timeout_seconds: 600
      },
      editingAgent ? "update" : "create"
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-[1px]"
      data-testid="ai-config-drawer"
    >
      <div className="flex h-full w-full max-w-md flex-col border-l border-white/[0.1] bg-[#101116] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
              <Bot className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                {editingAgent ? "Configure AI Participant" : "Add AI Participant"}
              </h2>
              <p className="text-[11px] text-zinc-400">
                Server-side credentials only · Real backend providers
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form noValidate onSubmit={(e) => void handleFormSubmit(e)} className="flex-1 space-y-4 overflow-y-auto p-5">
          {runtimeUnavailable && (
            <div
              data-testid="ai-runtime-unavailable-alert"
              className="rounded-md border border-red-500/35 bg-red-500/10 p-3 text-xs text-red-200"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <div>
                  <div className="font-semibold">AI Runtime Unavailable</div>
                  <p className="mt-0.5 text-[11px] text-red-200/80">
                    {catalog?.detail ||
                      "No backend AI providers are reachable. Ensure ai-runtime on port 8010 is running."}
                  </p>
                </div>
              </div>
            </div>
          )}

          {(validationError || errorMessage) && (
            <div
              data-testid="ai-config-error"
              className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              {validationError ?? errorMessage}
            </div>
          )}

          <Input
            label="Participant Display Name"
            data-testid="ai-cfg-name"
            value={form.display_name}
            onChange={(e) => setForm((p) => ({ ...p, display_name: e.target.value }))}
            placeholder="e.g. Gemini Support Agent"
            required
          />

          <div className="grid gap-3 sm:grid-cols-2">
            <Select
              label="AI Provider (LLM)"
              data-testid="ai-cfg-llm-provider"
              value={form.llm_provider}
              disabled={runtimeUnavailable}
              onChange={(e) => handleLlmProviderChange(e.target.value)}
            >
              {(catalog?.llm_providers ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>

            <Select
              label="Model"
              data-testid="ai-cfg-model"
              value={form.model}
              disabled={runtimeUnavailable || !selectedLlm}
              onChange={(e) => setForm((p) => ({ ...p, model: e.target.value }))}
            >
              {(selectedLlm?.models ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Select
              label="Speech-to-Text (STT)"
              data-testid="ai-cfg-stt-provider"
              value={form.stt_provider}
              disabled={runtimeUnavailable}
              onChange={(e) => setForm((p) => ({ ...p, stt_provider: e.target.value }))}
            >
              {(catalog?.stt_providers ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>

            <Select
              label="Text-to-Speech (TTS)"
              data-testid="ai-cfg-tts-provider"
              value={form.tts_provider}
              disabled={runtimeUnavailable}
              onChange={(e) => handleTtsProviderChange(e.target.value)}
            >
              {(catalog?.tts_providers ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Select
              label="Voice Selection"
              data-testid="ai-cfg-voice"
              value={form.voice}
              disabled={runtimeUnavailable || !selectedTts}
              onChange={(e) => setForm((p) => ({ ...p, voice: e.target.value }))}
            >
              {(selectedTts?.voices ?? []).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </Select>

            <Select
              label="Conversation Language"
              data-testid="ai-cfg-language"
              value={form.language}
              onChange={(e) => handleLanguageChange(e.target.value)}
            >
              {(catalog?.languages ?? [
                { code: "en", label: "English (en-US)" },
                { code: "te", label: "Telugu — తెలుగు (te-IN)" },
                { code: "hi", label: "Hindi — हिन्दी (hi-IN)" },
                { code: "es", label: "Spanish (es-ES)" },
                { code: "fr", label: "French (fr-FR)" }
              ]).map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </Select>
          </div>

          {selectedTts?.supported_languages &&
            !selectedTts.supported_languages.includes(form.language) && (
              <div
                data-testid="ai-tts-lang-warning"
                className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
              >
                <span className="font-medium">{selectedTts.label}</span> does not natively include{" "}
                <span className="font-mono">{form.language}</span> voices; audio output will use the
                verified Google Neural TTS fallback automatically.
              </div>
            )}

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-zinc-300">System Instructions</span>
            <textarea
              rows={4}
              data-testid="ai-cfg-system-prompt"
              value={form.system_prompt}
              onChange={(e) => setForm((p) => ({ ...p, system_prompt: e.target.value }))}
              placeholder="Define assistant persona, constraints, and conversational style..."
              className="w-full rounded-md border border-white/10 bg-[#0b0c10] px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <div className="space-y-2.5 rounded-md border border-white/[0.08] bg-[#0b0c10] p-3.5">
            <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Behavior & Context
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-3 py-1">
              <div>
                <div className="text-xs font-medium text-zinc-200">Automatic Language Detection</div>
                <div className="text-[11px] text-zinc-500">
                  Switch reply language when speaker changes language
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="ai-cfg-auto-detect"
                checked={form.auto_detect_language}
                onChange={(e) =>
                  setForm((p) => ({ ...p, auto_detect_language: e.target.checked }))
                }
                className="h-4 w-4 rounded border-white/20 bg-zinc-900 accent-emerald-500"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 py-1">
              <div>
                <div className="text-xs font-medium text-zinc-200">Interruption Handling (Barge-In)</div>
                <div className="text-[11px] text-zinc-500">
                  Stop AI audio and cancel generation if human speaks
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="ai-cfg-barge-in"
                checked={form.barge_in_enabled}
                onChange={(e) => setForm((p) => ({ ...p, barge_in_enabled: e.target.checked }))}
                className="h-4 w-4 rounded border-white/20 bg-zinc-900 accent-emerald-500"
              />
            </label>

            <div className="flex items-center justify-between gap-3 pt-1">
              <div>
                <div className="text-xs font-medium text-zinc-200">Context Window (Turns)</div>
                <div className="text-[11px] text-zinc-500">Prior turns included in LLM prompt</div>
              </div>
              <input
                type="number"
                min={1}
                max={30}
                data-testid="ai-cfg-context-turns"
                value={form.context_window_turns}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    context_window_turns: Math.max(1, Math.min(30, Number(e.target.value) || 1))
                  }))
                }
                className="w-16 rounded-md border border-white/10 bg-[#121318] px-2.5 py-1 text-right font-mono text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-3 pt-1">
              <div>
                <div className="text-xs font-medium text-zinc-200">VAD End-of-Speech (ms)</div>
                <div className="text-[11px] text-zinc-500">
                  Silence threshold before triggering STT (200–2000ms)
                </div>
              </div>
              <input
                type="number"
                min={200}
                max={2000}
                step={50}
                data-testid="ai-cfg-vad-ms"
                value={form.vad_silence_ms}
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    vad_silence_ms: Math.max(200, Math.min(2000, Number(e.target.value) || 450))
                  }))
                }
                className="w-20 rounded-md border border-white/10 bg-[#121318] px-2.5 py-1 text-right font-mono text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-white/[0.08] pt-4">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              data-testid="ai-cfg-submit-btn"
              loading={submitting}
              disabled={runtimeUnavailable}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {editingAgent ? "Save Configuration" : "Add AI to Room"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
