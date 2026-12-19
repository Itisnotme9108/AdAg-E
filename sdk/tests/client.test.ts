import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ConnectionQuality, ConnectionState as LkState, RoomEvent, Track } from "livekit-client";
import { YourVideoClient, YourVideoError } from "../src/index.js";

function createFakeRoom() {
  const emitter = new EventEmitter();
  const localParticipant = {
    sid: "PA_local",
    identity: "p_local",
    name: "Local User",
    isSpeaking: false,
    isMicrophoneEnabled: false,
    isCameraEnabled: false,
    isScreenShareEnabled: false,
    connectionQuality: ConnectionQuality.Excellent,
    audioLevel: 0.2,
    setMicrophoneEnabled: vi.fn(async (enabled: boolean) => {
      localParticipant.isMicrophoneEnabled = enabled;
    }),
    setCameraEnabled: vi.fn(async (enabled: boolean) => {
      localParticipant.isCameraEnabled = enabled;
    }),
    setScreenShareEnabled: vi.fn(async (enabled: boolean) => {
      localParticipant.isScreenShareEnabled = enabled;
    })
  };

  const remoteParticipants = new Map<string, Record<string, unknown>>();
  return {
    localParticipant,
    remoteParticipants,
    on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
    emit: (ev: string, ...args: unknown[]) => emitter.emit(ev, ...args),
    connect: vi.fn(async () => {
      emitter.emit(RoomEvent.ConnectionStateChanged, LkState.Connected);
    }),
    disconnect: vi.fn(async () => {
      emitter.emit(RoomEvent.Disconnected, "CLIENT_INITIATED");
    }),
    switchActiveDevice: vi.fn(async () => true)
  };
}

