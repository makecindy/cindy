import { describe, expect, it } from 'vitest';
import { carPlayConclusion, carPlayTargets } from '@/carplay/recent';
import type { RemoteSession } from '@/session/types';

function session(id: string, deviceId: string, overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'user',
    title: `Task ${id}`,
    workingDir: '/repo/app',
    workspaceKind: 'project',
    model: '',
    effort: 'medium',
    permissionMode: 'auto',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    lastActivityAt: '2026-12-21T10:00:00.000Z',
    createdAt: '2026-12-21T09:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
    deviceLinkDeviceId: deviceId,
    canonicalDeviceId: deviceId,
    ...overrides,
  } as RemoteSession;
}

describe('carPlayTargets', () => {
  it('excludes cross-computer Worker sessions from the recent task list', () => {
    const lead = session('lead', 'lead-device', { title: 'Lead task', updatedAt: '2026-12-21T10:00:00.000Z' });
    const worker = session('worker', 'exec-device', {
      title: 'Remote worker',
      updatedAt: '2026-12-21T10:05:00.000Z',
      orcaRole: null,
      orcaRemoteLead: {
        leadDeviceId: 'lead-device',
        leadDeviceName: 'Lead computer',
        leadSessionId: 'lead',
        leadTitle: 'Lead task',
        workerLabel: 'developer',
      },
    });
    const targets = carPlayTargets(
      [lead, worker],
      (deviceId, sessionId) => `${deviceId}:${sessionId}`,
      () => false,
      () => false,
      () => false,
    );
    expect(targets.map((target) => target.sessionId)).toEqual(['lead']);
  });
});

describe('carPlayConclusion with runtime notices', () => {
  it('reads the last real reply instead of a later notice', () => {
    const row = (content: string, runtimeNotice?: 'codex-helper-unavailable') => ({
      id: content, clientId: content, sessionId: 's1', role: 'assistant' as const, content,
      toolUseId: null, createdAt: '2026-01-01T00:00:00.000Z', agentMeta: runtimeNotice ? { runtimeNotice } : null,
    });
    const notice = row('Helper unavailable.', 'codex-helper-unavailable');
    expect(carPlayConclusion([notice, row('All checks passed.')])).toBe('All checks passed.');
    expect(carPlayConclusion([notice])).toBe('');
  });
});
