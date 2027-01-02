import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handleSessionClosed: vi.fn(),
  handleSessionStatusChanged: vi.fn(),
  handleSessionMetadataPatch: vi.fn(),
  handleNotificationMuteChanged: vi.fn(),
  getAgentIslandService: vi.fn(),
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: h.getAgentIslandService,
}));

import { notifyAgentIslandSessionPatch } from '../agentIslandSessionPatch';

async function notify(patch: Record<string, unknown>): Promise<void> {
  notifyAgentIslandSessionPatch('session-1', patch);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getAgentIslandService.mockReturnValue({
    handleSessionClosed: h.handleSessionClosed,
    handleSessionStatusChanged: h.handleSessionStatusChanged,
    handleSessionMetadataPatch: h.handleSessionMetadataPatch,
    handleNotificationMuteChanged: h.handleNotificationMuteChanged,
  });
});

describe('notifyAgentIslandSessionPatch', () => {
  it('republishes the island so a muted task drops off it, without closing the session', async () => {
    await notify({ notificationsMuted: true });

    expect(h.handleNotificationMuteChanged).toHaveBeenCalledWith();
    expect(h.handleSessionClosed).not.toHaveBeenCalled();
  });

  it('republishes again on unmute so the task can come back', async () => {
    await notify({ notificationsMuted: false });

    expect(h.handleNotificationMuteChanged).toHaveBeenCalledWith();
    expect(h.handleSessionClosed).not.toHaveBeenCalled();
    expect(h.handleSessionMetadataPatch).not.toHaveBeenCalled();
  });

  it('forwards durable task status changes and separately closes hidden tasks', async () => {
    await notify({ status: 'deleted' });
    await notify({ status: 'archived' });
    await notify({ status: 'active' });
    await notify({ hiddenAt: new Date(1).toISOString() });

    expect(h.handleSessionStatusChanged.mock.calls).toEqual([
      ['session-1', 'deleted'],
      ['session-1', 'archived'],
      ['session-1', 'active'],
    ]);
    expect(h.handleSessionClosed).toHaveBeenCalledTimes(1);
    expect(h.handleSessionClosed).toHaveBeenCalledWith('session-1');
  });

  it('still forwards metadata patches', async () => {
    await notify({ title: 'Renamed', projectDir: null });

    expect(h.handleSessionClosed).not.toHaveBeenCalled();
    expect(h.handleSessionMetadataPatch).toHaveBeenCalledWith('session-1', {
      title: 'Renamed',
      workingDir: undefined,
      projectDir: null,
      workspaceKind: undefined,
    });
  });

  it('forwards landed route patches and normalizes db agentKind values', async () => {
    await notify({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });
    expect(h.handleSessionMetadataPatch).toHaveBeenCalledWith('session-1', {
      title: undefined,
      workingDir: undefined,
      projectDir: undefined,
      workspaceKind: undefined,
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });

    h.handleSessionMetadataPatch.mockClear();
    await notify({ agentKind: 'cc', providerId: null });
    expect(h.handleSessionMetadataPatch).toHaveBeenCalledWith('session-1', {
      title: undefined,
      workingDir: undefined,
      projectDir: undefined,
      workspaceKind: undefined,
      agentKind: 'claude-code',
      providerId: null,
    });
  });

  it('ignores patches without landed metadata or route fields', async () => {
    await notify({ agentSwitchIntent: { toAgentKind: 'acp' } });
    expect(h.handleSessionMetadataPatch).not.toHaveBeenCalled();
  });
});
