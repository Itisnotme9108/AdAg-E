import { ENV } from "../../config/env";
import type {
  AgentConfig,
  AgentProviderCatalog,
  AgentSession,
  AgentTranscript,
  AgentTurnResponse,
  ApiKey,
  ApiKeyCreated,
  BillingOverview,
  BillingPlan,
  ControlHealthV1,
  CreditLedgerEntry,
  OpenApiSpec,
  Participant,
  ParticipantPermissions,
  Project,
  ProjectCredentials,
  ProjectSubscription,
  ProjectUsage,
  ReadyHealth,
  Room,
  RoomBan,
  RoomCreatePayload,
  RoomJoinPayload,
  RoomJoinResponse,
  RoomSession,
  RoomUpdatePayload,
  TokenAuthResponse,
  UsageExportJson,
  User,
  WebhookCreated,
  WebhookDelivery,
  WebhookEndpoint
} from "../../types/api";
import { apiRequest } from "./client";

export const authApi = {
  register(payload: { email: string; name: string; password: string }) {
    return apiRequest<TokenAuthResponse>("/v1/auth/register", {
      method: "POST",
      body: payload,
      suppressUnauthorizedHandler: true
    });
  },
  login(payload: { email: string; password: string }) {
    return apiRequest<TokenAuthResponse>("/v1/auth/login", {
      method: "POST",
      body: payload,
      suppressUnauthorizedHandler: true
    });
  },
  me(token: string) {
    return apiRequest<User>("/v1/auth/me", { token });
  }
};

export const healthApi = {
  async readiness(): Promise<ReadyHealth> {
    const resp = await fetch(`${ENV.apiBaseUrl}/ready`);
    const data = (await resp.json()) as ReadyHealth;
    return data;
  },
  controlHealth(token: string) {
    return apiRequest<ControlHealthV1>("/v1/health", { token });
  },
  openApiSpec() {
    return apiRequest<OpenApiSpec>("/openapi.json");
  }
};

export const projectsApi = {
  list(token: string) {
    return apiRequest<Project[]>("/v1/projects", { token });
  },
  get(token: string, projectId: string) {
    return apiRequest<Project>(`/v1/projects/${projectId}`, { token });
  },
  create(token: string, name: string) {
    return apiRequest<Project>("/v1/projects", {
      method: "POST",
      token,
      body: { name }
    });
  },
  rotateCredentials(token: string, projectId: string) {
    return apiRequest<ProjectCredentials>(`/v1/projects/${projectId}/credentials/rotate`, {
      method: "POST",
      token
    });
  },
  listApiKeys(token: string, projectId: string) {
    return apiRequest<ApiKey[]>(`/v1/projects/${projectId}/api-keys`, { token });
  },
  createApiKey(token: string, projectId: string, name: string) {
    return apiRequest<ApiKeyCreated>(`/v1/projects/${projectId}/api-keys`, {
      method: "POST",
      token,
      body: { name }
    });
  },
  revokeApiKey(token: string, projectId: string, keyId: string) {
    return apiRequest<ApiKey>(`/v1/projects/${projectId}/api-keys/${keyId}`, {
      method: "DELETE",
      token
    });
  },
  getUsage(token: string, projectId: string) {
    return apiRequest<ProjectUsage>(`/v1/projects/${projectId}/usage`, { token });
  },
  listRooms(token: string, projectId: string) {
    return apiRequest<Room[]>(`/v1/projects/${projectId}/rooms`, { token });
  },
  listSessions(token: string, projectId: string) {
    return apiRequest<RoomSession[]>(`/v1/projects/${projectId}/sessions`, { token });
  }
};

