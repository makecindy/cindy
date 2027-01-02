import { useCallback, useEffect, useRef, useState } from 'react';
import type { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  classifyBackgroundCommandsFailure,
  sameBackgroundCommand,
  type BackgroundCommand,
  type BackgroundCommandOutputResult,
  type BackgroundCommandsFailure,
} from './backgroundCommands';

type Invoke = ReturnType<typeof useDeviceLink>['invoke'];

export type BackgroundCommandNotice = 'stopFailed' | 'stopUnsupported' | 'stopPending';

export interface BackgroundCommandRow {
  command: BackgroundCommand;
  ended: boolean;
  stopping: boolean;
  notice?: BackgroundCommandNotice;
  expanded: boolean;
  output?: BackgroundCommandOutputResult;
}

export interface BackgroundCommandsPanelInput {
  visible: boolean;
  deviceId: string;
  sessionId: string;
  invoke: Invoke;
  commands: readonly BackgroundCommand[];
  failure: BackgroundCommandsFailure | null;
  hasSnapshot?: boolean;
  refresh(): Promise<BackgroundCommand[] | null>;
  canStop: boolean;
}

export interface BackgroundCommandsPanel {
  rows: BackgroundCommandRow[];
  runningCount: number;
  canStop: boolean;
  stoppingAll: boolean;
  toggle(taskId: string): void;
  stop(taskId: string): void;
  stopAll(): void;
}

const OUTPUT_POLL_MS = 5_000;

function mergeKnown(known: readonly BackgroundCommand[], commands: readonly BackgroundCommand[]): readonly BackgroundCommand[] {
  if (commands.length === 0) return known;
  const liveById = new Map(commands.map(command => [command.taskId, command]));
  let changed = false;
  const updated = known.map(existing => {
    const live = liveById.get(existing.taskId);
    if (!live) return existing;
    liveById.delete(existing.taskId);
    if (sameBackgroundCommand(existing, live)) return existing;
    changed = true;
    return live;
  });
  if (liveById.size === 0) return changed ? updated : known;
  return [...updated, ...liveById.values()];
}

