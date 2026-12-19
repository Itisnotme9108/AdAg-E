import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import {
  applyAudioOutputDevice,
  attachAudioLevelMonitor,
  supportsAudioOutputSelection
} from "../services/mediasoup/audioMonitor";
import {
  VoiceEngine,
  type VoiceConnectParams,
  type VoiceEngineSnapshot
} from "../services/mediasoup/voiceEngine";

interface MediaSessionContextValue {
  snapshot: VoiceEngineSnapshot;
  audioLevels: Record<string, number>;
  clientAudioPlayedMs: Record<string, number>;
  audioInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
  selectedInputId: string;
  selectedOutputId: string;
  outputSelectionSupported: boolean;
  autoplayBlocked: boolean;
  refreshDevices: () => Promise<void>;
  probeMicrophone: () => Promise<boolean>;
  connectToRoom: (params: VoiceConnectParams) => Promise<void>;
  leaveRoom: () => Promise<void>;
  enableMic: (deviceId?: string) => Promise<void>;
  disableMic: () => Promise<void>;
  toggleMute: () => Promise<void>;
  selectInputDevice: (deviceId: string) => Promise<void>;
  selectOutputDevice: (deviceId: string) => Promise<void>;
  kickParticipant: (participantId: string, reason?: string) => Promise<void>;
  restartIce: () => Promise<void>;
  unlockAudioPlayback: () => Promise<void>;
  clearEvents: () => void;
}

const MediaSessionContext = createContext<MediaSessionContextValue | null>(null);

