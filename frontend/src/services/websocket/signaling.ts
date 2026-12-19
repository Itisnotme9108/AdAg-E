export const SIGNALING_PROTOCOL_VERSION = "1.0" as const;

export interface SignalingEnvelope<T = Record<string, unknown>> {
  protocolVersion: typeof SIGNALING_PROTOCOL_VERSION;
  type: string;
  requestId?: string;
  payload: T;
}

export class SignalingError extends Error {
  public readonly code: string;
  public readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "SignalingError";
    this.code = code;
    this.details = details;
  }
}

interface PendingRequest {
  resolve: (payload: Record<string, unknown>) => void;
  reject: (err: SignalingError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqCounter = 0;

  constructor(
    private readonly onEvent: (type: string, payload: Record<string, unknown>) => void,
    private readonly onClose: (code: number, reason: string) => void
  ) {}

  public get readyState(): number {
    return this.ws?.readyState ?? WebSocket.CLOSED;
  }

  public async connect(url: string, timeoutMs = 10000): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.close();
        reject(new SignalingError("SIGNALING_TIMEOUT", "WebSocket connection timed out"));
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new SignalingError("SIGNALING_ERROR", `Failed to connect to ${url}`));
      };

      ws.onmessage = (evt) => {
        this.handleRawMessage(String(evt.data));
      };

      ws.onclose = (evt) => {
        clearTimeout(timer);
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(
            new SignalingError("SIGNALING_CLOSED", evt.reason || `WebSocket closed (${evt.code})`)
          );
          this.pending.delete(id);
        }
        if (this.ws === ws) {
          this.ws = null;
          if (!settled) {
            settled = true;
            reject(
              new SignalingError(
                "SIGNALING_CLOSED",
                evt.reason || `WebSocket closed (${evt.code})`
              )
            );
          } else {
            this.onClose(evt.code, evt.reason || `code=${evt.code}`);
          }
        }
      };
    });
  }

  private handleRawMessage(raw: string): void {
    let msg: SignalingEnvelope;
    try {
      msg = JSON.parse(raw) as SignalingEnvelope;
    } catch {
      return;
    }

    if (msg.requestId && this.pending.has(msg.requestId)) {
      const req = this.pending.get(msg.requestId)!;
      this.pending.delete(msg.requestId);
      clearTimeout(req.timer);

      if (msg.type === "error") {
        const code = String(msg.payload?.code ?? "MEDIA_ERROR");
        const message = String(msg.payload?.message ?? "Signaling error");
        req.reject(new SignalingError(code, message, msg.payload?.details));
      } else {
        req.resolve(msg.payload ?? {});
      }
      return;
    }

    this.onEvent(msg.type, msg.payload ?? {});
  }

  public async request<T = Record<string, unknown>>(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs = 10000
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new SignalingError("NOT_CONNECTED", "Signaling WebSocket is not open");
    }

    this.reqCounter += 1;
    const requestId = `yv_req_${Date.now()}_${this.reqCounter}`;

    const envelope: SignalingEnvelope = {
      protocolVersion: SIGNALING_PROTOCOL_VERSION,
      type,
      requestId,
      payload
    };

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new SignalingError("REQUEST_TIMEOUT", `Timed out waiting for ${type}`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: (data) => resolve(data as T),
        reject,
        timer
      });

      this.ws!.send(JSON.stringify(envelope));
    });
  }

  public close(code = 1000, reason = "client_leave"): void {
    const ws = this.ws;
    this.ws = null;
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new SignalingError("CLIENT_CLOSED", "Client closed connection"));
      this.pending.delete(id);
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close(code, reason);
    }
  }
}
