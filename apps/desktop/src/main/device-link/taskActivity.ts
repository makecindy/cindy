import {
  HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX,
  type HostTaskActivity,
  type HostTaskActivityCompanion,
} from '@cindy/device-link';
import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { AgentIslandSessionSnapshot } from '../../shared/agentIsland.js';
import type { SessionInboxFacts } from '../localDb/sessionInboxFacts.js';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';

export function keepInboxCountedTasks(
  rows: readonly AgentIslandSessionSnapshot[],
  factsFor: (sessionId: string) => SessionInboxFacts | null | undefined,
  now: number,
): AgentIslandSessionSnapshot[] {
  return rows.filter((row) => {
    const facts = factsFor(row.sessionId);
    if (!facts) return true;
    if (facts.status === 'archived') return false;
    const waiting = row.phase === 'needs-interaction';
    const failed = row.phase === 'error' && row.attention;
    const running = row.phase === 'running';
    const unread = row.phase === 'completed' && row.attention;
    if (facts.kind === 'canonical') {
      return resolveTeammateStatus({ waiting, failed, working: running, unread }) !== 'idle';
    }
    const section = taskInboxSection(
      facts,
      {
        waiting: waiting || failed,
        running,
        unread,
        teammate: facts.kind === 'teammate-task',
        autoRuns: facts.autoRuns,
        ...(row.turnInboxPolicy ? { turnInboxPolicy: row.turnInboxPolicy } : {}),
      },
      now,
    );
    return section === 'inbox' || (section === 'working' && running);
  });
}

export interface StartupInterruptedTask {
  sessionId: string;
  title: string;
  startedAt: number;
  direct: boolean;
  interruptions: [sessionId: string, startedAt: number][];
}

export interface StartupInterruptedActivity {
  waiting: boolean;
  unresolved: string[] | null;
  exhausted?: boolean;
  tasks: StartupInterruptedTask[];
  awaitingAnswer?: StartupInterruptedTask[];
}

export function createStartupInterruptedActivityReader(
  scope: () => string | null,
  read: () => Promise<StartupInterruptedActivity>,
  changed: (activity: StartupInterruptedActivity) => void,
) {
  let entry: { key: string; cached?: StartupInterruptedActivity; reading?: object } | undefined;
  const current = () => {
    const key = scope();
    if (key !== entry?.key) entry = key === null ? undefined : { key };
    return entry;
  };
  return {
    cached: () => current()?.cached,
    invalidate() {
      if (entry) entry.reading = undefined;
    },
    async refresh(replace = false) {
      const state = current();
      if (!state || state.cached?.exhausted || (state.reading && !replace)) return;
      const request = {};
      state.reading = request;
      try {
        const activity = await read();
        if (state !== current() || state.reading !== request) return;
        if (activity.unresolved !== null) state.cached = activity;
        changed(activity);
        return activity;
      } finally {
        if (state.reading === request) state.reading = undefined;
      }
    },
  };
}

