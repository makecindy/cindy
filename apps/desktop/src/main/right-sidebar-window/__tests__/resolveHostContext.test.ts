import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  contextFromDeviceLinkMirror,
  contextFromLocalSessionRow,
  resolveRsbHostContextFromSession,
} from '../resolveHostContext.js';

const reads = vi.hoisted(() => ({
  session: vi.fn(),
  runs: vi.fn(),
  mirrors: vi.fn(),
  owner: 'one:1',
  pending: false,
  snapshot: {},
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => reads.owner,
  isAppSessionBoundaryPending: () => reads.pending,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => reads.snapshot,
  getDbClient: () => ({
    drizzle: {
      select() { return this; },
      from() { return this; },
      leftJoin() { return this; },
      where() { return this; },
      limit: reads.session,
    },
  }),
}));
vi.mock('../../localDb/subagentRuns.js', () => ({ listSubagentRuns: reads.runs }));
vi.mock('../../device-link/mirrorCacheStore.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../device-link/mirrorCacheStore.js')>(),
  getMirrorCache: () => ({ readSessionList: reads.mirrors }),
}));

describe('detached sidebar session recovery', () => {
  const local = { id: 'parent', workingDir: '/repo', agentKind: 'acp', remoteHostId: null, status: 'active' };

  beforeEach(() => {
    reads.owner = 'one:1';
    reads.pending = false;
    reads.session.mockReset().mockResolvedValue([local]);
    reads.runs.mockReset().mockResolvedValue({ runs: [{ id: 'child', provider: 'acp' }] });
    reads.mirrors.mockReset().mockResolvedValue([]);
  });

  it('restores only visible ACP runs for the requested local parent', async () => {
    const resolve = () => resolveRsbHostContextFromSession(local.id);
    await expect(resolve()).resolves.toMatchObject({ sessionId: local.id, subagentsAvailable: true });
    expect(reads.runs).toHaveBeenCalledExactlyOnceWith(local.id, { limit: 1, providers: ['acp'] });
    reads.runs.mockResolvedValueOnce({ runs: [] }).mockResolvedValueOnce(null);
    await expect(resolve()).resolves.toMatchObject({ subagentsAvailable: false });
    await expect(resolve()).resolves.toMatchObject({ subagentsAvailable: false });
  });

  it('keeps unknown engines unavailable without querying ACP runs', async () => {
    reads.session.mockResolvedValueOnce([{ ...local, agentKind: 'unknown' }]);
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toMatchObject({ subagentsAvailable: false });
    expect(reads.runs).not.toHaveBeenCalled();
  });

  it('skips run discovery for SSH, deleted and mirrored sessions', async () => {
    reads.session.mockResolvedValueOnce([{ ...local, remoteHostId: 'ssh' }])
      .mockResolvedValueOnce([{ ...local, status: 'deleted' }]).mockResolvedValueOnce([]);
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toMatchObject({ subagentsAvailable: false });
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toBeNull();
    reads.mirrors.mockResolvedValue([{ deviceId: 'peer', sessions: [local] }]);
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toMatchObject({
      deviceLinkDeviceId: 'peer', subagentsAvailable: false,
    });
    expect(reads.runs).not.toHaveBeenCalled();
  });

  it.each(['account', 'database', 'pending'])('discards stale results after a %s change', async (change) => {
    reads.runs.mockImplementationOnce(async () => {
      if (change === 'account') reads.owner = 'one:2';
      if (change === 'database') reads.snapshot = {};
      if (change === 'pending') reads.pending = true;
      return { runs: [{ id: 'child', provider: 'acp' }] };
    });
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toBeNull();
    expect(reads.mirrors).not.toHaveBeenCalled();
  });

  it('does not start the second read under another owner', async () => {
    reads.session.mockImplementationOnce(async () => {
      reads.owner = 'two:2';
      return [local];
    });
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toBeNull();
    expect(reads.runs).not.toHaveBeenCalled();
  });

  it('lets the controller retry a failed local lookup without switching to a mirror', async () => {
    reads.runs.mockRejectedValueOnce(new Error('temporary read failure'));
    await expect(resolveRsbHostContextFromSession(local.id)).rejects.toThrow('temporary read failure');
    expect(reads.mirrors).not.toHaveBeenCalled();
    await expect(resolveRsbHostContextFromSession(local.id)).resolves.toMatchObject({ subagentsAvailable: true });
  });
});

describe('resolveHostContext mappers', () => {
  it('marks a local session row as confirmed non-device-link', () => {
    expect(
      contextFromLocalSessionRow({
        id: 'local-1',
        workingDir: '/repo',
        remoteHostId: null,
        agentKind: 'pi',
      }),
    ).toEqual({
      sessionId: 'local-1',
      workdir: '/repo',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      available: true,
      subagentsAvailable: true,
    });
  });

  it('does not enable Subagents for an SSH-hosted Pi session', () => {
    expect(
      contextFromLocalSessionRow({
        id: 'ssh-1',
        workingDir: '/remote/repo',
        remoteHostId: 'host-1',
        agentKind: 'pi',
      }).subagentsAvailable,
    ).toBe(false);
  });

  it('passes a linked Bot owner for pinned local sessions without exposing profiles', () => {
    expect(contextFromLocalSessionRow({
      id: 'bot-main', workingDir: '/repo', remoteHostId: null, agentKind: 'codex',
      botId: 'bot-1', botRole: 'canonical',
    }).botOwner).toEqual({ botId: 'bot-1', canonical: true });
    expect(contextFromLocalSessionRow({
      id: 'bot-history', workingDir: '/repo', remoteHostId: null, agentKind: 'codex',
      botId: 'bot-1', botRole: 'history',
    }).botOwner).toEqual({ botId: 'bot-1', canonical: false });
  });

  it('fills device-link context from the main mirror list', () => {
    expect(
      contextFromDeviceLinkMirror('device-9', {
        id: 'remote-1',
        workingDir: '/remote/app',
        agentKind: 'pi',
      }),
    ).toEqual({
      sessionId: 'remote-1',
      workdir: '/remote/app',
      remoteHostId: null,
      deviceLinkDeviceId: 'device-9',
      available: true,
      subagentsAvailable: false,
    });
  });

  it('does not advertise Subagents for a mirrored Pi session', () => {
    expect(
      contextFromDeviceLinkMirror('device-9', {
        id: 'remote-ssh',
        workingDir: '/remote/app',
        agentKind: 'pi',
      })?.subagentsAvailable,
    ).toBe(false);
  });

  it('leaves a truncated device-link workdir unresolved', () => {
    expect(
      contextFromDeviceLinkMirror('device-9', {
        id: 'remote-1',
        workingDir: `/${'a'.repeat(239)}`,
        agentKind: 'pi',
      })?.workdir,
    ).toBeNull();
    expect(
      contextFromDeviceLinkMirror('device-9', {
        id: 'remote-1',
        worktreePath: `/${'b'.repeat(239)}`,
        agentKind: 'codex',
      })?.workdir,
    ).toBeNull();
  });
});
