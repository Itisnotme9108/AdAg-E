export interface MediaConfig {
  audio: boolean;
  video: boolean;
  screen_share: boolean;
}

export interface ParticipantPermissions {
  can_join: boolean;
  can_publish: boolean;
  can_publish_audio: boolean;
  can_publish_video: boolean;
  can_share_screen: boolean;
  can_subscribe: boolean;
  can_mute_self: boolean;
  can_disconnect_participants: boolean;
  can_manage_room: boolean;
}

export interface CamelParticipantPermissions {
  canJoin: boolean;
  canPublish: boolean;
  canPublishAudio: boolean;
  canPublishVideo: boolean;
  canShareScreen: boolean;
  canSubscribe: boolean;
  canMuteSelf: boolean;
  canDisconnectParticipants: boolean;
  canManageRoom: boolean;
}

export interface User {
  id: string;
  email: string;
  name: string;
  status: string;
  created_at: string;
}

export interface TokenAuthResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  user: User;
}

export interface Project {
  id: string;
  name: string;
  app_id: string;
  status: string;
  created_at: string;
}

export interface ProjectCredentials {
  project_id: string;
  app_id: string;
  app_secret: string;
  note: string;
}

export interface ApiKey {
  id: string;
  project_id: string;
  name: string;
  key_prefix: string;
  status: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ApiKeyCreated extends ApiKey {
  api_key: string;
  note: string;
}

export interface ProjectUsage {
  project_id: string;
  total_duration_seconds: number;
  total_audio_bytes_sent: number;
  total_audio_bytes_received: number;
  record_count: number;
}

export interface Room {
  id: string;
  project_id: string;
  external_name: string | null;
  max_participants: number;
  audio_only: boolean;
  media_config: MediaConfig;
  default_permissions: ParticipantPermissions;
  status: "active" | "closed" | "expired" | "failed" | string;
  provider: string;
  expires_at: string;
  created_at: string;
  closed_at: string | null;
  active_participants: number;
}

export interface RoomCreatePayload {
  project_id?: string;
  external_name?: string | null;
  max_participants: number;
  media_config?: MediaConfig;
  audio_only?: boolean;
  ttl_seconds: number;
  default_permissions: ParticipantPermissions;
}

export interface RoomUpdatePayload {
  external_name?: string | null;
  max_participants?: number;
  media_config?: MediaConfig;
  ttl_seconds?: number;
  default_permissions?: ParticipantPermissions;
}

export interface IceServer {
  urls: string[];
  username?: string | null;
  credential?: string | null;
}

export interface RoomJoinPayload {
  participant_id: string;
  display_name: string;
  participant_type?: "human" | "ai_agent" | "sip";
  permissions?: ParticipantPermissions;
  token_ttl_seconds?: number;
  reconnect?: boolean;
}

export interface RoomJoinResponse {
  room_id: string;
  project_id: string;
  participant_uuid: string;
  external_user_id: string;
  display_name: string;
  token: string;
  token_id: string;
  expires_at: string;
  provider_url: string;
  provider: string;
  simulated: boolean;
  media_config: MediaConfig;
  permissions: ParticipantPermissions;
}

export interface RoomSession {
  id: string;
  project_id: string;
  room_id: string;
  status: "active" | "ended" | "failed" | string;
  peak_participants: number;
  started_at: string;
  ended_at: string | null;
}

export interface Participant {
  id: string;
  project_id: string;
  room_id: string;
  external_user_id: string;
  provider_participant_id?: string | null;
  display_name: string;
  participant_type: string;
  permissions: ParticipantPermissions;
  published_media_types?: string[];
  status: "invited" | "joined" | "left" | string;
  joined_at: string | null;
  left_at: string | null;
  created_at: string;
}

export interface RoomBan {
  id: string;
  project_id: string;
  room_id: string;
  external_user_id: string;
  reason: string | null;
  banned_by: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface WebhookEndpoint {
  id: string;
  project_id: string;
  url: string;
  events: string[];
  status: "active" | "disabled" | string;
  created_at: string;
  updated_at: string;
}

export interface WebhookCreated extends WebhookEndpoint {
  signing_secret: string;
  note: string;
}

export interface WebhookDelivery {
  id: string;
  project_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  status: "pending" | "delivered" | "failed" | "dead" | string;
  attempt_count: number;
  next_attempt_at: string;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
}

export interface BillingPlan {
  id: string;
  slug: string;
  name: string;
  max_concurrent_rooms: number;
  max_participants_per_room: number;
  monthly_audio_minutes_limit: number;
  monthly_ai_minutes_limit: number;
  audio_rate_cents_per_min: number;
  ai_rate_cents_per_min: number;
  included_credits_cents: number;
  is_active: boolean;
}

export interface ProjectSubscription {
  id: string;
  project_id: string;
  plan_slug: string;
  plan_name: string;
  status: string;
  credit_balance_cents: number;
  enforce_hard_limits: boolean;
  max_concurrent_rooms: number;
  max_participants_per_room: number;
  monthly_audio_minutes_limit: number;
  monthly_ai_minutes_limit: number;
  current_period_start: string;
  current_period_end: string;
}

export interface CreditLedgerEntry {
  id: string;
  entry_type: string;
  amount_cents: number;
  balance_after_cents: number;
  reference_id: string | null;
  description: string;
  created_at: string;
}

export interface BillingOverview {
  subscription: ProjectSubscription;
  period_usage: {
    audio_seconds: number;
    audio_minutes: number;
    ai_seconds: number;
    ai_minutes: number;
  };
  recent_ledger: CreditLedgerEntry[];
}

export interface UsageExportLineItem {
  item_type: "rtc_audio" | "ai_agent" | string;
  record_id: string;
  room_id: string;
  participant_id: string;
  duration_seconds: number;
  billable_minutes: number;
  unit_rate_cents: number;
  amount_cents: number;
  audio_bytes_sent: number;
  audio_bytes_received: number;
  recorded_at: string;
}

export interface UsageExportJson {
  project_id: string;
  project_name: string;
  plan_slug: string;
  credit_balance_cents: number;
  summary: {
    line_item_count: number;
    rtc_audio_cents: number;
    ai_agent_cents: number;
    total_amount_cents: number;
  };
  line_items: UsageExportLineItem[];
}

export interface MediaProviderHealth {
  provider: string;
  configured: boolean;
  ok: boolean;
  simulated: boolean;
  latency_ms?: number | null;
  active_room_count?: number | null;
  detail?: string | null;
}

export interface ReadyHealth {
  status: "ready" | "not_ready" | string;
  postgres: { ok: boolean };
  redis: { ok: boolean };
  media_provider?: MediaProviderHealth;
}

export interface ControlHealthV1 {
  status: "ok" | "degraded" | string;
  postgres: { ok: boolean };
  redis: { ok: boolean };
  database_counts: {
    active_rooms: number | null;
    joined_participants: number | null;
  };
  media_provider: MediaProviderHealth;
}

export interface OpenApiOperation {
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: Array<{
    name: string;
    in: "path" | "query" | "header" | "cookie";
    required?: boolean;
    schema?: Record<string, unknown>;
  }>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
  responses?: Record<string, unknown>;
}

export interface OpenApiSpec {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
  };
}

// --- AI Voice Agents ---

export type AgentLifecycleState =
  | "connecting"
  | "connected"
  | "listening"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "disconnected"
  | "failed";

export interface AgentConfig {
  display_name: string;
  language: string;
  auto_detect_language: boolean;
  voice: string | null;
  system_prompt: string;
  stt_provider: string;
  llm_provider: string;
  tts_provider: string;
  model?: string | null;
  barge_in_enabled?: boolean;
  context_window_turns?: number;
  vad_silence_ms?: number;
  tools: string[];
  idle_timeout_seconds: number;
}

export interface AgentSession {
  id: string;
  project_id: string;
  room_id: string;
  participant_id: string;
  status: string;
  runtime_state?: AgentLifecycleState | string | null;
  config: Partial<AgentConfig> & Record<string, unknown>;
  stt_seconds: number;
  llm_prompt_tokens: number;
  llm_completion_tokens: number;
  tts_characters: number;
  turn_count: number;
  avg_turn_latency_ms: number;
  error_message: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface AgentTranscript {
  id: string;
  agent_session_id: string;
  speaker_type: "human" | "agent" | string;
  speaker_id: string;
  language: string;
  text: string;
  latency_ms: number | null;
  created_at: string;
}

export interface AgentTurnResponse {
  agent_id: string;
  language: string;
  voice: string;
  user_text: string;
  agent_reply: string;
  synthesized_frames: number;
  cancelled?: boolean;
  reason?: string;
  latency_ms?: {
    vad_wait_ms?: number;
    stt_final_ms: number;
    llm_first_token_ms: number;
    tts_first_audio_ms: number;
    first_opus_packet_ms?: number;
    first_packet_sent_ms?: number;
    total_turn_ms: number;
    p50_first_audio_ms?: number | null;
    p95_first_audio_ms?: number | null;
    max_first_audio_ms?: number | null;
    p50_total_ms?: number | null;
    p95_total_ms?: number | null;
    max_total_ms?: number | null;
    timestamps?: Record<string, string>;
  };
  usage?: {
    stt_seconds: number;
    llm_prompt_tokens: number;
    llm_completion_tokens: number;
    tts_characters: number;
    turn_count?: number;
  };
}

export interface ProviderModelOption {
  id: string;
  label: string;
}

export interface ProviderVoiceOption {
  id: string;
  label: string;
  language?: string;
}

export interface AgentProviderCatalog {
  ai_runtime_reachable: boolean;
  provider_mode: string;
  llm_providers: Array<{
    id: string;
    label: string;
    configured: boolean;
    models: ProviderModelOption[];
    default_model?: string;
  }>;
  stt_providers: Array<{
    id: string;
    label: string;
    configured: boolean;
    languages: string[];
  }>;
  tts_providers: Array<{
    id: string;
    label: string;
    configured: boolean;
    supported_languages?: string[];
    voices: ProviderVoiceOption[];
  }>;
  languages: Array<{ code: string; bcp47?: string; label: string }>;
  defaults: {
    llm_provider: string;
    model: string;
    stt_provider: string;
    tts_provider: string;
    voice: string;
    language: string;
    vad_silence_ms?: number;
  } | null;
  detail?: string;
}

export interface AgentRuntimeStateEvent {
  agent_id: string;
  room_id: string;
  participant_id: string;
  display_name: string;
  state: AgentLifecycleState | string;
  language: string;
  voice?: string | null;
  llm_provider?: string;
  stt_provider?: string;
  tts_provider?: string;
  model?: string | null;
  bridge_attached?: boolean;
  barge_in_enabled?: boolean;
  barge_in_count?: number;
  turn_count?: number;
  avg_turn_latency_ms?: number | null;
  p50_latency_ms?: number | null;
  p95_latency_ms?: number | null;
  max_latency_ms?: number | null;
  last_turn_latency?: {
    vad_wait_ms?: number;
    stt_final_ms: number;
    llm_first_token_ms: number;
    tts_first_audio_ms: number;
    first_opus_packet_ms?: number;
    first_packet_sent_ms?: number;
    total_turn_ms: number;
  } | null;
  received_rtp_packets?: number;
  sent_rtp_packets?: number;
  input_rms?: number;
  output_rms?: number;
  error_message?: string | null;
  timestamp: string;
}

export interface AgentLiveTranscriptEvent {
  agent_id: string;
  participant_id: string;
  speaker_type: "human" | "agent" | string;
  speaker_id: string;
  display_name?: string;
  language: string;
  text: string;
  latency_ms?: number | null;
  timestamp: string;
}

export interface AgentUsageEvent {
  agent_id: string;
  participant_id: string;
  latency_ms: {
    vad_wait_ms?: number;
    stt_final_ms: number;
    llm_first_token_ms: number;
    tts_first_audio_ms: number;
    first_opus_packet_ms?: number;
    first_packet_sent_ms?: number;
    total_turn_ms: number;
    p50_first_audio_ms?: number | null;
    p95_first_audio_ms?: number | null;
    max_first_audio_ms?: number | null;
    p50_total_ms?: number | null;
    p95_total_ms?: number | null;
    max_total_ms?: number | null;
    timestamps?: Record<string, string>;
  };
  usage: {
    stt_seconds: number;
    llm_prompt_tokens: number;
    llm_completion_tokens: number;
    tts_characters: number;
    turn_count: number;
    model_used?: string | null;
  };
  timestamp: string;
}
