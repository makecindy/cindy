import { expect, it } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { sidebarPriorityContext } from '../features/cc-agent/lib/sidebarPriorityContext';
import {
  advanceViewedPriorityHold,
  holdViewedPriorityRank,
  sessionPriorityRank,
  sessionRecencyMs,
} from '../features/cc-agent/lib/mainListModel';
import { LIVE_TASK_PRIORITY } from '../../shared/liveTaskPriority';

it.each([
  ['completed', LIVE_TASK_PRIORITY.unread],
  ['needs-interaction', LIVE_TASK_PRIORITY.waiting],
  ['error', LIVE_TASK_PRIORITY.waiting],
  ['running', LIVE_TASK_PRIORITY.running],
] as const)('captures remote %s before the read receipt removes its activity', (phase, rank) => {
  const session = { id: 'remote', deviceLinkDeviceId: 'device' } as Session;
  const local = { runningSessionIds: new Set<string>(), attentionSessionIds: new Set<string>() };
  const state = {
    heldPriorityRanks: new Map<string, number>(),
    recentlyViewedAtMs: new Map<string, number>(),
  };
  const beforeRead = sidebarPriorityContext(local, [session], () => phase);
  expect(sessionPriorityRank(session, beforeRead)).toBe(rank);
  holdViewedPriorityRank(state, session.id, beforeRead);
  const afterRead = sidebarPriorityContext(local, [session], () => undefined);
  advanceViewedPriorityHold(state, session.id, afterRead, 1000);
  expect(sessionPriorityRank(session, { ...afterRead, ...state })).toBe(rank);
  advanceViewedPriorityHold(state, 'other', afterRead, 2000);
  expect(sessionPriorityRank(session, { ...afterRead, ...state })).toBe(LIVE_TASK_PRIORITY.rest);
});

it('isolates manually unread remote rows by device row key', () => {
  const deviceA = { id: 'shared-id', deviceLinkDeviceId: 'dev-a' } as Session;
  const deviceB = { id: 'shared-id', deviceLinkDeviceId: 'dev-b' } as Session;
  const context = sidebarPriorityContext(
    {
      runningSessionIds: new Set<string>(),
      attentionSessionIds: new Set<string>(['shared-id']),
    },
    [deviceA, deviceB],
    (session) => (session.deviceLinkDeviceId === 'dev-a' ? 'completed' : undefined),
    { projectRemotePhasesById: false },
  );
  expect(sessionPriorityRank(deviceA, context)).toBe(LIVE_TASK_PRIORITY.unread);
  expect(sessionPriorityRank(deviceB, context)).toBe(LIVE_TASK_PRIORITY.rest);
});

it('retains remote running recency boost even when an unread waiting signal gives the row waiting priority rank', () => {
  const runningWithFailedSchedule = {
    id: 'sched-run',
    deviceLinkDeviceId: 'dev-a',
    updatedAt: '2026-12-01T00:00:00.000Z',
    userSendAt: '2026-12-01T00:00:00.000Z',
  } as Session;
  const idleSameIdOtherDevice = {
    id: 'sched-run',
    deviceLinkDeviceId: 'dev-b',
    updatedAt: '2026-12-01T00:00:00.000Z',
    userSendAt: '2026-12-01T00:00:00.000Z',
  } as Session;
  const liveProgressMs = Date.parse('2026-12-05T00:00:00.000Z');
  const context = sidebarPriorityContext(
    {
      runningSessionIds: new Set<string>(),
      attentionSessionIds: new Set<string>(),
      remoteWaitingRows: new Set<string>(['dev-a:sched-run']),
      runningActivityAtByRow: new Map<string, number>([
        ['dev-a:sched-run', liveProgressMs],
        ['dev-b:sched-run', liveProgressMs],
      ]),
    },
    [runningWithFailedSchedule, idleSameIdOtherDevice],
    (session) => (session.deviceLinkDeviceId === 'dev-a' ? 'running' : undefined),
  );
  expect(sessionPriorityRank(runningWithFailedSchedule, context)).toBe(LIVE_TASK_PRIORITY.waiting);
  expect(sessionRecencyMs(runningWithFailedSchedule, context)).toBe(liveProgressMs);
  expect(sessionRecencyMs(idleSameIdOtherDevice, context)).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
});

