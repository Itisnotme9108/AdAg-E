import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Ban,
  Mic,
  RefreshCw,
  ShieldOff,
  Sparkles,
  UserMinus,
  UserPlus,
  XCircle
} from "lucide-react";
import { useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../../app/AuthContext";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Input,
  PageHeader,
  Select
} from "../../components/ui/Primitives";
import { ApiError } from "../../services/api/client";
import { roomsApi } from "../../services/api/endpoints";
import type { RoomJoinResponse } from "../../types/api";
import {
  encodeInviteCode,
  formatDateTime,
  generateParticipantId,
  getTokenIdentity,
  parseJwtClaims
} from "../../utils/format";

function nextParticipantLabel(index: number): string {
  if (index >= 0 && index < 26) {
    return `Participant ${String.fromCharCode(65 + index)}`;
  }
  return `Participant ${index + 1}`;
}

export function RoomDetailPage() {
  const { roomId = "" } = useParams();
  const { token } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [mintMode, setMintMode] = useState<"new" | "refresh">("new");
  const [mintCount, setMintCount] = useState(0);
  const [participantId, setParticipantId] = useState(() => generateParticipantId("peer"));
  const [displayName, setDisplayName] = useState("Participant A");
  const [participantType, setParticipantType] = useState<"human" | "ai_agent" | "sip">("human");
  const [tokenTtl, setTokenTtl] = useState(900);
  const [mintedJoin, setMintedJoin] = useState<RoomJoinResponse | null>(null);
  const [issuedHistory, setIssuedHistory] = useState<RoomJoinResponse[]>([]);

  const [banUserId, setBanUserId] = useState("");
  const [banReason, setBanReason] = useState("");
  const [banTtl, setBanTtl] = useState("");

  const [editName, setEditName] = useState("");
  const [editMaxP, setEditMaxP] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const roomQuery = useQuery({
    queryKey: ["room", roomId],
    queryFn: () => roomsApi.get(token!, roomId),
    enabled: Boolean(token && roomId),
    refetchInterval: 5000
  });

  const participantsQuery = useQuery({
    queryKey: ["room-participants", roomId],
    queryFn: () => roomsApi.listParticipants(token!, roomId),
    enabled: Boolean(token && roomId),
    refetchInterval: 5000
  });

  const bansQuery = useQuery({
    queryKey: ["room-bans", roomId],
    queryFn: () => roomsApi.listBans(token!, roomId),
    enabled: Boolean(token && roomId)
  });

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["room", roomId] });
    void queryClient.invalidateQueries({ queryKey: ["room-participants", roomId] });
    void queryClient.invalidateQueries({ queryKey: ["room-bans", roomId] });
  };

  const joinMutation = useMutation({
    mutationFn: () => {
      const clampedTtl = Math.min(3600, Math.max(60, Number(tokenTtl) || 900));
      const payload = {
        participant_id: participantId.trim(),
        display_name: displayName.trim(),
        participant_type: participantType,
        token_ttl_seconds: clampedTtl
      };
      return mintMode === "refresh"
        ? roomsApi.mintToken(token!, roomId, payload)
        : roomsApi.join(token!, roomId, { ...payload, reconnect: false });
    },
    onSuccess: (res) => {
      setActionError(null);
      setMintedJoin(res);
      setIssuedHistory((prev) => [
        res,
        ...prev.filter((item) => item.external_user_id !== res.external_user_id)
      ]);
      if (mintMode === "new") {
        const nextIdx = mintCount + 1;
        setMintCount(nextIdx);
        setParticipantId(generateParticipantId("peer"));
        setDisplayName(nextParticipantLabel(nextIdx));
        setActionSuccess(
          `Minted independent token for ${res.display_name} (${res.external_user_id}). Next participant ID rotated automatically so existing users are never disconnected.`
        );
      } else {
        setActionSuccess(
          `Refreshed token for existing participant ${res.display_name} (${res.external_user_id}). Other participants remain connected.`
        );
      }
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to mint room token");
    }
  });

  const closeMutation = useMutation({
    mutationFn: () => roomsApi.close(token!, roomId),
    onSuccess: () => {
      setActionError(null);
      setActionSuccess("Room closed and active tokens revoked.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to close room");
    }
  });

  const updateMutation = useMutation({
    mutationFn: () =>
      roomsApi.update(token!, roomId, {
        ...(editName.trim() ? { external_name: editName.trim() } : {}),
        ...(editMaxP ? { max_participants: Number(editMaxP) } : {})
      }),
    onSuccess: () => {
      setActionError(null);
      setEditName("");
      setEditMaxP("");
      setActionSuccess("Room configuration updated.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to update room");
    }
  });

  const kickMutation = useMutation({
    mutationFn: (pid: string) => roomsApi.kickParticipant(token!, roomId, pid, "kicked_from_console"),
    onSuccess: () => {
      setActionError(null);
      setActionSuccess("Participant disconnected from room.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to kick participant");
    }
  });

  const leaveMutation = useMutation({
    mutationFn: (pid: string) => roomsApi.leave(token!, roomId, { participant_id: pid }),
    onSuccess: () => {
      setActionError(null);
      setActionSuccess("Marked participant as left.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to mark participant left");
    }
  });

  const banMutation = useMutation({
    mutationFn: () =>
      roomsApi.createBan(token!, roomId, {
        external_user_id: banUserId.trim(),
        reason: banReason.trim() || undefined,
        ttl_seconds: banTtl ? Number(banTtl) : undefined
      }),
    onSuccess: () => {
      setActionError(null);
      setBanUserId("");
      setBanReason("");
      setBanTtl("");
      setActionSuccess("Participant ban added.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to ban participant");
    }
  });

  const revokeBanMutation = useMutation({
    mutationFn: (banId: string) => roomsApi.revokeBan(token!, roomId, banId),
    onSuccess: () => {
      setActionError(null);
      setActionSuccess("Ban revoked.");
      refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Failed to revoke ban");
    }
  });

  const room = roomQuery.data;
  const participants = participantsQuery.data ?? [];
  const bans = bansQuery.data ?? [];

  if (roomQuery.isLoading) {
    return <Card className="p-8 text-center text-xs text-zinc-500">Loading room details...</Card>;
  }
  if (roomQuery.error || !room) {
    return (
      <ErrorBanner
        message={(roomQuery.error as Error)?.message ?? "Room not found"}
        onRetry={refreshAll}
      />
    );
  }

  const buildInviteCode = (entry: RoomJoinResponse) =>
    encodeInviteCode(entry.room_id, entry.token, entry.provider_url);
  const buildDemoUrl = (entry: RoomJoinResponse) =>
    `${window.location.origin}/demo?roomId=${encodeURIComponent(
      entry.room_id
    )}&url=${encodeURIComponent(entry.provider_url)}&token=${encodeURIComponent(entry.token)}`;
  const inviteCode = mintedJoin ? buildInviteCode(mintedJoin) : "";
  const demoUrl = mintedJoin ? buildDemoUrl(mintedJoin) : "";
  const mintedSub = mintedJoin
    ? getTokenIdentity(parseJwtClaims(mintedJoin.token)).externalUserId
    : "";

  const handlePrepareRefresh = (extId: string, name: string) => {
    setMintMode("refresh");
    setParticipantId(extId);
    setDisplayName(name);
    setActionError(null);
    setActionSuccess(
      `Ready to refresh token for ${name} (${extId}). Click "Refresh Participant Token" to issue a new token with the same logical identity.`
    );
  };

  const handleJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!participantId.trim() || !displayName.trim()) {
      setActionError("Participant ID and Display Name are required.");
      return;
    }
    joinMutation.mutate();
  };

  return (
    <div>
      <PageHeader
        title={room.external_name || `Room ${room.id.slice(0, 8)}`}
        description={`Room ID: ${room.id} · Provider: ${room.provider}`}
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={refreshAll}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
            {room.status === "active" && (
              <Button
                size="sm"
                variant="danger"
                loading={closeMutation.isPending}
                onClick={() => closeMutation.mutate()}
              >
                <XCircle className="h-3.5 w-3.5" />
                Close Room
              </Button>
            )}
          </div>
        }
      />

      {actionError && (
        <div className="mb-4">
          <ErrorBanner message={actionError} onDismiss={() => setActionError(null)} />
        </div>
      )}
      {actionSuccess && (
        <div className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
          {actionSuccess}
        </div>
      )}

      {/* Room Metadata Summary */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Status</div>
          <div className="mt-1.5 flex items-center gap-2">
            <Badge tone={room.status === "active" ? "success" : "neutral"}>{room.status}</Badge>
            <span className="font-mono text-xs text-zinc-300">
              {room.active_participants}/{room.max_participants} active
            </span>
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Room ID</div>
          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-xs text-zinc-200">
            <span className="truncate">{room.id}</span>
            <CopyButton value={room.id} label="Copy" />
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Created</div>
          <div className="mt-1.5 text-xs text-zinc-200">{formatDateTime(room.created_at)}</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] text-zinc-500">Expires / Closed</div>
          <div className="mt-1.5 text-xs text-zinc-200">
            {room.closed_at ? `Closed ${formatDateTime(room.closed_at)}` : formatDateTime(room.expires_at)}
          </div>
        </Card>
      </div>

      {/* Mint Room Token / Invite + Update Room */}
      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title={
              mintMode === "new"
                ? "Issue New Participant Token (POST /v1/rooms/{id}/join)"
                : "Refresh Existing Participant Token (POST /v1/rooms/{id}/tokens)"
            }
            description="Every distinct participant needs a unique External Participant ID. After minting, a fresh ID is auto-generated for the next user."
          />
          <form onSubmit={(e) => void handleJoinSubmit(e)} className="space-y-4 p-5">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                data-testid="mint-mode-new"
                variant={mintMode === "new" ? "primary" : "secondary"}
                onClick={() => {
                  setMintMode("new");
                  setParticipantId(generateParticipantId("peer"));
                  setDisplayName(nextParticipantLabel(mintCount));
                }}
              >
                New Participant
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="mint-mode-refresh"
                variant={mintMode === "refresh" ? "primary" : "secondary"}
                onClick={() => setMintMode("refresh")}
              >
                Refresh Existing Token
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  setMintMode("new");
                  setParticipantId(generateParticipantId("peer"));
                }}
              >
                <RefreshCw className="h-3 w-3" />
                Regenerate ID
              </Button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Input
                label="External Participant ID (must be unique per user)"
                data-testid="mint-participant-id"
                value={participantId}
                onChange={(e) => setParticipantId(e.target.value)}
                required
              />
              <Input
                label="Display Name (public alias, no email/phone)"
                data-testid="mint-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
              />
              <Select
                label="Participant Type"
                value={participantType}
                onChange={(e) =>
                  setParticipantType(e.target.value as "human" | "ai_agent" | "sip")
                }
              >
                <option value="human">human</option>
                <option value="ai_agent">ai_agent</option>
                <option value="sip">sip</option>
              </Select>
              <Input
                label="Token TTL (60–3600 seconds)"
                type="number"
                min={60}
                max={3600}
                value={tokenTtl}
                onChange={(e) => setTokenTtl(Number(e.target.value))}
                required
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                data-testid="mint-token-submit"
                disabled={room.status !== "active"}
                loading={joinMutation.isPending}
              >
                <UserPlus className="h-3.5 w-3.5" />
                {mintMode === "refresh" ? "Refresh Participant Token" : "Mint Room Access Token"}
              </Button>
              {mintedJoin && (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() =>
                      navigate("/tools/voice-playground", {
                        state: {
                          roomId: mintedJoin.room_id,
                          token: mintedJoin.token,
                          providerUrl: mintedJoin.provider_url,
                          provider: mintedJoin.provider,
                          simulated: mintedJoin.simulated
                        }
                      })
                    }
                  >
                    <Mic className="h-3.5 w-3.5 text-violet-400" />
                    Launch in Live Media Playground
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => window.open(demoUrl, "_blank", "noopener,noreferrer")}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-blue-400" />
                    Open Client Demo Tab
                  </Button>
                </>
              )}
            </div>

            {mintedJoin && (
              <div
                data-testid="minted-token-panel"
                className="space-y-3 rounded-md border border-white/10 bg-[#0b0c10] p-3.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-emerald-400">
                    Latest Token: {mintedJoin.display_name} ({mintedJoin.external_user_id}
                    {mintedSub ? ` · sub ${mintedSub.slice(0, 12)}…` : ""})
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    Expires {formatDateTime(mintedJoin.expires_at)}
                  </span>
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] text-zinc-400">
                    Client Demo Invitation Code (includes Room ID + LiveKit URL + Token, zero dev secrets):
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded border border-white/[0.07] bg-[#121318] px-2.5 py-1.5">
                    <code className="truncate font-mono text-[11px] text-zinc-200">{inviteCode}</code>
                    <CopyButton value={inviteCode} label="Copy Invite Code" />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] text-zinc-400">Shareable Client Demo Link:</div>
                  <div className="flex items-center justify-between gap-2 rounded border border-white/[0.07] bg-[#121318] px-2.5 py-1.5">
                    <code className="truncate font-mono text-[11px] text-blue-300">{demoUrl}</code>
                    <CopyButton value={demoUrl} label="Copy Link" />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] text-zinc-400">Raw Room Access JWT:</div>
                  <div className="flex items-center justify-between gap-2 rounded border border-white/[0.07] bg-[#121318] px-2.5 py-1.5">
                    <code className="truncate font-mono text-[11px] text-zinc-400">
                      {mintedJoin.token}
                    </code>
                    <CopyButton value={mintedJoin.token} label="Copy Token" />
                  </div>
                </div>

                {issuedHistory.length > 1 && (
                  <div className="border-t border-white/[0.07] pt-3">
                    <div className="mb-2 text-[11px] font-medium text-zinc-400">
                      Issued Invitations This Session ({issuedHistory.length} distinct participants)
                    </div>
                    <div className="space-y-1.5">
                      {issuedHistory.map((item) => (
                        <div
                          key={item.token_id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-white/[0.06] bg-[#121318] px-2.5 py-1.5"
                        >
                          <div className="font-mono text-[11px] text-zinc-300">
                            <span className="font-sans font-medium text-white">
                              {item.display_name}
                            </span>{" "}
                            · {item.external_user_id}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <CopyButton value={buildInviteCode(item)} label="Invite" />
                            <CopyButton value={buildDemoUrl(item)} label="Link" />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </form>
        </Card>

        <Card>
          <CardHeader
            title="Update Room (PATCH)"
            description="Modify name or participant cap while active."
          />
          <div className="space-y-3 p-5">
            <Input
              label="New External Name"
              placeholder={room.external_name ?? "room-alias"}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              disabled={room.status !== "active"}
            />
            <Input
              label="New Max Participants"
              type="number"
              min={2}
              max={200}
              placeholder={String(room.max_participants)}
              value={editMaxP}
              onChange={(e) => setEditMaxP(e.target.value)}
              disabled={room.status !== "active"}
            />
            <Button
              variant="secondary"
              disabled={room.status !== "active" || (!editName.trim() && !editMaxP)}
              loading={updateMutation.isPending}
              onClick={() => updateMutation.mutate()}
              className="w-full"
            >
              Save Changes
            </Button>
          </div>
        </Card>
      </div>

      {/* Participants & Bans */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title={`Participants (${participants.length})`}
            description="Control plane participant registry for this room."
          />
          {participants.length === 0 ? (
            <div className="p-5">
              <EmptyState
                icon={<UserPlus className="h-5 w-5" />}
                title="No participants yet"
                description="Mint a room join token above to register a participant."
              />
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06]">
              {participants.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2 font-medium text-zinc-100">
                      <span>{p.display_name}</span>
                      <Badge
                        tone={
                          p.status === "joined"
                            ? "success"
                            : p.status === "invited"
                              ? "info"
                              : "neutral"
                        }
                      >
                        {p.status}
                      </Badge>
                    </div>
                    <div className="font-mono text-[11px] text-zinc-500">
                      {p.external_user_id} · {p.participant_type}
                      {p.provider_participant_id ? ` · ${p.provider_participant_id.slice(0, 12)}…` : ""}
                      {(p.published_media_types ?? []).length > 0
                        ? ` · media: ${(p.published_media_types ?? []).join(", ")}`
                        : ""}
                    </div>
                  </div>

                  {p.status !== "left" && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => handlePrepareRefresh(p.external_user_id, p.display_name)}
                      >
                        <RefreshCw className="h-3 w-3" />
                        Refresh Token
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => leaveMutation.mutate(p.id)}
                      >
                        Leave
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        data-testid={`kick-participant-${p.external_user_id}`}
                        onClick={() => kickMutation.mutate(p.id)}
                      >
                        <UserMinus className="h-3.5 w-3.5" />
                        Kick
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader
            title={`Room Bans (${bans.length})`}
            description="Prevent specific external_user_id values from joining this room."
          />
          <div className="space-y-4 p-5">
            <div className="grid gap-2 sm:grid-cols-3">
              <Input
                placeholder="external_user_id"
                value={banUserId}
                onChange={(e) => setBanUserId(e.target.value)}
              />
              <Input
                placeholder="Reason (optional)"
                value={banReason}
                onChange={(e) => setBanReason(e.target.value)}
              />
              <div className="flex gap-2">
                <Input
                  placeholder="TTL sec"
                  type="number"
                  min={60}
                  value={banTtl}
                  onChange={(e) => setBanTtl(e.target.value)}
                />
                <Button
                  variant="danger"
                  disabled={!banUserId.trim()}
                  loading={banMutation.isPending}
                  onClick={() => banMutation.mutate()}
                >
                  <Ban className="h-3.5 w-3.5" />
                  Ban
                </Button>
              </div>
            </div>

            {bans.length === 0 ? (
              <div className="text-xs text-zinc-500">No bans configured for this room.</div>
            ) : (
              <div className="divide-y divide-white/[0.06] rounded-md border border-white/[0.07]">
                {bans.map((b) => (
                  <div
                    key={b.id}
                    className="flex items-center justify-between px-3 py-2.5 text-xs"
                  >
                    <div>
                      <div className="font-mono font-medium text-zinc-200">
                        {b.external_user_id}
                      </div>
                      <div className="text-[11px] text-zinc-500">
                        {b.reason || "No reason"} ·{" "}
                        {b.revoked_at
                          ? `Revoked ${formatDateTime(b.revoked_at)}`
                          : b.expires_at
                            ? `Expires ${formatDateTime(b.expires_at)}`
                            : "Permanent"}
                      </div>
                    </div>
                    {!b.revoked_at && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => revokeBanMutation.mutate(b.id)}
                      >
                        <ShieldOff className="h-3.5 w-3.5" />
                        Revoke
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