export function projectHostTaskActivity(
  snapshots: readonly AgentIslandSessionSnapshot[],
  options: {
    includeCompanion?: boolean;
    interrupted?: readonly StartupInterruptedTask[];
    awaitingAnswer?: readonly StartupInterruptedTask[];
  } = {},
): HostTaskActivity {
  const candidates = snapshots.filter(
    (row) =>
      !row.groupChat &&
      (row.phase === 'running' || row.phase === 'needs-interaction' || row.attention),
  );
  const rank = { 'needs-interaction': 0, completed: 1, error: 1, running: 2 };
  candidates.sort((a, b) => rank[a.phase] - rank[b.phase]);
  const interrupted = [...options.interrupted ?? [], ...options.awaitingAnswer ?? []];
  const waiting = candidates.filter(row => row.phase === 'needs-interaction');
  const interruptedIds = new Set(interrupted.map(task => task.sessionId));
  const attentionIds = new Set(interruptedIds);
  for (const row of waiting) interruptedIds.delete(row.sessionId);
  const first = candidates[0];
  const interruptedFirst = first?.phase !== 'needs-interaction' ? interrupted[0] : undefined;
  const companion = options.includeCompanion && first && first.phase !== 'running'
    ? hostTaskActivityCompanion(first.companion)
    : undefined;
  const waitingCount = waiting.length + interruptedIds.size;
  const interruptedSources = new Set(interrupted.flatMap(task => task.interruptions.map(([id]) => id)));
  const unreadCount = candidates.filter(row => !interruptedSources.has(row.sessionId) && (row.phase === 'completed' || row.phase === 'error')).length;
  const runningCount = candidates.filter((row) => row.phase === 'running' && !attentionIds.has(row.sessionId)).length;
  const ongoingRow = waitingCount === 0 && unreadCount > 0 && runningCount > 0
    ? candidates.find((row) => row.phase === 'running')
    : undefined;
  return {
    schemaVersion: 1 as const,
    waitingCount,
    unreadCount,
    runningCount,
    selected: interruptedFirst
      ? { sessionId: interruptedFirst.sessionId, title: [...interruptedFirst.title].slice(0, 100).join(''), status: 'attention' }
      : first
      ? {
          sessionId: first.sessionId,
          title: [...first.title].slice(0, 100).join(''),
          status: first.phase === 'needs-interaction' ? 'attention' : first.phase,
          ...(companion ? { companion } : {}),
        }
      : null,
    ...(ongoingRow
      ? {
          ongoingSelected: {
            sessionId: ongoingRow.sessionId,
            title: [...ongoingRow.title].slice(0, 100).join(''),
            status: 'running' as const,
          },
        }
      : {}),
  };
}

function hostTaskActivityCompanion(
  companion: AgentIslandSessionSnapshot['companion'],
): HostTaskActivityCompanion | undefined {
  if (!companion) return undefined;
  const imageJpeg = companion.imageJpeg && companion.imageJpeg.length <= HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX
    ? companion.imageJpeg
    : undefined;
  return {
    hue: companion.hue,
    glyph: companion.glyph,
    glyphIsInitial: companion.glyphIsInitial,
    ...(imageJpeg ? { imageJpeg } : {}),
  };
}

const PUSH_UPDATE_SPACING_MS = 2_500;

export function createTaskActivityPublisher(
  send: (signal: AbortSignal) => Promise<void>,
  lastUploadAt?: () => number | undefined,
) {
  let active = false;
  let disposed = false;
  let request: AbortController | undefined;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  const flush = async () => {
    timer = undefined;
    if (!active || disposed || request) return;
    pending = false;
    const captured = generation;
    const controller = new AbortController();
    request = controller;
    try {
      await send(controller.signal);
    } catch {
    } finally {
      if (captured === generation) {
        request = undefined;
        if (pending && active) schedule();
      }
    }
  };
  const schedule = () => {
    if (!active || disposed) return;
    pending = true;
    if (request || timer) return;
    const uploaded = lastUploadAt?.();
    const elapsed = uploaded === undefined ? Infinity : Math.max(0, Date.now() - uploaded);
    timer = setTimeout(() => {
      void flush();
    }, Math.max(1_000, PUSH_UPDATE_SPACING_MS - elapsed));
  };
  const setOnline = (online: boolean) => {
    generation += 1;
    request?.abort();
    request = undefined;
    clearTimeout(timer);
    timer = undefined;
    clearInterval(heartbeat);
    heartbeat = undefined;
    active = online;
    if (online && !disposed) {
      schedule();
      heartbeat = setInterval(() => {
        markMainLoopOperation('timer:task-activity');
        schedule();
      }, 60_000);
      heartbeat.unref?.();
    }
  };
  return {
    changed: schedule,
    setOnline,
    dispose() {
      setOnline(false);
      disposed = true;
    },
  };
}
