import { useQuery } from "@tanstack/react-query";
import { Play, Terminal, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAuth } from "../../app/AuthContext";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ErrorBanner,
  Input,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { ENV } from "../../config/env";
import { healthApi } from "../../services/api/endpoints";
import type { OpenApiOperation } from "../../types/api";

interface EndpointEntry {
  key: string;
  method: string;
  path: string;
  tag: string;
  op: OpenApiOperation;
}

interface RequestHistoryItem {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  ok: boolean;
}

function resolveSchemaExample(
  schema: Record<string, unknown> | undefined,
  schemas: Record<string, Record<string, unknown>> | undefined,
  depth = 0
): unknown {
  if (!schema || depth > 4) return {};
  if (typeof schema.$ref === "string" && schemas) {
    const name = schema.$ref.split("/").pop() ?? "";
    return resolveSchemaExample(schemas[name], schemas, depth + 1);
  }
  if (schema.type === "object" && schema.properties && typeof schema.properties === "object") {
    const out: Record<string, unknown> = {};
    for (const [prop, propSchema] of Object.entries(
      schema.properties as Record<string, Record<string, unknown>>
    )) {
      if (propSchema.default !== undefined) {
        out[prop] = propSchema.default;
      } else if (typeof propSchema.$ref === "string") {
        out[prop] = resolveSchemaExample(propSchema, schemas, depth + 1);
      } else if (propSchema.type === "integer" || propSchema.type === "number") {
        out[prop] = propSchema.minimum ?? 10;
      } else if (propSchema.type === "boolean") {
        out[prop] = true;
      } else if (propSchema.type === "array") {
        out[prop] = [];
      } else {
        out[prop] = "";
      }
    }
    return out;
  }
  return {};
}

