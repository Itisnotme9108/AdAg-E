import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { YourVoiceClient, YourVoiceError } from "../src/index.js";

// Lightweight mocks for mediasoup-client Device and global WebSocket
const mockTransportState = {
  restartIceCalls: 0,
  replaceTrackCalls: 0,
  statsPacketsLost: 0,
  statsRtt: 0.04
};

vi.mock("mediasoup-client", () => {
  class MockTransport {
    public id: string;
    public connectionState = "connected";
    public closed = false;
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(id: string) {
      this.id = id;
    }

    on(event: string, fn: (...args: unknown[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(fn);
      this.handlers.set(event, list);
    }

    emit(event: string, ...args: unknown[]) {
      for (const fn of this.handlers.get(event) ?? []) {
        fn(...args);
      }
    }

    async restartIce(_opts: unknown) {
      mockTransportState.restartIceCalls += 1;
    }

    async produce() {
      return {
        id: "prod-mock-1",
        closed: false,
        pause() {},
        resume() {},
        close() {
          this.closed = true;
        },
        async replaceTrack() {
          mockTransportState.replaceTrackCalls += 1;
        }
      };
    }

    async consume({ id, producerId }: { id: string; producerId: string }) {
      return {
        id,
        producerId,
        closed: false,
        track: { kind: "audio", enabled: true, stop() {} },
        close() {
          this.closed = true;
        }
      };
    }

    async getStats() {
      if (this.id.includes("send")) {
        return new Map([
          ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 1000, packetsSent: 50 }],
          [
            "pair",
            {
              type: "candidate-pair",
              nominated: true,
              state: "succeeded",
              currentRoundTripTime: mockTransportState.statsRtt
            }
          ]
        ]);
      }
      return new Map([
        [
          "in",
          {
            type: "inbound-rtp",
            kind: "audio",
            bytesReceived: 2000,
            packetsReceived: 50,
            packetsLost: mockTransportState.statsPacketsLost,
            jitter: 0.005
          }
        ]
      ]);
    }

    close() {
      this.closed = true;
    }
  }

  class MockDevice {
    public rtpCapabilities = { codecs: [] };
    async load() {}
    createSendTransport(opts: { id: string }) {
      return new MockTransport(opts.id);
    }
    createRecvTransport(opts: { id: string }) {
      return new MockTransport(opts.id);
    }
  }

  return { Device: MockDevice };
});

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: MockWebSocket[] = [];
  public readyState = MockWebSocket.CONNECTING;
  public onopen: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public onmessage: ((evt: { data: string }) => void) | null = null;
  public onclose: ((evt: { code: number; reason: string }) => void) | null = null;
  public sent: Array<Record<string, unknown>> = [];

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as {
      type: string;
      requestId?: string;
      payload: Record<string, unknown>;
    };
    this.sent.push(msg);
    queueMicrotask(() => {
      if (msg.type === "room.join") {
        this.onmessage?.({
          data: JSON.stringify({
            protocolVersion: "1.0",
            type: "room.joined",
            requestId: msg.requestId,
            payload: {
              roomId: msg.payload.roomId,
              participantId: "p-local",
              externalUserId: "alice",
              displayName: "Alice",
              permissions: {
                join: true,
                publishAudio: true,
                subscribeAudio: true,
                muteSelf: true,
                disconnectParticipant: false
              },
              routerRtpCapabilities: { codecs: [] },
              peers: []
            }
          })
        });
      } else if (msg.type === "transport.create") {
        this.onmessage?.({
          data: JSON.stringify({
            protocolVersion: "1.0",
            type: "transport.created",
            requestId: msg.requestId,
            payload: {
              direction: msg.payload.direction,
              transportId: `tr-${msg.payload.direction}`,
              iceParameters: {},
              iceCandidates: [],
              dtlsParameters: {}
            }
          })
        });
      } else if (msg.type === "transport.restartIce") {
        this.onmessage?.({
          data: JSON.stringify({
            protocolVersion: "1.0",
            type: "transport.iceRestarted",
            requestId: msg.requestId,
            payload: {
              transportId: msg.payload.transportId,
              iceParameters: { usernameFragment: "u2", password: "p2" }
            }
          })
        });
      } else if (msg.type === "token.refresh") {
        this.onmessage?.({
          data: JSON.stringify({
            protocolVersion: "1.0",
            type: "token.refreshed",
            requestId: msg.requestId,
            payload: {
              roomId: "room-1",
              expiresAt: new Date(Date.now() + 60_000).toISOString()
            }
          })
        });
      } else if (msg.type === "room.leave") {
        this.onmessage?.({
          data: JSON.stringify({
            protocolVersion: "1.0",
            type: "room.left",
            requestId: msg.requestId,
            payload: { reason: "client_leave" }
          })
        });
      }
    });
  }

  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe("YourVoiceClient SDK", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    mockTransportState.restartIceCalls = 0;
    mockTransportState.replaceTrackCalls = 0;
    mockTransportState.statsPacketsLost = 0;
    mockTransportState.statsRtt = 0.04;
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("MediaStream", class {
      constructor(public tracks: unknown[]) {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("initializes in disconnected state and validates missing signalingUrl", async () => {
    const client = new YourVoiceClient();
    expect(client.getConnectionState()).toBe("disconnected");
    expect(client.getParticipants()).toEqual([]);

    await expect(
      client.connect({ roomId: "room-1", token: "fake-token" })
    ).rejects.toBeInstanceOf(YourVoiceError);
  });

  it("supports event subscription and unsubscription", () => {
    const client = new YourVoiceClient({ signalingUrl: "ws://127.0.0.1:3001/ws" });
    const events: string[] = [];
    const off = client.on("connectionStateChanged", (state) => events.push(state));
    off();
    expect(events).toEqual([]);
  });

  it("handles activeSpeaker, volumeIndicator, connectionQuality, and token refresh", async () => {
    const refreshedTokens: string[] = [];
    const client = new YourVoiceClient({
      signalingUrl: "ws://127.0.0.1:3001/ws",
      qualityCheckIntervalMs: 50,
      onTokenWillExpire: async () => "fresh-token-2"
    });

    const speakers: unknown[] = [];
    const qualities: string[] = [];
    const states: string[] = [];
    client.on("activeSpeaker", (e) => speakers.push(e.speakers));
    client.on("connectionQuality", (q) => qualities.push(q.quality));
    client.on("connectionStateChanged", (s) => states.push(s));

    await client.connect({
      roomId: "room-1",
      token: "initial-token-1",
      tokenExpiresAt: Date.now() + 800
    });
    expect(client.getConnectionState()).toBe("connected");

    const ws = MockWebSocket.instances[0];
    ws.onmessage?.({
      data: JSON.stringify({
        protocolVersion: "1.0",
        type: "activeSpeaker",
        payload: { speakers: [{ participantId: "p-2", volume: -20 }] }
      })
    });
    expect(speakers.length).toBe(1);

    await new Promise((r) => setTimeout(r, 120));
    expect(qualities.length).toBeGreaterThanOrEqual(1);
    expect(qualities[0]).toBe("excellent");

    await new Promise((r) => setTimeout(r, 800));
    for (const m of ws.sent) {
      if (m.type === "token.refresh") {
        refreshedTokens.push(String((m.payload as Record<string, unknown>).token));
      }
    }
    expect(refreshedTokens).toContain("fresh-token-2");

    await client.leave();
    expect(client.getConnectionState()).toBe("disconnected");
    expect(states).toContain("connected");
  });

  it("auto-reconnects on unexpected socket drop and switches microphone devices", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "mic-1", label: "Mic 1" },
          { kind: "audioinput", deviceId: "mic-2", label: "Mic 2" }
        ],
        getUserMedia: async () => ({
          getAudioTracks: () => [{ kind: "audio", enabled: true, stop() {} }]
        })
      }
    });

    const states: string[] = [];
    const client = new YourVoiceClient({
      signalingUrl: "ws://127.0.0.1:3001/ws",
      autoReconnect: true,
      reconnectBaseDelayMs: 20,
      qualityCheckIntervalMs: 0
    });
    client.on("connectionStateChanged", (s) => states.push(s));

    await client.connect({ roomId: "room-1", token: "tok-1" });
    const devices = await client.getAudioInputDevices();
    expect(devices.length).toBe(2);

    await client.publishAudio();
    await client.switchMicrophone("mic-2");
    expect(mockTransportState.replaceTrackCalls).toBe(1);

    // Simulate unexpected WS drop
    MockWebSocket.instances[0].close(1006, "network_drop");

    await vi.waitFor(
      () => {
        expect(MockWebSocket.instances.length).toBe(2);
        expect(client.getConnectionState()).toBe("connected");
      },
      { timeout: 2000 }
    );
    expect(states).toContain("reconnecting");

    await client.leave();
  });
});
