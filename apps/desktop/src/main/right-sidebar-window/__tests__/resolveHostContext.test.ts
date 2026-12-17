import { describe, expect, it, vi } from 'vitest';

import {
  contextFromDeviceLinkMirror,
  contextFromLocalSessionRow,
  resolveRsbHostContextFromSession,
} from '../resolveHostContext.js';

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

const fixture = vi.hoisted(() => ({ list: vi.fn(), session: vi.fn(), snapshot: {}, owner: 1 }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(fixture.owner),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => fixture.snapshot,
  getDbClient: () => ({ drizzle: {
    select() { return this; }, from() { return this; }, leftJoin() { return this; }, where() { return this; },
    limit: fixture.session,
  } }),
}));
vi.mock('../../localDb/subagentRuns.js', () => ({ listSubagentRuns: fixture.list }));

it('restores detached ACP availability only for visible runs of the current parent and account', async () => {
  const session = { id: 'parent', agentKind: 'acp', remoteHostId: null, workingDir: null };
  fixture.session.mockResolvedValue([session]);
  fixture.list.mockResolvedValueOnce({ runs: [] }).mockResolvedValueOnce({ runs: [{ id: 'child', status: 'completed' }] });
  const resolve = () => resolveRsbHostContextFromSession(session.id);
  expect((await resolve())?.subagentsAvailable).toBe(false);
  expect((await resolve())?.subagentsAvailable).toBe(true);
  expect(fixture.list).toHaveBeenLastCalledWith('parent', { providers: ['acp'], limit: 1 });
  fixture.list.mockImplementationOnce(async () => {
    fixture.snapshot = {};
    return { runs: [{ id: 'old' }] };
  });
  expect(await resolve()).toBeNull();
  fixture.session.mockImplementationOnce(async () => {
    fixture.owner += 1;
    return [session];
  });
  expect(await resolve()).toBeNull();
  fixture.session.mockResolvedValueOnce([{ ...session, remoteHostId: 'ssh' }]);
  expect((await resolve())?.subagentsAvailable).toBe(false);
  fixture.session.mockResolvedValue([{ ...session, agentKind: 'unknown' }]);
  expect((await resolve())?.subagentsAvailable).toBe(false);
  expect(fixture.list).toHaveBeenCalledTimes(3);
});