export function MediaSessionProvider({ children }: { children: ReactNode }) {
  const engineRef = useRef<VoiceEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new VoiceEngine();
  }
  const engine = engineRef.current;

  const [snapshot, setSnapshot] = useState<VoiceEngineSnapshot>(() => engine.getSnapshot());
  const [audioLevels, setAudioLevels] = useState<Record<string, number>>({});
  const [clientAudioPlayedMs, setClientAudioPlayedMs] = useState<Record<string, number>>({});
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedInputId, setSelectedInputId] = useState("");
  const [selectedOutputId, setSelectedOutputId] = useState("");
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const monitorCleanupsRef = useRef<Map<string, () => void>>(new Map());
  const turnStartPerfRef = useRef<Record<string, number | null>>({});
  const outputSelectionSupported = supportsAudioOutputSelection();

  useEffect(() => {
    for (const evt of Object.values(snapshot.aiStates)) {
      if (evt.state === "thinking") {
        if (!turnStartPerfRef.current[evt.participant_id]) {
          turnStartPerfRef.current[evt.participant_id] = performance.now();
        }
      } else if (evt.state === "listening" || evt.state === "disconnected" || evt.state === "interrupted") {
        turnStartPerfRef.current[evt.participant_id] = null;
      }
    }
  }, [snapshot.aiStates]);

  useEffect(() => {
    return engine.subscribe((next) => setSnapshot(next));
  }, [engine]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === "audioinput");
      const outputs = devices.filter((d) => d.kind === "audiooutput");
      setAudioInputs(inputs);
      setAudioOutputs(outputs);
      if (inputs.length > 0 && !selectedInputId) {
        setSelectedInputId(inputs[0].deviceId);
      }
      if (outputs.length > 0 && !selectedOutputId) {
        setSelectedOutputId(outputs[0].deviceId);
      }
    } catch {
      // Ignore enumerate errors before mic permission
    }
  }, [selectedInputId, selectedOutputId]);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  // Monitor local microphone track RMS level
  useEffect(() => {
    const prev = monitorCleanupsRef.current.get("local");
    prev?.();
    monitorCleanupsRef.current.delete("local");

    if (!snapshot.localTrack || snapshot.localTrack.readyState !== "live") {
      setAudioLevels((curr) => {
        if (curr.local === undefined) return curr;
        const copy = { ...curr };
        delete copy.local;
        return copy;
      });
      return;
    }

    const stop = attachAudioLevelMonitor(snapshot.localTrack, (level) => {
      setAudioLevels((curr) => ({ ...curr, local: level }));
    });
    monitorCleanupsRef.current.set("local", stop);
    return () => {
      stop();
    };
  }, [snapshot.localTrack]);

  // Monitor remote audio tracks + attach HTMLAudioElements for playback
  useEffect(() => {
    const activeIds = new Set(snapshot.remoteStreams.map((r) => r.participantId));

    for (const [pid, stop] of monitorCleanupsRef.current.entries()) {
      if (pid !== "local" && !activeIds.has(pid)) {
        stop();
        monitorCleanupsRef.current.delete(pid);
      }
    }

    for (const entry of snapshot.remoteStreams) {
      if (!monitorCleanupsRef.current.has(entry.participantId)) {
        const stop = attachAudioLevelMonitor(entry.track, (level) => {
          setAudioLevels((curr) => ({ ...curr, [entry.participantId]: level }));
          if (level > 0.015) {
            const startedAt = turnStartPerfRef.current[entry.participantId];
            if (startedAt) {
              const delta = Math.max(1, Math.round(performance.now() - startedAt));
              turnStartPerfRef.current[entry.participantId] = null;
              setClientAudioPlayedMs((curr) => ({ ...curr, [entry.participantId]: delta }));
            }
          }
        });
        monitorCleanupsRef.current.set(entry.participantId, stop);
      }

      const el = audioElementsRef.current.get(entry.participantId);
      if (el) {
        if (el.srcObject !== entry.stream) {
          el.srcObject = entry.stream;
        }
        if (selectedOutputId && outputSelectionSupported) {
          void applyAudioOutputDevice(el, selectedOutputId).catch(() => {});
        }
        void el
          .play()
          .then(() => setAutoplayBlocked(false))
          .catch((err: unknown) => {
            if (err instanceof DOMException && err.name === "NotAllowedError") {
              setAutoplayBlocked(true);
            }
          });
      }
    }
  }, [snapshot.remoteStreams, selectedOutputId, outputSelectionSupported]);

  useEffect(() => {
    return () => {
      for (const stop of monitorCleanupsRef.current.values()) {
        stop();
      }
      monitorCleanupsRef.current.clear();
      void engine.leave();
    };
  }, [engine]);

  const probeMicrophone = useCallback(async () => {
    const ok = await engine.probeMicrophonePermission(selectedInputId || undefined);
    if (ok) {
      await refreshDevices();
    }
    return ok;
  }, [engine, selectedInputId, refreshDevices]);

  const connectToRoom = useCallback(
    async (params: VoiceConnectParams) => {
      await engine.connect({
        ...params,
        micDeviceId: params.micDeviceId ?? (selectedInputId || undefined)
      });
      await refreshDevices();
    },
    [engine, selectedInputId, refreshDevices]
  );

  const leaveRoom = useCallback(async () => {
    await engine.leave();
    setAutoplayBlocked(false);
  }, [engine]);

  const enableMic = useCallback(
    async (deviceId?: string) => {
      await engine.enableMicrophone(deviceId ?? (selectedInputId || undefined));
      await refreshDevices();
    },
    [engine, selectedInputId, refreshDevices]
  );

  const disableMic = useCallback(async () => {
    await engine.disableMicrophone();
  }, [engine]);

  const toggleMute = useCallback(async () => {
    await engine.setMuted(!snapshot.isMuted);
  }, [engine, snapshot.isMuted]);

  const selectInputDevice = useCallback(
    async (deviceId: string) => {
      setSelectedInputId(deviceId);
      if (snapshot.wsState === "connected" && snapshot.micEnabled) {
        await engine.enableMicrophone(deviceId || undefined);
      }
    },
    [engine, snapshot.wsState, snapshot.micEnabled]
  );

  const selectOutputDevice = useCallback(
    async (deviceId: string) => {
      setSelectedOutputId(deviceId);
      if (!outputSelectionSupported) return;
      for (const el of audioElementsRef.current.values()) {
        await applyAudioOutputDevice(el, deviceId).catch(() => {});
      }
    },
    [outputSelectionSupported]
  );

  const unlockAudioPlayback = useCallback(async () => {
    for (const el of audioElementsRef.current.values()) {
      await el.play();
    }
    setAutoplayBlocked(false);
  }, []);

  const kickParticipant = useCallback(
    async (participantId: string, reason?: string) => {
      await engine.disconnectRemoteParticipant(participantId, reason);
    },
    [engine]
  );

  const restartIce = useCallback(async () => {
    await engine.restartIce();
  }, [engine]);

  const clearEvents = useCallback(() => {
    engine.clearEvents();
  }, [engine]);

  const value = useMemo<MediaSessionContextValue>(
    () => ({
      snapshot,
      audioLevels,
      clientAudioPlayedMs,
      audioInputs,
      audioOutputs,
      selectedInputId,
      selectedOutputId,
      outputSelectionSupported,
      autoplayBlocked,
      refreshDevices,
      probeMicrophone,
      connectToRoom,
      leaveRoom,
      enableMic,
      disableMic,
      toggleMute,
      selectInputDevice,
      selectOutputDevice,
      kickParticipant,
      restartIce,
      unlockAudioPlayback,
      clearEvents
    }),
    [
      snapshot,
      audioLevels,
      clientAudioPlayedMs,
      audioInputs,
      audioOutputs,
      selectedInputId,
      selectedOutputId,
      outputSelectionSupported,
      autoplayBlocked,
      refreshDevices,
      probeMicrophone,
      connectToRoom,
      leaveRoom,
      enableMic,
      disableMic,
      toggleMute,
      selectInputDevice,
      selectOutputDevice,
      kickParticipant,
      restartIce,
      unlockAudioPlayback,
      clearEvents
    ]
  );

  return (
    <MediaSessionContext.Provider value={value}>
      {children}
      <div className="sr-only" aria-hidden="true">
        {snapshot.remoteStreams.map((entry) => (
          <audio
            key={entry.participantId}
            data-testid={`console-remote-audio-${entry.participantId}`}
            autoPlay
            playsInline
            ref={(el) => {
              if (el) {
                audioElementsRef.current.set(entry.participantId, el);
                if (el.srcObject !== entry.stream) {
                  el.srcObject = entry.stream;
                }
              } else {
                audioElementsRef.current.delete(entry.participantId);
              }
            }}
          />
        ))}
      </div>
    </MediaSessionContext.Provider>
  );
}

export function useMediaSession(): MediaSessionContextValue {
  const ctx = useContext(MediaSessionContext);
  if (!ctx) {
    throw new Error("useMediaSession must be used inside MediaSessionProvider");
  }
  return ctx;
}