export function useBackgroundCommandsPanel({
  visible, deviceId, sessionId, invoke, commands, failure, hasSnapshot = true, refresh, canStop,
}: BackgroundCommandsPanelInput): BackgroundCommandsPanel {
  const [known, setKnown] = useState<readonly BackgroundCommand[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<Readonly<Record<string, BackgroundCommandOutputResult>>>({});
  const [outputTerminalFailure, setOutputTerminalFailure] = useState<'revoked' | 'unsupported' | null>(null);
  const [stopping, setStopping] = useState<readonly string[]>([]);
  const [notices, setNotices] = useState<Readonly<Record<string, BackgroundCommandNotice>>>({});
  const [stoppingAll, setStoppingAll] = useState(false);
  const scopeKey = visible ? JSON.stringify([deviceId, sessionId]) : null;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  useEffect(() => {
    setOutputTerminalFailure(null);
  }, [scopeKey]);

  useEffect(() => {
    if (!scopeKey || failure === 'revoked' || !hasSnapshot) {
      setKnown([]);
      setExpandedId(null);
      setOutputs({});
      setOutputTerminalFailure(null);
      setStopping([]);
      setNotices({});
      setStoppingAll(false);
      return;
    }
    setKnown(previous => mergeKnown(previous, commands));
  }, [scopeKey, commands, failure, hasSnapshot]);

  const shown = failure || !hasSnapshot ? [] : mergeKnown(known, commands);
  const runningIds = hasSnapshot
    ? new Set(commands.map(command => command.taskId))
    : new Set<string>();
  const effectiveExpanded = shown.length === 1 ? shown[0].taskId : expandedId;
  const expandedEnded = effectiveExpanded !== null && !runningIds.has(effectiveExpanded);

  const readOutput = effectiveExpanded !== null && !failure && scopeKey ? effectiveExpanded : null;
  useEffect(() => {
    if (!readOutput || !scopeKey) return;
    if (outputTerminalFailure) {
      const reason = outputTerminalFailure === 'revoked' ? 'forbidden' : 'unavailable';
      setOutputs(previous => (
        previous[readOutput]?.ok === false && previous[readOutput].reason === reason
          ? previous
          : { ...(outputTerminalFailure === 'revoked' ? {} : previous), [readOutput]: { ok: false, reason } }
      ));
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let result: BackgroundCommandOutputResult;
      try {
        result = await invoke<BackgroundCommandOutputResult>(
          deviceId, 'maker:background-task:output-tail', [sessionId, readOutput], {
            preSend: () => {
              if (disposed) throw new Error('Background command output is no longer visible');
            },
          },
        );
      } catch (error) {
        if (disposed) return;
        const outputFailure = classifyBackgroundCommandsFailure(error);
        if (outputFailure === 'revoked') {
          setOutputTerminalFailure('revoked');
          setOutputs({ [readOutput]: { ok: false, reason: 'forbidden' } });
          return;
        }
        if (outputFailure === 'unsupported') {
          setOutputTerminalFailure('unsupported');
          setOutputs(previous => ({ ...previous, [readOutput]: { ok: false, reason: 'unavailable' } }));
          return;
        }
        result = { ok: false, reason: 'read_failed' };
      }
      if (disposed) return;
      if (!result || typeof result.ok !== 'boolean') result = { ok: false, reason: 'read_failed' };
      if (!result.ok && result.reason === 'forbidden') {
        setOutputs(previous => ({ ...previous, [readOutput]: result }));
        return;
      }
      setOutputs(previous => {
        if (!result.ok && previous[readOutput]?.ok) return previous;
        return { ...previous, [readOutput]: result };
      });
      if (!expandedEnded) timer = setTimeout(read, OUTPUT_POLL_MS);
    };
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [deviceId, expandedEnded, invoke, outputTerminalFailure, readOutput, scopeKey, sessionId]);

  const callStop = async (taskId: string): Promise<BackgroundCommandNotice | null> => {
    try {
      await invoke<{ ok: true }>(deviceId, 'maker:agent-task:stop', [sessionId, taskId]);
      return null;
    } catch (error) {
      return classifyBackgroundCommandsFailure(error) === 'unsupported' ? 'stopUnsupported' : 'stopFailed';
    }
  };
  const settle = async (results: ReadonlyMap<string, BackgroundCommandNotice | null>, scope: string | null) => {
    const list = await refresh();
    if (scopeRef.current !== scope) return;
    setNotices(previous => {
      const next = { ...previous };
      for (const [taskId, failed] of results) {
        const stillRunning = list === null || list.some(command => command.taskId === taskId);
        const notice = failed ?? (stillRunning ? 'stopPending' : null);
        if (notice) next[taskId] = notice;
        else delete next[taskId];
      }
      return next;
    });
  };
  const clearNotices = (ids: readonly string[]) => setNotices(previous => {
    const next = { ...previous };
    for (const id of ids) delete next[id];
    return next;
  });

  const stop = (taskId: string) => {
    if (!canStop || stopping.includes(taskId) || stoppingAll || !runningIds.has(taskId)) return;
    const scope = scopeRef.current;
    setStopping(previous => [...previous, taskId]);
    clearNotices([taskId]);
    void (async () => {
      const failed = await callStop(taskId);
      await settle(new Map([[taskId, failed]]), scope);
      if (scopeRef.current === scope) setStopping(previous => previous.filter(id => id !== taskId));
    })();
  };
  const stopAll = () => {
    const targets = commands.map(command => command.taskId).filter(id => !stopping.includes(id));
    if (!canStop || stoppingAll || targets.length === 0) return;
    const scope = scopeRef.current;
    setStoppingAll(true);
    clearNotices(targets);
    void (async () => {
      const settled = await Promise.all(targets.map(async id => [id, await callStop(id)] as const));
      await settle(new Map(settled), scope);
      if (scopeRef.current === scope) setStoppingAll(false);
    })();
  };
  const toggle = useCallback((taskId: string) => setExpandedId(current => (current === taskId ? null : taskId)), []);

  const rows = shown.map((command): BackgroundCommandRow => {
    const ended = !runningIds.has(command.taskId);
    return {
      command,
      ended,
      stopping: stoppingAll || stopping.includes(command.taskId),
      ...(!ended && notices[command.taskId] ? { notice: notices[command.taskId] } : {}),
      expanded: effectiveExpanded === command.taskId,
      ...(outputs[command.taskId] ? { output: outputs[command.taskId] } : {}),
    };
  });
  return { rows, runningCount: runningIds.size, canStop, stoppingAll, toggle, stop, stopAll };
}
