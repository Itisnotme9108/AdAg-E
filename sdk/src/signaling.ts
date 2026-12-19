import { PROTOCOL_VERSION, YourVoiceError } from "./types.js";

export interface SignalingEnvelope<T = Record<string, unknown>> {
  protocolVersion: typeof PROTOCOL_VERSION;
  type: string;
  requestId?: string;
  payload: T;
}

interface PendingRequest {
  resolve: (payload: Record<string, unknown>) => void;
  reject: (err: YourVoiceError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqCounter = 0;

  constructor(
    private readonly onEvent: (type: string, payload: Record<string, unknown>) => void,
    private readonly onUnexpectedClose: (reason: string) => void
  ) {}

  public async connect(url: string, timeoutMs = 10000): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      const timer = setTimeout(() => {
        ws.close();
        reject(new YourVoiceError("SIGNALING_TIMEOUT", "Signaling connection timed out"));
      }, timeoutMs);

      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new YourVoiceError("SIGNALING_ERROR", `Failed to connect to ${url}`));
      };

      ws.onmessage = (evt) => {
        this.handleRawMessage(String(evt.data));
      };

      ws.onclose = (evt) => {
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(
            new YourVoiceError("SIGNALING_CLOSED", evt.reason || "WebSocket closed")
          );
          this.pending.delete(id);
        }
        if (this.ws === ws) {
          this.ws = null;
          this.onUnexpectedClose(evt.reason || `code=${evt.code}`);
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
        req.reject(new YourVoiceError(code, message, msg.payload?.details));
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
      throw new YourVoiceError("NOT_CONNECTED", "Signaling WebSocket is not open");
    }

    this.reqCounter += 1;
    const requestId = `yv_req_${Date.now()}_${this.reqCounter}`;

    const envelope: SignalingEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      type,
      requestId,
      payload
    };

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new YourVoiceError("REQUEST_TIMEOUT", `Timed out waiting for ${type}`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: (data) => resolve(data as T),
        reject,
        timer
      });

      this.ws!.send(JSON.stringify(envelope));
    });
  }

  public close(): void {
    const ws = this.ws;
    this.ws = null;
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new YourVoiceError("CLIENT_CLOSED", "Client closed connection"));
      this.pending.delete(id);
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close(1000, "client_leave");
    }
  }
}
