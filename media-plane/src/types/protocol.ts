import { z } from "zod";

export const PROTOCOL_VERSION = "1.0" as const;

export const ParticipantPermissionsSchema = z.object({
  join: z.boolean(),
  publishAudio: z.boolean(),
  subscribeAudio: z.boolean(),
  muteSelf: z.boolean(),
  disconnectParticipant: z.boolean()
});

export type ParticipantPermissions = z.infer<typeof ParticipantPermissionsSchema>;

const BaseEnvelopeSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: z.string().min(1).max(128).optional()
});

export const RoomJoinMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("room.join"),
  payload: z.object({
    roomId: z.string().min(1).max(128),
    token: z.string().min(10).max(4096)
  })
});

export const RoomLeaveMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("room.leave"),
  payload: z.object({
    reason: z.string().max(256).optional()
  }).default({})
});

export const TransportCreateMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("transport.create"),
  payload: z.object({
    direction: z.enum(["send", "recv"])
  })
});

export const TransportConnectMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("transport.connect"),
  payload: z.object({
    transportId: z.string().min(1),
    dtlsParameters: z.record(z.unknown())
  })
});

export const ProducerCreateMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("producer.create"),
  payload: z.object({
    transportId: z.string().min(1),
    kind: z.literal("audio"),
    rtpParameters: z.record(z.unknown()),
    appData: z.record(z.unknown()).optional()
  })
});

export const ConsumerCreateMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("consumer.create"),
  payload: z.object({
    transportId: z.string().min(1),
    producerId: z.string().min(1),
    rtpCapabilities: z.record(z.unknown())
  })
});

export const ConsumerResumeMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("consumer.resume"),
  payload: z.object({
    consumerId: z.string().min(1)
  })
});

export const ParticipantMutedMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("participant.muted"),
  payload: z.object({
    producerId: z.string().min(1).optional()
  }).default({})
});

export const ParticipantUnmutedMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("participant.unmuted"),
  payload: z.object({
    producerId: z.string().min(1).optional()
  }).default({})
});

export const ParticipantDisconnectMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("participant.disconnect"),
  payload: z.object({
    targetParticipantId: z.string().min(1),
    reason: z.string().max(256).optional()
  })
});

export const PingMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("ping"),
  payload: z.object({}).default({})
});

export const TokenRefreshMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("token.refresh"),
  payload: z.object({
    token: z.string().min(10).max(4096)
  })
});

export const TransportRestartIceMessageSchema = BaseEnvelopeSchema.extend({
  type: z.literal("transport.restartIce"),
  payload: z.object({
    transportId: z.string().min(1)
  })
});

export const ClientSignalingMessageSchema = z.discriminatedUnion("type", [
  RoomJoinMessageSchema,
  RoomLeaveMessageSchema,
  TransportCreateMessageSchema,
  TransportConnectMessageSchema,
  TransportRestartIceMessageSchema,
  ProducerCreateMessageSchema,
  ConsumerCreateMessageSchema,
  ConsumerResumeMessageSchema,
  ParticipantMutedMessageSchema,
  ParticipantUnmutedMessageSchema,
  ParticipantDisconnectMessageSchema,
  PingMessageSchema,
  TokenRefreshMessageSchema
]);

export type ClientSignalingMessage = z.infer<typeof ClientSignalingMessageSchema>;

export interface ServerSignalingEnvelope<T = unknown> {
  protocolVersion: typeof PROTOCOL_VERSION;
  type: string;
  requestId?: string;
  payload: T;
}

export function makeServerEvent<T>(
  type: string,
  payload: T,
  requestId?: string
): ServerSignalingEnvelope<T> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    type,
    ...(requestId ? { requestId } : {}),
    payload
  };
}
