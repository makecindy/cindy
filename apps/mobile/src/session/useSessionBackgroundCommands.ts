import { useCallback, useEffect, useRef, useState } from 'react';
import type { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  classifyBackgroundCommandsFailure,
  pickBackgroundCommands,
  sameBackgroundCommands,
  type BackgroundCommand,
  type BackgroundCommandsFailure,
} from './backgroundCommands';

type BackgroundCommandsQuery = {
  enabled: boolean;
  interactive?: boolean;
  deviceId: string;
  sessionId: string;
  invoke: ReturnType<typeof useDeviceLink>['invoke'];
  accountGeneration: number;
  connectionEpoch: number;
};

export interface SessionBackgroundCommands {
  commands: readonly BackgroundCommand[];
  failure: BackgroundCommandsFailure | null;
  hasSnapshot: boolean;
  refresh(): Promise<BackgroundCommand[] | null>;
}

const IDLE_POLL_MS = 15_000;
const INTERACTIVE_POLL_MS = 5_000;
const FAILURE_POLL_MS = 15_000;
const NO_COMMANDS: readonly BackgroundCommand[] = [];

type Snapshot = {
  sessionScope: string;
  pollScope: string;
  commands: readonly BackgroundCommand[];
  failure: BackgroundCommandsFailure | null;
};

export function useSessionBackgroundCommands({
  enabled, interactive = false, deviceId, sessionId, invoke, accountGeneration, connectionEpoch,
}: BackgroundCommandsQuery): SessionBackgroundCommands {
  const sessionScope = enabled ? JSON.stringify([accountGeneration, deviceId, sessionId]) : null;
  const pollScope = enabled ? JSON.stringify([accountGeneration, deviceId, sessionId, connectionEpoch]) : null;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const refreshRef = useRef<(() => Promise<BackgroundCommand[] | null>) | null>(null);

  useEffect(() => {
    if (!sessionScope) setSnapshot(null);
  }, [sessionScope]);

  useEffect(() => {
    if (!sessionScope || !pollScope) {
      return;
    }
    const pollMs = interactive ? INTERACTIVE_POLL_MS : IDLE_POLL_MS;
    let disposed = false;
    let terminal = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let issued = 0;
    let applied = 0;
    const clearTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const schedule = (delay: number) => {
      clearTimer();
      if (disposed || terminal) return;
      timer = setTimeout(tick, delay);
    };
    const fetchOnce = async (background: boolean): Promise<{ accepted: boolean; commands: BackgroundCommand[] | null }> => {
      const seq = ++issued;
      try {
        const result = await invoke<{ tasks?: unknown } | null>(
          deviceId, 'maker:session-background-tasks:list', [sessionId], {
            background,
            preSend: () => {
              if (disposed) throw new Error('Background task status is no longer visible');
            },
          },
        );
        if (disposed) return { accepted: false, commands: null };
        const commands = pickBackgroundCommands(result);
        if (seq > applied) {
          applied = seq;
          terminal = false;
          setSnapshot(previous => previous?.sessionScope === sessionScope && previous.pollScope === pollScope
            && previous.failure === null && sameBackgroundCommands(previous.commands, commands)
            ? previous : { sessionScope, pollScope, commands, failure: null });
          return { accepted: true, commands };
        }
        return { accepted: false, commands: null };
      } catch (error) {
        if (disposed) return { accepted: false, commands: null };
        const failure = classifyBackgroundCommandsFailure(error);
        if (seq > applied) {
          applied = seq;
          setSnapshot(previous => previous?.sessionScope === sessionScope && previous.pollScope === pollScope
            && previous.failure === failure
            ? previous : { sessionScope, pollScope, commands: NO_COMMANDS, failure });
          if (failure !== 'unreachable') {
            terminal = true;
            clearTimer();
          }
          return { accepted: true, commands: null };
        }
        return { accepted: false, commands: null };
      }
    };
    const tick = async () => {
      timer = undefined;
      if (disposed || terminal) return;
      const { accepted, commands } = await fetchOnce(!interactive);
      if (disposed || terminal || !accepted) return;
      schedule(commands ? pollMs : FAILURE_POLL_MS);
    };
    refreshRef.current = async () => {
      const { accepted, commands } = await fetchOnce(false);
      if (disposed) return null;
      if (accepted) {
        if (commands) {
          terminal = false;
          schedule(pollMs);
        } else if (!terminal) {
          schedule(FAILURE_POLL_MS);
        }
      }
      return commands;
    };
    void tick();
    return () => {
      disposed = true;
      clearTimer();
      refreshRef.current = null;
    };
  }, [deviceId, interactive, invoke, pollScope, sessionId, sessionScope]);

  const refresh = useCallback(() => refreshRef.current?.() ?? Promise.resolve(null), []);
  const current = snapshot && snapshot.sessionScope === sessionScope ? snapshot : null;
  return {
    commands: current?.commands ?? NO_COMMANDS,
    failure: current?.failure ?? null,
    hasSnapshot: current !== null,
    refresh,
  };
}
