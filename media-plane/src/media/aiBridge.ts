import type { types as mediasoupTypes } from "mediasoup";

/**
 * Decoupled AI Media Bridge interface.
 *
 * Allows an external AI agent (STT -> LLM -> TTS) to join a mediasoup audio
 * router via PlainTransport RTP streams without coupling LLM SDKs into the SFU.
 */
export interface AIMediaBridgeSession {
  bridgeId: string;
  roomId: string;
  participantId: string;
  ingestTransport: mediasoupTypes.PlainTransport;
  egressTransport: mediasoupTypes.PlainTransport;
  producer?: mediasoupTypes.Producer;
  consumers: Map<string, mediasoupTypes.Consumer>;
  consumeProducer(
    router: mediasoupTypes.Router,
    producerId: string
  ): Promise<mediasoupTypes.Consumer | null>;
  close(): Promise<void>;
}

export interface AIMediaTapOptions {
  roomId: string;
  participantId: string;
  targetIp: string;
  targetRtpPort: number;
  targetRtcpPort?: number;
  ingestSsrc?: number;
}

export class AIMediaBridge {
  private sessions = new Map<string, AIMediaBridgeSession>();

  /**
   * Prepares decoupled RTP PlainTransports on the router so an external AI
   * worker can consume room audio and publish synthesized TTS audio.
   */
  public async createPlainBridge(
    router: mediasoupTypes.Router,
    listenIp: string,
    announcedIp: string,
    opts: AIMediaTapOptions
  ): Promise<AIMediaBridgeSession> {
    const bridgeId = `${opts.roomId}:${opts.participantId}`;
    const existing = this.sessions.get(bridgeId);
    if (existing) {
      await existing.close();
    }

    const egressTransport = await router.createPlainTransport({
      listenIp: { ip: listenIp, announcedIp },
      rtcpMux: false,
      comedia: false
    });

    await egressTransport.connect({
      ip: opts.targetIp,
      port: opts.targetRtpPort,
      rtcpPort: opts.targetRtcpPort ?? opts.targetRtpPort + 1
    });

    const ingestTransport = await router.createPlainTransport({
      listenIp: { ip: listenIp, announcedIp },
      rtcpMux: true,
      comedia: true
    });

    const ssrc = opts.ingestSsrc ?? 22222222;
    const producer = await ingestTransport.produce({
      kind: "audio",
      rtpParameters: {
        codecs: [
          {
            mimeType: "audio/opus",
            payloadType: 111,
            clockRate: 48000,
            channels: 2,
            parameters: {
              minptime: 10,
              useinbandfec: 1,
              usedtx: 1
            }
          }
        ],
        encodings: [{ ssrc }]
      },
      appData: {
        participantId: opts.participantId,
        aiAgent: true
      }
    });

    const consumers = new Map<string, mediasoupTypes.Consumer>();

    const session: AIMediaBridgeSession = {
      bridgeId,
      roomId: opts.roomId,
      participantId: opts.participantId,
      ingestTransport,
      egressTransport,
      producer,
      consumers,
      consumeProducer: async (r, producerId) => {
        if (consumers.has(producerId) || egressTransport.closed) {
          return consumers.get(producerId) ?? null;
        }
        if (!r.canConsume({ producerId, rtpCapabilities: r.rtpCapabilities })) {
          return null;
        }
        const consumer = await egressTransport.consume({
          producerId,
          rtpCapabilities: r.rtpCapabilities,
          paused: false
        });
        consumers.set(producerId, consumer);
        consumer.on("producerclose", () => {
          consumers.delete(producerId);
        });
        consumer.on("transportclose", () => {
          consumers.delete(producerId);
        });
        return consumer;
      },
      close: async () => {
        for (const c of consumers.values()) {
          if (!c.closed) c.close();
        }
        consumers.clear();
        if (!producer.closed) producer.close();
        if (!ingestTransport.closed) ingestTransport.close();
        if (!egressTransport.closed) egressTransport.close();
        this.sessions.delete(bridgeId);
      }
    };

    this.sessions.set(bridgeId, session);
    return session;
  }

  public getSession(bridgeId: string): AIMediaBridgeSession | undefined {
    return this.sessions.get(bridgeId);
  }

  public getRoomSessions(roomId: string): AIMediaBridgeSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.roomId === roomId);
  }
}
