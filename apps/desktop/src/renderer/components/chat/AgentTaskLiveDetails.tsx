import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { BackgroundTaskOutputTailResult } from '../../../shared/backgroundTaskOutput';
import { readBackgroundTaskOutputTailFor } from '@/lib/makerTransport';

const ELAPSED_TICK_MS = 1000;
const OUTPUT_TAIL_POLL_MS = 2000;
export const OUTPUT_TAIL_MAX_LINES = 12;

export function formatTaskElapsed(ms: number, t?: TFunction): string {
  return formatSessionDuration(Math.floor(ms / 1000) * 1000, t, {
    minimumSeconds: 0,
    alwaysShowRemainder: true,
    padRemainder: true,
  });
}

export function parseTaskTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function useNowTicker(enabled: boolean, intervalMs = ELAPSED_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [enabled, intervalMs]);
  return now;
}

export function RunningElapsed({ startedAtMs }: { startedAtMs: number }) {
  const { t } = useTranslation();
  const now = useNowTicker(true);
  return (
    <span data-agent-task-elapsed="running" className="tabular-nums">
      {t('chat.agentTask.runningFor', { duration: formatTaskElapsed(now - startedAtMs, t) })}
    </span>
  );
}

export function tailOutputLines(text: string, maxLines = OUTPUT_TAIL_MAX_LINES): string[] {
  // eslint-disable-next-line no-control-regex
  const withoutAnsi = text.replace(
    /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g,
    '',
  );
  const lines = withoutAnsi.split('\n').map((line) => {
    const segments = line.split('\r').filter((segment) => segment.length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : '';
  });
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.slice(-maxLines);
}

export interface BackgroundTaskOutputTailSnapshot {
  result: BackgroundTaskOutputTailResult;
  receivedAtMs: number;
}

export function useBackgroundTaskOutputTail(
  sessionId: string | undefined,
  taskId: string | undefined,
  enabled: boolean,
): BackgroundTaskOutputTailSnapshot | undefined {
  const [snapshot, setSnapshot] = useState<BackgroundTaskOutputTailSnapshot | undefined>(undefined);
  useEffect(() => {
    if (!enabled || !sessionId || !taskId) return;
    let disposed = false;
    let inFlight = false;
    const read = () => {
      if (inFlight) return;
      inFlight = true;
      void readBackgroundTaskOutputTailFor(sessionId, taskId)
        .then((next) => {
          if (!disposed) setSnapshot({ result: next, receivedAtMs: Date.now() });
        })
        .finally(() => {
          inFlight = false;
        });
    };
    read();
    const id = setInterval(read, OUTPUT_TAIL_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(id);
    };
  }, [enabled, sessionId, taskId]);
  return snapshot;
}

interface BackgroundCommandDetailsProps {
  sessionId?: string;
  command?: string;
  startedAtMs?: number;
  taskId?: string;
  running: boolean;
  expanded: boolean;
}

export function BackgroundCommandDetails({
  sessionId,
  command,
  startedAtMs,
  taskId,
  running,
  expanded,
}: BackgroundCommandDetailsProps) {
  const { t } = useTranslation();
  const live = expanded && running;
  const snapshot = useBackgroundTaskOutputTail(sessionId, taskId, live);
  const tail = snapshot?.result;
  const now = useNowTicker(live);
  const lines = tail?.ok ? tailOutputLines(tail.text) : [];
  const startedAtLabel =
    startedAtMs !== undefined
      ? new Date(startedAtMs).toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : undefined;

  return (
    <div data-background-command-details="true" className="mb-1 flex flex-col gap-1.5">
      {command && (
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--surface-chip)] px-2 py-1 font-mono text-12 leading-4 text-[var(--text-primary)]">
          {command}
        </pre>
      )}
      {startedAtLabel && (
        <p className="text-12 leading-4 text-[var(--text-tertiary)]">
          {t('chat.agentTask.startedAt', { time: startedAtLabel })}
        </p>
      )}
      {running && snapshot && tail?.ok && (
        <div data-background-command-output="true">
          <p className="mb-0.5 text-12 leading-4 text-[var(--text-tertiary)]">
            {lines.length === 0
              ? t('chat.agentTask.noOutputYet')
              : t('chat.agentTask.recentOutput', {
                  time: formatTaskElapsed(tail.ageMs + Math.max(0, now - snapshot.receivedAtMs), t),
                })}
          </p>
          {lines.length > 0 && (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--surface-chip)] px-2 py-1 font-mono text-12 leading-4 text-[var(--text-secondary)]">
              {lines.join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