export function ApiPlaygroundPage() {
  const { token, selectedProjectId } = useAuth();

  const specQuery = useQuery({
    queryKey: ["openapi-spec"],
    queryFn: () => healthApi.openApiSpec()
  });

  const operations = useMemo<EndpointEntry[]>(() => {
    const spec = specQuery.data;
    if (!spec) return [];
    const list: EndpointEntry[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      // Exclude internal-only routes from standard developer console playground
      if (path.startsWith("/internal") || path === "/metrics") continue;
      for (const [method, op] of Object.entries(methods)) {
        list.push({
          key: `${method.toUpperCase()} ${path}`,
          method: method.toUpperCase(),
          path,
          tag: op.tags?.[0] ?? "general",
          op
        });
      }
    }
    return list;
  }, [specQuery.data]);

  const [selectedKey, setSelectedKey] = useState("");
  const [method, setMethod] = useState("GET");
  const [requestPath, setRequestPath] = useState("/ready");
  const [authMode, setAuthMode] = useState<"bearer" | "api_key" | "none">("bearer");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [customHeadersText, setCustomHeadersText] = useState("{}");
  const [bodyText, setBodyText] = useState("");

  const [sending, setSending] = useState(false);
  const [responseStatus, setResponseStatus] = useState<number | null>(null);
  const [responseDurationMs, setResponseDurationMs] = useState<number | null>(null);
  const [responseBody, setResponseBody] = useState<string>("");
  const [requestError, setRequestError] = useState<string | null>(null);
  const [history, setHistory] = useState<RequestHistoryItem[]>([]);

  useEffect(() => {
    if (!selectedKey && operations.length > 0) {
      const preferred =
        operations.find((o) => o.key === "GET /v1/projects") ?? operations[0];
      selectOperation(preferred);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operations]);

  const selectOperation = (entry: EndpointEntry) => {
    setSelectedKey(entry.key);
    setMethod(entry.method);

    let populatedPath = entry.path;
    if (selectedProjectId && populatedPath.includes("{project_id}")) {
      populatedPath = populatedPath.replace("{project_id}", selectedProjectId);
    }
    setRequestPath(populatedPath);

    const reqSchema = entry.op.requestBody?.content?.["application/json"]?.schema;
    if (reqSchema) {
      const sample = resolveSchemaExample(reqSchema, specQuery.data?.components?.schemas);
      if (
        sample &&
        typeof sample === "object" &&
        "project_id" in sample &&
        selectedProjectId
      ) {
        (sample as Record<string, unknown>).project_id = selectedProjectId;
      }
      setBodyText(JSON.stringify(sample, null, 2));
    } else {
      setBodyText("");
    }
  };

  const handleSend = async () => {
    setSending(true);
    setRequestError(null);
    const fullUrl = requestPath.startsWith("http")
      ? requestPath
      : `${ENV.apiBaseUrl}${requestPath.startsWith("/") ? "" : "/"}${requestPath}`;

    const headers: Record<string, string> = {};
    try {
      const extra = JSON.parse(customHeadersText || "{}") as Record<string, string>;
      for (const [k, v] of Object.entries(extra)) {
        if (k.trim() && v !== undefined) headers[k.trim()] = String(v);
      }
    } catch {
      setRequestError("Custom Headers must be valid JSON object.");
      setSending(false);
      return;
    }

    if (authMode === "bearer" && token) {
      headers.Authorization = `Bearer ${token}`;
    } else if (authMode === "api_key" && apiKeyInput.trim()) {
      headers["X-API-Key"] = apiKeyInput.trim();
    }

    const hasBody = method !== "GET" && method !== "DELETE" && bodyText.trim().length > 0;
    if (hasBody) {
      try {
        JSON.parse(bodyText);
      } catch {
        setRequestError("Request body must be valid JSON.");
        setSending(false);
        return;
      }
      headers["Content-Type"] = "application/json";
    }

    const startedAt = performance.now();
    try {
      const resp = await fetch(fullUrl, {
        method,
        headers,
        body: hasBody ? bodyText : undefined
      });
      const durationMs = Math.round(performance.now() - startedAt);
      const rawText = await resp.text();
      let formatted = rawText;
      try {
        formatted = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        // Keep raw text (e.g., CSV)
      }

      setResponseStatus(resp.status);
      setResponseDurationMs(durationMs);
      setResponseBody(formatted || "(empty response body)");
      setHistory((prev) =>
        [
          {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toLocaleTimeString(),
            method,
            url: requestPath,
            status: resp.status,
            durationMs,
            ok: resp.ok
          },
          ...prev
        ].slice(0, 25)
      );
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : "Network request failed");
    } finally {
      setSending(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="API Playground"
        description="Execute live requests against Control Plane endpoints discovered from /openapi.json."
      />

      {specQuery.error && (
        <div className="mb-4">
          <ErrorBanner
            message={`Failed to load /openapi.json: ${(specQuery.error as Error).message}`}
            onRetry={() => void specQuery.refetch()}
          />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left Operation Catalog */}
        <Card className="lg:col-span-4">
          <CardHeader
            title={`OpenAPI Operations (${operations.length})`}
            description="Select an endpoint to populate path and JSON schema."
          />
          <div className="max-h-[600px] divide-y divide-white/[0.05] overflow-y-auto">
            {operations.map((entry) => (
              <button
                key={entry.key}
                type="button"
                onClick={() => selectOperation(entry)}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-left text-xs transition-colors ${
                  selectedKey === entry.key
                    ? "bg-violet-500/15 text-white"
                    : "text-zinc-300 hover:bg-white/[0.03]"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="w-12 shrink-0 font-mono text-[10px] font-semibold text-violet-300">
                      {entry.method}
                    </span>
                    <span className="truncate font-mono text-[11px]">{entry.path}</span>
                  </div>
                  {entry.op.summary && (
                    <div className="mt-0.5 pl-14 text-[10px] text-zinc-500">
                      {entry.op.summary}
                    </div>
                  )}
                </div>
                <span className="shrink-0 text-[10px] text-zinc-500">{entry.tag}</span>
              </button>
            ))}
          </div>
        </Card>

        {/* Right Request Builder & Response Viewer */}
        <div className="space-y-4 lg:col-span-8">
          <Card className="p-5">
            <div className="space-y-4">
              {requestError && (
                <ErrorBanner message={requestError} onDismiss={() => setRequestError(null)} />
              )}

              <div className="grid gap-3 sm:grid-cols-12">
                <div className="sm:col-span-3">
                  <Select
                    label="Method"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                  >
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                    <option value="PATCH">PATCH</option>
                    <option value="PUT">PUT</option>
                    <option value="DELETE">DELETE</option>
                  </Select>
                </div>
                <div className="sm:col-span-7">
                  <Input
                    label={`Endpoint Path (${ENV.apiBaseUrl})`}
                    value={requestPath}
                    onChange={(e) => setRequestPath(e.target.value)}
                    className="font-mono"
                  />
                </div>
                <div className="flex items-end sm:col-span-2">
                  <Button
                    variant="primary"
                    loading={sending}
                    onClick={() => void handleSend()}
                    className="w-full"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Send
                  </Button>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Select
                  label="Authentication"
                  value={authMode}
                  onChange={(e) =>
                    setAuthMode(e.target.value as "bearer" | "api_key" | "none")
                  }
                >
                  <option value="bearer">Current Developer JWT (Bearer)</option>
                  <option value="api_key">Project API Key (X-API-Key)</option>
                  <option value="none">No Authorization Header</option>
                </Select>
                {authMode === "api_key" ? (
                  <Input
                    label="X-API-Key (in-memory only, never saved)"
                    type="password"
                    placeholder="yvid_live_..."
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                  />
                ) : (
                  <Input
                    label="Extra Headers (JSON)"
                    value={customHeadersText}
                    onChange={(e) => setCustomHeadersText(e.target.value)}
                    className="font-mono"
                  />
                )}
              </div>

              {method !== "GET" && (
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-zinc-300">JSON Request Body</span>
                  <textarea
                    rows={7}
                    value={bodyText}
                    onChange={(e) => setBodyText(e.target.value)}
                    placeholder="{}"
                    className="w-full rounded-md border border-white/10 bg-[#0b0c10] p-3 font-mono text-xs text-zinc-100 focus:border-violet-500 focus:outline-none"
                  />
                </label>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Response"
              action={
                responseStatus !== null ? (
                  <div className="flex items-center gap-2">
                    <Badge
                      tone={
                        responseStatus >= 200 && responseStatus < 300
                          ? "success"
                          : responseStatus >= 400
                            ? "danger"
                            : "warning"
                      }
                    >
                      HTTP {responseStatus}
                    </Badge>
                    <Badge tone="neutral">{responseDurationMs} ms</Badge>
                  </div>
                ) : null
              }
            />
            <div className="p-4">
              {responseBody ? (
                <pre className="max-h-80 overflow-auto rounded-md border border-white/[0.06] bg-[#09090b] p-3 font-mono text-[11px] leading-relaxed text-zinc-200">
                  {responseBody}
                </pre>
              ) : (
                <div className="flex items-center gap-2 py-8 text-xs text-zinc-500">
                  <Terminal className="h-4 w-4" />
                  Select an endpoint and click Send to view live Control Plane output.
                </div>
              )}
            </div>
          </Card>

          {history.length > 0 && (
            <Card>
              <CardHeader
                title="Request History (Current Session)"
                action={
                  <Button size="sm" variant="ghost" onClick={() => setHistory([])}>
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear
                  </Button>
                }
              />
              <div className="divide-y divide-white/[0.05]">
                {history.map((h) => (
                  <div
                    key={h.id}
                    className="flex items-center justify-between px-4 py-2 font-mono text-[11px]"
                  >
                    <div className="flex items-center gap-2.5 truncate">
                      <span className="text-violet-300">{h.method}</span>
                      <span className="truncate text-zinc-300">{h.url}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <span className={h.ok ? "text-emerald-400" : "text-red-400"}>
                        {h.status}
                      </span>
                      <span className="text-zinc-500">{h.durationMs}ms</span>
                      <span className="text-zinc-600">{h.timestamp}</span>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