export const roomsApi = {
  list(token: string, projectId?: string) {
    const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
    return apiRequest<Room[]>(`/v1/rooms${qs}`, { token });
  },
  get(token: string, roomId: string) {
    return apiRequest<Room>(`/v1/rooms/${roomId}`, { token });
  },
  create(token: string, payload: RoomCreatePayload) {
    return apiRequest<Room>("/v1/rooms", {
      method: "POST",
      token,
      body: payload
    });
  },
  update(token: string, roomId: string, payload: RoomUpdatePayload) {
    return apiRequest<Room>(`/v1/rooms/${roomId}`, {
      method: "PATCH",
      token,
      body: payload
    });
  },
  join(token: string, roomId: string, payload: RoomJoinPayload) {
    return apiRequest<RoomJoinResponse>(`/v1/rooms/${roomId}/join`, {
      method: "POST",
      token,
      body: payload
    });
  },
  mintToken(token: string, roomId: string, payload: RoomJoinPayload) {
    return apiRequest<RoomJoinResponse>(`/v1/rooms/${roomId}/tokens`, {
      method: "POST",
      token,
      body: payload
    });
  },
  leave(token: string, roomId: string, payload: { participant_id?: string; external_user_id?: string }) {
    return apiRequest<Room>(`/v1/rooms/${roomId}/leave`, {
      method: "POST",
      token,
      body: payload
    });
  },
  close(token: string, roomId: string) {
    return apiRequest<Room>(`/v1/rooms/${roomId}/close`, {
      method: "POST",
      token
    });
  },
  listParticipants(token: string, roomId: string, status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return apiRequest<Participant[]>(`/v1/rooms/${roomId}/participants${qs}`, { token });
  },
  kickParticipant(token: string, roomId: string, participantRef: string, reason?: string) {
    return apiRequest<Room>(`/v1/rooms/${roomId}/participants/${encodeURIComponent(participantRef)}/kick`, {
      method: "POST",
      token,
      body: reason ? { reason } : {}
    });
  },
  updateParticipantPermissions(
    token: string,
    roomId: string,
    participantRef: string,
    permissions: ParticipantPermissions
  ) {
    return apiRequest<Participant>(
      `/v1/rooms/${roomId}/participants/${encodeURIComponent(participantRef)}/permissions`,
      {
        method: "PATCH",
        token,
        body: { permissions }
      }
    );
  },
  revokeToken(token: string, roomId: string, tokenId: string, disconnect = true) {
    return apiRequest<{ token_id: string; revoked_at: string; provider_disconnected: boolean }>(
      `/v1/rooms/${roomId}/tokens/${tokenId}/revoke?disconnect=${disconnect}`,
      { method: "POST", token }
    );
  },
  listBans(token: string, roomId: string) {
    return apiRequest<RoomBan[]>(`/v1/rooms/${roomId}/bans`, { token });
  },
  createBan(
    token: string,
    roomId: string,
    payload: { external_user_id: string; reason?: string; ttl_seconds?: number }
  ) {
    return apiRequest<RoomBan>(`/v1/rooms/${roomId}/bans`, {
      method: "POST",
      token,
      body: payload
    });
  },
  revokeBan(token: string, roomId: string, banId: string) {
    return apiRequest<RoomBan>(`/v1/rooms/${roomId}/bans/${banId}`, {
      method: "DELETE",
      token
    });
  }
};

export const billingApi = {
  listPlans(token: string) {
    return apiRequest<BillingPlan[]>("/v1/billing/plans", { token });
  },
  getOverview(token: string, projectId: string) {
    return apiRequest<BillingOverview>(`/v1/projects/${projectId}/billing`, { token });
  },
  changePlan(token: string, projectId: string, planSlug: string, enforceHardLimits?: boolean) {
    return apiRequest<ProjectSubscription>(`/v1/projects/${projectId}/billing/plan`, {
      method: "POST",
      token,
      body: {
        plan_slug: planSlug,
        ...(enforceHardLimits !== undefined ? { enforce_hard_limits: enforceHardLimits } : {})
      }
    });
  },
  adjustCredits(token: string, projectId: string, amountCents: number, description: string) {
    return apiRequest<CreditLedgerEntry>(`/v1/projects/${projectId}/billing/credits`, {
      method: "POST",
      token,
      body: { amount_cents: amountCents, description }
    });
  },
  exportUsageJson(token: string, projectId: string) {
    return apiRequest<UsageExportJson>(`/v1/projects/${projectId}/usage/export?format=json`, {
      token
    });
  },
  exportUsageCsv(token: string, projectId: string) {
    return apiRequest<string>(`/v1/projects/${projectId}/usage/export?format=csv`, { token });
  }
};

