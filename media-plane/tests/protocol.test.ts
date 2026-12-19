import { describe, expect, it } from "vitest";
import {
  ClientSignalingMessageSchema,
  PROTOCOL_VERSION
} from "../src/types/protocol.js";

describe("Signaling Protocol v1.0", () => {
  it("accepts valid room.join message", () => {
    const parsed = ClientSignalingMessageSchema.safeParse({
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      type: "room.join",
      payload: {
        roomId: "room-uuid-123",
        token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig"
      }
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects video producer.create (audio-only enforcement)", () => {
    const parsed = ClientSignalingMessageSchema.safeParse({
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2",
      type: "producer.create",
      payload: {
        transportId: "tr-1",
        kind: "video",
        rtpParameters: {}
      }
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects mismatched protocolVersion", () => {
    const parsed = ClientSignalingMessageSchema.safeParse({
      protocolVersion: "2.0",
      type: "ping",
      payload: {}
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts token.refresh and transport.restartIce messages", () => {
    const refresh = ClientSignalingMessageSchema.safeParse({
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-ref",
      type: "token.refresh",
      payload: { token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig" }
    });
    expect(refresh.success).toBe(true);

    const restart = ClientSignalingMessageSchema.safeParse({
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-ice",
      type: "transport.restartIce",
      payload: { transportId: "tr-send-1" }
    });
    expect(restart.success).toBe(true);
  });
});