describe("@yourvideo/client-sdk", () => {
  it("connects, controls mic/camera/screen share, switches devices, and disconnects cleanly", async () => {
    const fakeRoom = createFakeRoom();
    const client = new YourVideoClient({ roomFactory: () => fakeRoom });
    const states: string[] = [];
    client.on("connectionStateChanged", (s) => states.push(s));

    await client.connect({
      url: "wss://example.livekit.cloud",
      token: "signed.livekit.jwt",
      roomId: "room-123"
    });

    expect(client.getConnectionState()).toBe("connected");
    expect(states).toEqual(["connecting", "connected"]);

    await client.enableMicrophone("mic-1");
    expect(fakeRoom.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, {
      deviceId: "mic-1"
    });
    await client.enableCamera("cam-1");
    expect(fakeRoom.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true, {
      deviceId: "cam-1"
    });
    await client.enableScreenShare(true);
    expect(fakeRoom.localParticipant.setScreenShareEnabled).toHaveBeenCalledWith(true, {
      audio: true
    });

    expect(await client.switchDevice("audioinput", "mic-2")).toBe(true);
    expect(fakeRoom.switchActiveDevice).toHaveBeenCalledWith("audioinput", "mic-2");

    await client.mute();
    expect(fakeRoom.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(false, undefined);
    await client.disableCamera();
    await client.disableScreenShare();

    await client.leave();
    expect(fakeRoom.disconnect).toHaveBeenCalledTimes(1);
    expect(client.getConnectionState()).toBe("disconnected");
  });

  it("propagates remote participant, track, quality, speaker, and reconnect events", async () => {
    const fakeRoom = createFakeRoom();
    const client = new YourVideoClient({ roomFactory: () => fakeRoom });

    const joined: string[] = [];
    const left: string[] = [];
    const qualities: string[] = [];
    const reconnecting = vi.fn();
    const reconnected = vi.fn();
    const speakers: string[] = [];
    const tracks: string[] = [];

    client.on("participantJoined", (p) => joined.push(p.displayName));
    client.on("participantLeft", (p) => left.push(p.participantId));
    client.on("connectionQualityChanged", (q) => qualities.push(q.quality));
    client.on("reconnecting", reconnecting);
    client.on("reconnected", reconnected);
    client.on("activeSpeakersChanged", (s) => speakers.push(...s.map((x) => x.displayName)));
    client.on("trackSubscribed", (e) => tracks.push(`${e.kind}:${e.source}`));

    await client.connect({ url: "wss://example.livekit.cloud", token: "jwt" });

    const remote = {
      sid: "PA_remote",
      identity: "p_remote",
      name: "Bob",
      isSpeaking: true,
      isMicrophoneEnabled: true,
      isCameraEnabled: true,
      isScreenShareEnabled: false,
      connectionQuality: ConnectionQuality.Good,
      audioLevel: 0.7
    };
    fakeRoom.remoteParticipants.set("p_remote", remote);
    fakeRoom.emit(RoomEvent.ParticipantConnected, remote);
    fakeRoom.emit(
      RoomEvent.TrackSubscribed,
      {
        kind: Track.Kind.Video,
        mediaStreamTrack: undefined,
        attach: () => ({} as HTMLMediaElement),
        detach: () => []
      },
      { trackSid: "TR_1", source: Track.Source.Camera, isMuted: false },
      remote
    );
    fakeRoom.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Poor, remote);
    fakeRoom.emit(RoomEvent.ActiveSpeakersChanged, [remote]);
    fakeRoom.emit(RoomEvent.Reconnecting);
    fakeRoom.emit(RoomEvent.Reconnected);
    fakeRoom.emit(RoomEvent.ParticipantDisconnected, remote);

    expect(joined).toEqual(["Bob"]);
    expect(tracks).toEqual(["video:camera"]);
    expect(qualities).toEqual(["poor"]);
    expect(speakers).toEqual(["Bob"]);
    expect(reconnecting).toHaveBeenCalledTimes(1);
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(left).toEqual(["PA_remote"]);
  });

  it("refuses mock:// URLs and throws typed errors when not connected", async () => {
    const client = new YourVideoClient();
    await expect(client.enableMicrophone()).rejects.toBeInstanceOf(YourVideoError);
    await expect(
      client.connect({ url: "mock://localhost", token: "mock-token" })
    ).rejects.toMatchObject({ code: "SIMULATED_PROVIDER" });
  });

  it("fetches token via joinRoom and surfaces simulated provider error clearly", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        room_id: "r1",
        provider_url: "mock://localhost",
        token: "tok",
        simulated: true
      })
    }));
    vi.stubGlobal("fetch", fetchMock);

    const client = new YourVideoClient({ apiUrl: "http://127.0.0.1:8000", apiKey: "yvid_live_test" });
    await expect(
      client.joinRoom({
        roomId: "r1",
        participant: { identity: "opaque_1", displayName: "Guest" }
      })
    ).rejects.toMatchObject({ code: "SIMULATED_PROVIDER" });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8000/v1/rooms/r1/join",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-API-Key": "yvid_live_test" })
      })
    );
    vi.unstubAllGlobals();
  });

  it("creates and retrieves rooms via Control Plane endpoints without exposing LiveKit secrets", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "room-uuid-1", status: "active", provider: "livekit" })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "room-uuid-1", status: "active", provider: "livekit" })
      });
    vi.stubGlobal("fetch", fetchMock);

    const client = new YourVideoClient({
      apiUrl: "http://127.0.0.1:8000/",
      apiKey: "yvid_live_srv"
    });
    const created = await client.createRoom({
      externalName: "standup-1",
      maxParticipants: 6,
      mediaConfig: { audio: true, video: true, screen_share: true }
    });
    const fetched = await client.getRoom("room-uuid-1");

    expect(created.id).toBe("room-uuid-1");
    expect(fetched.status).toBe("active");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:8000/v1/rooms",
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:8000/v1/rooms/room-uuid-1",
      expect.objectContaining({ method: "GET" })
    );
    vi.unstubAllGlobals();
  });

  it("disconnects cleanly when room.connect fails", async () => {
    const fakeRoom = createFakeRoom();
    fakeRoom.connect = vi.fn(async () => {
      throw new Error("invalid token");
    });
    const client = new YourVideoClient({ roomFactory: () => fakeRoom });
    await expect(
      client.connect({ url: "wss://example.livekit.cloud", token: "bad" })
    ).rejects.toMatchObject({ code: "CONNECT_FAILED" });
    expect(fakeRoom.disconnect).toHaveBeenCalledTimes(1);
    expect(client.getConnectionState()).toBe("error");
  });
});