it('treats a remote Orca Lead as running when only its active connected Worker is running without crossing devices or overriding waiting', () => {
  const lead = {
    id: 'lead-a',
    status: 'active',
    orcaRole: 'lead',
    deviceLinkDeviceId: 'mac',
    deviceLinkConnectionStatus: 'connected',
  } as Session;
  const otherLead = {
    ...lead,
    deviceLinkDeviceId: 'other',
  } as Session;
  const archivedLead = {
    ...lead,
    status: 'archived',
  } as Session;
  const disconnectedLead = {
    ...lead,
    deviceLinkConnectionStatus: 'disconnected',
  } as Session;
  const worker = {
    id: 'worker-a',
    status: 'active',
    orcaRole: 'worker',
    orcaLeadSessionId: 'lead-a',
  } as Session;
  const base = { runningSessionIds: new Set<string>(), attentionSessionIds: new Set<string>() };
  remoteProjectsStore.setDeviceSessions('mac', 'Mac', [lead, worker]);
  try {
    applyRemoteSessionActivity('mac', { sessionId: 'worker-a', phase: 'running', attention: false });

    const active = sidebarPriorityContext(base, [lead, otherLead], () => undefined, {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(lead, active)).toBe(LIVE_TASK_PRIORITY.running);
    expect(active.remoteRunningRows?.has('mac:lead-a')).toBe(true);
    expect(sessionPriorityRank(otherLead, active)).toBe(LIVE_TASK_PRIORITY.rest);
    expect(active.remoteRunningRows?.has('other:lead-a')).toBe(false);
    expect(active.runningSessionIds.has('lead-a')).toBe(false);

    const archivedCtx = sidebarPriorityContext(base, [archivedLead], () => undefined, {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(archivedLead, archivedCtx)).toBe(LIVE_TASK_PRIORITY.rest);
    expect(archivedCtx.remoteRunningRows?.has('mac:lead-a')).toBe(false);

    const disconnectedCtx = sidebarPriorityContext(base, [disconnectedLead], () => undefined, {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(disconnectedLead, disconnectedCtx)).toBe(LIVE_TASK_PRIORITY.rest);
    expect(disconnectedCtx.remoteRunningRows?.has('mac:lead-a')).toBe(false);

    const waitingLead = sidebarPriorityContext(base, [lead], () => 'needs-interaction', {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(lead, waitingLead)).toBe(LIVE_TASK_PRIORITY.waiting);

    const waitingRow = sidebarPriorityContext(
      { ...base, remoteWaitingRows: new Set(['mac:lead-a']) },
      [lead],
      () => undefined,
      { projectRemotePhasesById: false },
    );
    expect(sessionPriorityRank(lead, waitingRow)).toBe(LIVE_TASK_PRIORITY.waiting);

    remoteProjectsStore.applyPatch('mac', 'worker-a', { status: 'archived' });
    const afterArchive = sidebarPriorityContext(base, [lead], () => undefined, {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(lead, afterArchive)).toBe(LIVE_TASK_PRIORITY.rest);
    expect(afterArchive.remoteRunningRows?.has('mac:lead-a')).toBe(false);

    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [lead, worker]);
    applyRemoteSessionActivity('mac', { sessionId: 'worker-a', phase: 'running', attention: false });
    remoteProjectsStore.markDeviceDisconnected('mac');
    const afterDisconnect = sidebarPriorityContext(base, [lead], () => undefined, {
      projectRemotePhasesById: false,
    });
    expect(sessionPriorityRank(lead, afterDisconnect)).toBe(LIVE_TASK_PRIORITY.rest);
    expect(afterDisconnect.remoteRunningRows?.has('mac:lead-a')).toBe(false);
  } finally {
    clearRemoteSessionActivity();
    remoteProjectsStore.removeDevice('mac');
  }
});
