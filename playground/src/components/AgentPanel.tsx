import { useCallback, useEffect, useState } from "react";

interface AgentSession {
  id: string;
  project_id: string;
  room_id: string;
  participant_id: string;
  status: string;
  config: Record<string, unknown>;
  stt_seconds: number;
  llm_prompt_tokens: number;
  llm_completion_tokens: number;
  tts_characters: number;
  turn_count: number;
  avg_turn_latency_ms: number;
  error_message: string | null;
}

interface AgentTranscript {
  id: string;
  speaker_type: string;
  speaker_id: string;
  language: string;
  text: string;
  latency_ms: number | null;
  created_at: string;
}

interface AgentPanelProps {
  controlApiUrl: string;
  authToken: string;
  roomId: string;
}

const LANGUAGES = [
  { code: "en", label: "English (en)" },
  { code: "es", label: "Español (es)" },
  { code: "hi", label: "हिन्दी (hi)" },
  { code: "fr", label: "Français (fr)" },
  { code: "de", label: "Deutsch (de)" },
  { code: "ja", label: "日本語 (ja)" }
];

export function AgentPanel({ controlApiUrl, authToken, roomId }: AgentPanelProps) {
  const [displayName, setDisplayName] = useState("YourVideo AI Agent");
  const [language, setLanguage] = useState("en");
  const [autoDetect, setAutoDetect] = useState(true);
  const [systemPrompt, setSystemPrompt] = useState(
    "You are a helpful, concise multilingual voice assistant."
  );
  const [agent, setAgent] = useState<AgentSession | null>(null);
  const [transcripts, setTranscripts] = useState<AgentTranscript[]>([]);
  const [turnText, setTurnText] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const fetchTranscripts = useCallback(
    async (agentId: string) => {
      if (!authToken) return;
      try {
        const res = await fetch(`${controlApiUrl}/v1/agents/${agentId}/transcripts`, {
          headers: { Authorization: `Bearer ${authToken}` }
        });
        if (res.ok) {
          setTranscripts((await res.json()) as AgentTranscript[]);
        }
      } catch {
        // ignore transient polling error
      }
    },
    [authToken, controlApiUrl]
  );

  const refreshActiveAgent = useCallback(async () => {
    if (!authToken || !roomId) return;
    try {
      const res = await fetch(
        `${controlApiUrl}/v1/agents?room_id=${encodeURIComponent(roomId)}`,
        { headers: { Authorization: `Bearer ${authToken}` } }
      );
      if (res.ok) {
        const list = (await res.json()) as AgentSession[];
        const active = list.find((a) => a.status === "starting" || a.status === "active");
        const chosen = active ?? list[0] ?? null;
        setAgent(chosen);
        if (chosen) {
          await fetchTranscripts(chosen.id);
        }
      }
    } catch {
      // ignore polling error
    }
  }, [authToken, controlApiUrl, fetchTranscripts, roomId]);

  useEffect(() => {
    if (!agent || (agent.status !== "starting" && agent.status !== "active")) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshActiveAgent();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [agent, refreshActiveAgent]);

  const handleStartAgent = async () => {
    if (!authToken || !roomId) {
      setStatusMsg("Authenticate and create a room first.");
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${controlApiUrl}/v1/agents/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          room_id: roomId,
          config: {
            display_name: displayName,
            language,
            auto_detect_language: autoDetect,
            system_prompt: systemPrompt,
            tools: ["book_appointment"]
          }
        })
      });
      if (!res.ok) {
        throw new Error(await res.text());
      }
      const created = (await res.json()) as AgentSession;
      setAgent(created);
      setTranscripts([]);
      setStatusMsg(`AI agent started (${created.id.slice(0, 8)}...)`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Failed to start agent");
    } finally {
      setBusy(false);
    }
  };

  const handleStopAgent = async () => {
    if (!authToken || !agent) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${controlApiUrl}/v1/agents/stop`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({ agent_id: agent.id, reason: "playground_stop" })
      });
      if (!res.ok) {
        throw new Error(await res.text());
      }
      setAgent((await res.json()) as AgentSession);
      setStatusMsg("AI agent stopped.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Failed to stop agent");
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateConfig = async (nextLang: string) => {
    setLanguage(nextLang);
    if (!authToken || !agent || (agent.status !== "active" && agent.status !== "starting")) {
      return;
    }
    try {
      const res = await fetch(`${controlApiUrl}/v1/agents/${agent.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          language: nextLang,
          auto_detect_language: autoDetect,
          system_prompt: systemPrompt
        })
      });
      if (res.ok) {
        setAgent((await res.json()) as AgentSession);
        setStatusMsg(`Updated agent language to ${nextLang}`);
      }
    } catch {
      // ignore
    }
  };

  const handleSendTurn = async () => {
    if (!authToken || !agent || !turnText.trim()) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`${controlApiUrl}/v1/agents/${agent.id}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          text: turnText.trim(),
          speaker_id: "playground_user",
          language: autoDetect ? null : language
        })
      });
      if (!res.ok) {
        throw new Error(await res.text());
      }
      setTurnText("");
      await refreshActiveAgent();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Turn failed");
    } finally {
      setBusy(false);
    }
  };

  const isRunning = agent?.status === "starting" || agent?.status === "active";

  return (
    <section
      data-testid="ai-agent-panel"
      className="rounded-xl border border-slate-800 bg-slate-900/60 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div>
          <h2 className="text-base font-semibold text-white">
            Conversational AI Voice Agent
          </h2>
          <p className="text-xs text-slate-400">
            Multilingual VAD → STT → LLM (+tools) → TTS AI participant (isolated runtime; LiveKit adapter target)
          </p>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
            isRunning
              ? "bg-emerald-500/20 text-emerald-300"
              : "bg-slate-800 text-slate-300"
          }`}
        >
          {agent ? `Agent: ${agent.status}` : "Idle"}
        </span>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-slate-300">
          Agent Display Name
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
          />
        </label>

        <label className="text-xs text-slate-300">
          Language
          <select
            value={language}
            onChange={(e) => void handleUpdateConfig(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
          >
            {LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="mt-3 block text-xs text-slate-300">
        System Prompt
        <textarea
          rows={2}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
        />
      </label>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={autoDetect}
            onChange={(e) => setAutoDetect(e.target.checked)}
            className="rounded border-slate-600 bg-slate-950"
          />
          Auto-detect & switch language mid-conversation
        </label>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy || isRunning || !roomId || !authToken}
            onClick={handleStartAgent}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            Start AI Agent
          </button>
          <button
            type="button"
            disabled={busy || !isRunning}
            onClick={handleStopAgent}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-40"
          >
            Stop Agent
          </button>
        </div>
      </div>

      {isRunning && (
        <div className="mt-4 flex gap-2">
          <input
            type="text"
            value={turnText}
            onChange={(e) => setTurnText(e.target.value)}
            placeholder="Send a multilingual turn (e.g. 'Hola, quiero book_appointment para mañana a las 10')"
            className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
          />
          <button
            type="button"
            disabled={busy || !turnText.trim()}
            onClick={handleSendTurn}
            className="rounded-lg border border-indigo-500/40 bg-indigo-500/20 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-500/30 disabled:opacity-40"
          >
            Send Turn
          </button>
        </div>
      )}

      {agent && (
        <div className="mt-3 flex flex-wrap gap-4 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 font-mono text-[11px] text-slate-300">
          <span>Turns: {agent.turn_count}</span>
          <span>Avg Latency: {agent.avg_turn_latency_ms}ms</span>
          <span>STT: {agent.stt_seconds}s</span>
          <span>TTS Chars: {agent.tts_characters}</span>
        </div>
      )}

      {transcripts.length > 0 && (
        <div className="mt-3 max-h-44 space-y-1.5 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 text-xs">
          {transcripts.map((t) => (
            <div key={t.id} className="flex items-start gap-2">
              <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                {t.speaker_type} · {t.language}
              </span>
              <span className="text-slate-200">{t.text}</span>
            </div>
          ))}
        </div>
      )}

      {statusMsg && (
        <p className="mt-2 text-xs text-amber-300">{statusMsg}</p>
      )}
    </section>
  );
}