export const webhooksApi = {
  list(token: string, projectId: string) {
    return apiRequest<WebhookEndpoint[]>(`/v1/projects/${projectId}/webhooks`, { token });
  },
  create(token: string, projectId: string, payload: { url: string; events: string[] }) {
    return apiRequest<WebhookCreated>(`/v1/projects/${projectId}/webhooks`, {
      method: "POST",
      token,
      body: payload
    });
  },
  update(
    token: string,
    projectId: string,
    webhookId: string,
    payload: { url?: string; events?: string[]; status?: "active" | "disabled" }
  ) {
    return apiRequest<WebhookEndpoint>(`/v1/projects/${projectId}/webhooks/${webhookId}`, {
      method: "PATCH",
      token,
      body: payload
    });
  },
  delete(token: string, projectId: string, webhookId: string) {
    return apiRequest<void>(`/v1/projects/${projectId}/webhooks/${webhookId}`, {
      method: "DELETE",
      token
    });
  },
  listDeliveries(token: string, projectId: string, limit = 50) {
    return apiRequest<WebhookDelivery[]>(
      `/v1/projects/${projectId}/webhooks/deliveries?limit=${limit}`,
      { token }
    );
  },
  redeliver(token: string, projectId: string, deliveryId: string) {
    return apiRequest<WebhookDelivery>(
      `/v1/projects/${projectId}/webhooks/deliveries/${deliveryId}/redeliver`,
      { method: "POST", token }
    );
  }
};

export const agentsApi = {
  listProviders(token: string) {
    return apiRequest<AgentProviderCatalog>("/v1/agents/providers", { token });
  },
  list(
    token: string,
    params?: { project_id?: string; room_id?: string; status?: string }
  ) {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.room_id) qs.set("room_id", params.room_id);
    if (params?.status) qs.set("status", params.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiRequest<AgentSession[]>(`/v1/agents${suffix}`, { token });
  },
  start(token: string, payload: { room_id: string; config: Partial<AgentConfig> }) {
    return apiRequest<AgentSession>("/v1/agents/start", {
      method: "POST",
      token,
      body: payload
    });
  },
  stop(token: string, payload: { agent_id?: string; room_id?: string; reason?: string }) {
    return apiRequest<AgentSession>("/v1/agents/stop", {
      method: "POST",
      token,
      body: payload
    });
  },
  updateConfig(token: string, agentId: string, updates: Partial<AgentConfig>) {
    return apiRequest<AgentSession>(`/v1/agents/${agentId}`, {
      method: "PATCH",
      token,
      body: updates
    });
  },
  getStatus(token: string, agentId: string) {
    return apiRequest<AgentSession & { runtime?: Record<string, unknown> | null }>(
      `/v1/agents/${agentId}/status`,
      { token }
    );
  },
  getTranscripts(token: string, agentId: string) {
    return apiRequest<AgentTranscript[]>(`/v1/agents/${agentId}/transcripts`, { token });
  },
  sendTurn(
    token: string,
    agentId: string,
    payload: { text: string; speaker_id?: string; language?: string }
  ) {
    return apiRequest<AgentTurnResponse>(`/v1/agents/${agentId}/turn`, {
      method: "POST",
      token,
      body: payload
    });
  },
  interrupt(token: string, agentId: string) {
    return apiRequest<{ status: string; barge_in_count: number }>(
      `/v1/agents/${agentId}/interrupt`,
      { method: "POST", token }
    );
  }
};
