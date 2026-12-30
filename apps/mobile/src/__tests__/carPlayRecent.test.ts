import { describe, expect, it } from 'vitest';
import { carPlayConclusion, carPlayTargets } from '@/carplay/recent';
import type { RemoteMessage, RemoteSession } from '@/session/types';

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

function message(overrides: Partial<RemoteMessage>): RemoteMessage {
  const id = overrides.id ?? 'msg-1';
  return {
    id,
    clientId: overrides.clientId ?? id,
    sessionId: 'session-1',
    role: 'assistant',
    content: '',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    ...overrides,
  };
}

describe('carPlayConclusion', () => {
  it('skips persisted and live compact boundary rows to read the latest assistant conclusion', () => {
    const text = carPlayConclusion([
      message({
        id: 'compact-persisted',
        role: 'assistant',
        content: '',
        agentMeta: { compactBoundary: { trigger: 'auto', preTokens: 12000 } },
      }),
      message({
        id: 'compact-live',
        role: 'assistant',
        content: '',
        systemCardType: 'compact',
      }),
      message({
        id: 'reply-1',
        role: 'assistant',
        content: 'Build finished cleanly.',
      }),
      message({
        id: 'user-1',
        role: 'user',
        content: 'Run the build',
      }),
    ]);

    expect(text).toBe('Build finished cleanly.');
  });

  it('still returns empty when compact boundary follows a user or error message', () => {
    expect(carPlayConclusion([
      message({
        id: 'compact-persisted',
        role: 'assistant',
        content: '',
        agentMeta: { compactBoundary: { trigger: 'auto', preTokens: 12000 } },
      }),
      message({
        id: 'err-1',
        role: 'error',
        content: 'Upstream failed',
      }),
      message({
        id: 'reply-old',
        role: 'assistant',
        content: 'Earlier answer.',
      }),
    ])).toBe('');
  });
});
