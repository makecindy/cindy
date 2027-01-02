// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  humanRevision: "first",
  sessions: [] as Array<Record<string, unknown>>,
  running: false,
  hostSessionStatus: 'active' as 'active' | 'archived' | 'deleted' | null,
  hostAuto: true as boolean | 'error' | 'waiting' | 'unconfirmed' | 'opted-out',
  statusReadError: null as Error | null,
  failStatusReadAfter: 0,
  preflightFailure: null as 'maker:schedule:list' | 'worktree:removal-preview' | null,
  bound: [] as string[] | null,
  draft: null as string | null,
  preview: { hasWorktree: true, dirty: false } as unknown,
  undo: vi.fn(),
  focused: true,
  pathname: '/sessions/s',
  gate: null as Promise<void> | null,
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused, usePathname: () => h.pathname }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true }));
vi.mock('@/device-link/remoteResources', () => ({
  getRemoteResource: async (_invoke: unknown, _device: unknown, _ref: unknown, _locale: unknown, _primitives: unknown, query?: string) => {
    await h.gate;
    if (h.hostAuto === 'error') throw new Error('NOT_CONNECTED');
    if (query === 'task-auto-archive') {
      if (h.statusReadError && h.failStatusReadAfter-- <= 0) throw h.statusReadError;
      return { blocks: [{ id: 'archive', data: {
        humanRevision: h.humanRevision,
        archiveStatus: h.hostAuto === 'waiting' || h.hostAuto === 'unconfirmed' ? 'waiting' : h.hostAuto === true ? 'ready' : 'disabled',
        ...(h.hostAuto === 'waiting' ? { hasUnmergedPr: true } : {}),
        ...(h.hostAuto === 'opted-out' ? { optedOut: true } : {}),
      } }] };
    }
    return { blocks: [{ primitive: 'plugin-card-actions', data: { taskArchive: { auto: h.hostAuto } } }] };
  },
}));
vi.mock('@/session/archiveScheduleConfirm', () => ({
  loadConfirmedActiveBoundScheduleNames: async ({ invoke }: { invoke: (device: string, channel: string) => Promise<unknown> }) =>
    h.preflightFailure === 'maker:schedule:list'
      ? invoke('mac', 'maker:schedule:list').catch(() => null)
      : h.bound,
}));
vi.mock('@/session/composerDraftStore', () => ({ readComposerDraft: async () => h.draft, readComposerDocumentDraft: async () => null }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => h.sessions, isSessionRunning: () => h.running },
}));
vi.mock('@/session/TaskArchiveUndoNotice', () => ({ showTaskArchiveUndo: (...args: unknown[]) => h.undo(...args) }));

import * as syncedDrafts from '../session/syncedComposerDraftStore';
import { taskAutoArchive } from '../plugins/taskAutoArchive';
import { useTaskAutoArchive } from '../session/useTaskAutoArchive';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  h.humanRevision = "first";
  h.statusReadError = null;
  h.failStatusReadAfter = 0;
  h.preflightFailure = null;
  h.hostSessionStatus = 'active';
  taskAutoArchive.setArmed('s', 'card', true);
  taskAutoArchive.setArmed('s', 'card', false);
  Object.assign(h, { focused: true, pathname: '/sessions/s', gate: null, running: false, hostAuto: true, bound: [], draft: null, preview: { hasWorktree: true, dirty: false } });
  vi.clearAllMocks();
});

const patches: Array<{ session: Record<string, unknown>; patch: { status: string } }> = [];
const session = { id: 's', status: 'active', title: 'Fix login', source: 'cc', deviceLinkDeviceId: 'mac' };

const patchSession = vi.fn(async (target: Record<string, unknown>, patch: { status: string }) => {
  patches.push({ session: target, patch });
  h.sessions = patch.status === 'active' ? [{ ...target, status: 'active' }] : [];
});
const invoke = vi.fn(async (_d: string, channel: string) => {
  if (channel === h.preflightFailure) throw Object.assign(new Error('read failed'), { code: 'DEVICE_OFFLINE' });
  if (channel === 'worktree:removal-preview') return h.preview;
  if (channel === 'local-db:sessions:get') return h.hostSessionStatus && { id: session.id, status: h.hostSessionStatus };
  throw new Error(`unexpected ${channel}`);
});
const Page = ({ id, messages = [], historyLoaded = true }: { id: string; messages?: unknown[]; historyLoaded?: boolean }) => {
  useTaskAutoArchive({ session: { ...session, id } as never, deviceId: 'mac', invoke: invoke as never, enabled: true,
    historyLoaded, messages: messages as never, archive: () => {}, patchSession: patchSession as never });
  return null;
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function leaveAfterSeeing(withCard = true): Promise<unknown[]> {
  patches.length = 0;
  h.sessions = [session];
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Page, { id: 's' })));
  if (withCard) taskAutoArchive.setArmed('s', 'card', true);
  await act(async () => root.unmount());
  await settle();
  return patches.map(({ patch }) => patch);
}

describe('auto-archive when leaving the phone task page', () => {
  it.each(['device', 'index'] as const)('keeps the task when only the %s lookup finds a synced draft', async (lookup) => {
    const check = vi.spyOn(syncedDrafts, 'hasSyncedComposerDraft').mockImplementation(async (id, deviceId) =>
      id === session.id && (lookup === 'device' ? deviceId === 'mac' : deviceId === undefined));
    try {
      expect(await leaveAfterSeeing()).toEqual([]);
      expect(h.undo).not.toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
  });

  it('archives a visited task after leaving when the PR merged while it was open', async () => {
    patches.length = 0;
    h.sessions = [session];
    h.hostAuto = false;
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page, { id: 's' })));
    h.hostAuto = true;
    expect(patches).toEqual([]);
    await act(async () => root.unmount());
    await settle();
    expect(patches.map(({ patch }) => patch)).toEqual([{ status: 'archived' }]);
  });

  it.each([true, 'waiting', 'unconfirmed'] as const)('protects a continued task until an unmerged PR is confirmed (%s)', async (initial) => {
    vi.useFakeTimers();
    try {
      h.sessions = [session];
      patches.length = 0;
      h.hostAuto = initial;
      const root = createRoot(document.createElement('div'));
      const render = (clientId: string) => act(async () => root.render(createElement(Page, {
        id: 's',
        messages: [{ role: 'user', clientId }],
      })));
      await render('history');
      await render('follow-up');
      await act(async () => root.unmount());
      expect(patches).toEqual([]);
      h.hostAuto = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch)).toEqual(initial === 'waiting' ? [{ status: 'archived' }] : []);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['waiting', 'opted-out', 'card-merge'] as const)('preserves cancellation across visits until confirmed %s', async (reset) => {
    vi.useFakeTimers();
    try {
      patches.length = 0;
      h.sessions = [session];
      const visit = async (reply = false) => {
        const root = createRoot(document.createElement('div'));
        const render = (clientId: string) => act(async () => root.render(createElement(Page, {
          id: 's', messages: [{ role: 'user', clientId }],
        })));
        await render(reply ? 'history' : 'reply');
        if (reply) await render('reply');
        await act(async () => root.unmount());
      };
      await visit(true);
      await visit();
      expect(patches).toEqual([]);
      h.hostAuto = 'unconfirmed';
      await visit();
      h.hostAuto = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches).toEqual([]);
      h.hostAuto = false;
      await visit();
      h.hostAuto = true;
      await visit();
      expect(patches).toEqual([]);
      if (reset === 'card-merge') {
        const root = createRoot(document.createElement('div'));
        await act(async () => root.render(createElement(Page, { id: 's' })));
        taskAutoArchive.setArmed('s', 'card', false);
        taskAutoArchive.setArmed('s', 'card', true, true);
        await act(async () => root.unmount());
        expect(patches.map(({ patch }) => patch.status)).toEqual(['archived']);
        return;
      }
      h.hostAuto = reset;
      await visit();
      expect(patches).toEqual([]);
      h.hostAuto = true;
      if (reset === 'waiting') await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      else await visit();
      expect(patches.map(({ patch }) => patch.status)).toEqual(['archived']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('keeps a task only when the initial history includes an explicit new send (%s)', async (sent) => {
    h.sessions = [session];
    patches.length = 0;
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page, { id: 's', historyLoaded: false })));
    if (sent) taskAutoArchive.cancelPending('s');
    await act(async () => root.render(createElement(Page, {
      id: 's', messages: [{ role: 'user', clientId: 'first-synced-message' }],
    })));
    await act(async () => root.unmount());
    expect(patches.map(({ patch }) => patch.status)).toEqual(sent ? [] : ['archived']);
  });

  it.each([false, true])('checks human input after leaving when a scheduled run reports the merge (human=%s)', async (human) => {
    vi.useFakeTimers();
    try {
      h.hostAuto = 'waiting';
      h.sessions = [session];
      patches.length = 0;
      const root = createRoot(document.createElement('div'));
      await act(async () => root.render(createElement(Page, { id: 's' })));
      await act(async () => root.unmount());
      expect(patches).toEqual([]);
      h.sessions = [{ ...session, userSendAt: '2026-12-04T09:00:00Z' }];
      if (human) h.humanRevision = 'after-human';
      h.hostAuto = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch)).toEqual(human ? [] : [{ status: 'archived' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['active', 'archived', 'deleted', null] as const)('checks the host when the filtered list drops the task (%s)', async (status) => {
    vi.useFakeTimers();
    try {
      h.hostAuto = 'waiting';
      h.sessions = [session];
      patches.length = 0;
      const root = createRoot(document.createElement('div'));
      await act(async () => root.render(createElement(Page, { id: 's' })));
      await act(async () => root.unmount());
      h.sessions = [];
      h.hostSessionStatus = status;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches).toEqual([]);
      h.hostAuto = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch.status)).toEqual(status === 'active' ? ['archived'] : []);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['maker:schedule:list', 'worktree:removal-preview'] as const)('rechecks after a transient %s failure', async (channel) => {
    vi.useFakeTimers();
    try {
      h.hostAuto = 'waiting';
      h.sessions = [session];
      patches.length = 0;
      const root = createRoot(document.createElement('div'));
      await act(async () => root.render(createElement(Page, { id: 's' })));
      await act(async () => root.unmount());
      h.hostAuto = true;
      h.preflightFailure = channel;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches).toEqual([]);
      h.preflightFailure = null;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch.status)).toEqual(['archived']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('only releases a pre-card reply when the card observed a merge (%s)', async (observedMerge) => {
    h.sessions = [session];
    patches.length = 0;
    h.hostAuto = 'waiting';
    const root = createRoot(document.createElement('div'));
    const render = (clientId: string) => act(async () => root.render(createElement(Page, {
      id: 's',
      messages: [{ role: 'user', clientId }],
    })));
    await render('history');
    await render('pre-merge-reply');
    h.hostAuto = true;
    taskAutoArchive.setArmed('s', 'card', true, observedMerge);
    await act(async () => root.unmount());
    await settle();
    expect(patches.map(({ patch }) => patch.status)).toEqual(observedMerge ? ['archived'] : []);
  });

  it.each([
    [0, false, 'DEVICE_OFFLINE', true],
    [1, false, 'NOT_CONNECTED', true],
    [0, true, 'DEVICE_OFFLINE', false],
    [0, false, 'ACCESS_REVOKED', false],
  ] as const)('recovers from read %s (new message=%s, error=%s)', async (skip, human, code, archives) => {
    vi.useFakeTimers();
    try {
      h.hostAuto = 'waiting';
      h.sessions = [session];
      patches.length = 0;
      const root = createRoot(document.createElement('div'));
      await act(async () => root.render(createElement(Page, { id: 's' })));
      await act(async () => root.unmount());
      h.hostAuto = true;
      h.statusReadError = Object.assign(new Error('remote check failed'), { code });
      h.failStatusReadAfter = skip;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches).toEqual([]);
      h.statusReadError = null;
      if (human) h.humanRevision = 'after-human';
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch)).toEqual(archives ? [{ status: 'archived' }] : []);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only uses the per-card check when a legacy host rejects the task query', async () => {
    h.statusReadError = Object.assign(new Error('Card does not exist'), { code: 'NOT_FOUND' });
    expect(await leaveAfterSeeing()).toEqual([{ status: 'archived' }]);
  });

  it('archives silently and offers undo once the host still allows it and nothing would be lost', async () => {
    expect(await leaveAfterSeeing()).toEqual([{ status: 'archived' }]);
    expect(h.undo).toHaveBeenCalledWith('Fix login', expect.any(Function));
    expect(h.sessions).toEqual([]);
    h.undo.mock.calls[0][1]();
    expect(patches[1]).toMatchObject({ session: { id: 's' }, patch: { status: 'active' } });
    await settle();
    expect(await leaveAfterSeeing(false)).toEqual([{ status: 'archived' }]);
    h.hostAuto = 'opted-out';
    expect(await leaveAfterSeeing(false)).toEqual([]);
  });

  it('never auto-archives a pinned session on mobile leave', async () => {
    const pinnedSession = { ...session, pinnedAt: '2026-12-30T00:00:00.000Z' };
    h.sessions = [pinnedSession];
    patches.length = 0;
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(() => {
      useTaskAutoArchive({ session: pinnedSession as never, deviceId: 'mac', invoke: invoke as never, enabled: true,
        historyLoaded: true, messages: [] as never, archive: () => {}, patchSession: patchSession as never });
      return null;
    })));
    taskAutoArchive.setArmed('s', 'card', true);
    await act(async () => root.unmount());
    await settle();
    expect(patches).toEqual([]);
  });

  it('aborts mobile auto-archive when the host reports the session was pinned after leaving', async () => {
    invoke.mockImplementationOnce(async () => h.preview)
      .mockImplementationOnce(async () => ({ id: session.id, status: 'active', pinnedAt: '2026-12-30T00:00:00.000Z' }));
    h.sessions = [];
    patches.length = 0;
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page, { id: 's' })));
    taskAutoArchive.setArmed('s', 'card', true);
    await act(async () => root.unmount());
    await settle();
    expect(patches).toEqual([]);
  });

  it('archives the task left by an in-place switch to another task', async () => {
    patches.length = 0;
    h.sessions = [session];
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page, { id: 's' })));
    taskAutoArchive.setArmed('s', 'card', true);
    await act(async () => root.render(createElement(Page, { id: 'other' })));
    await settle();
    expect(patches.map(({ session: target, patch }) => [target.id, patch.status])).toEqual([['s', 'archived']]);
    await act(async () => root.unmount());
  });

  it('keeps a pending auto-archive through internal messages and cancels it for a real one', async () => {
    const row = (clientId: string, agentMeta: Record<string, unknown> | null) => ({ role: 'user', clientId, agentMeta });
    const root = createRoot(document.createElement('div'));
    const render = (messages: unknown[]) => act(async () => root.render(createElement(Page, { id: 's', messages })));
    const before = [row('u1', null)];
    await render(before);
    taskAutoArchive.setArmed('s', 'card', true);
    for (const [i, meta] of [
      { origin: { kind: 'session', senderSessionId: 'other' } },
      { origin: { kind: 'orca', senderSessionId: 'lead' } },
      { origin: { kind: 'scheduler', scheduleId: 'daily' } },
      { autoResume: true },
      { parentToolUseId: 'toolu_01abc' },
      { sourcePlugin: { pluginId: 'cindy-github' } },
    ].entries()) {
      await render([...before, row(`internal-${i}`, meta)]);
      expect(taskAutoArchive.getState('s')).toBe('pending');
    }
    await render([...before, row('hook', { origin: { kind: 'scheduler', scheduleId: 'hook:slack' } })]);
    expect(taskAutoArchive.getState('s')).toBe('cancelled');
    await act(async () => root.unmount());
  });

  it('treats a blur to another task as leaving, and a blur to a non-task screen as staying', async () => {
    const root = createRoot(document.createElement('div'));
    const render = () => act(async () => root.render(createElement(Page, { id: 's' })));
    patches.length = 0;
    h.sessions = [session];
    await render();
    taskAutoArchive.setArmed('s', 'card', true);
    Object.assign(h, { focused: false, pathname: '/files/s' });
    await render();
    await settle();
    expect(patches).toEqual([]);
    expect(taskAutoArchive.getState('s')).toBe('pending');
    Object.assign(h, { focused: false, pathname: '/sessions/other' });
    await render();
    await settle();
    expect(patches.map(({ patch }) => patch)).toEqual([{ status: 'archived' }]);
    h.pathname = '/files/other';
    await render();
    expect(taskAutoArchive.getState('s')).toBe('inactive');
    await act(async () => root.unmount());
  });

  it('continues the merge check when the next task pushes a file screen', async () => {
    vi.useFakeTimers();
    try {
      patches.length = 0;
      h.sessions = [session];
      h.hostAuto = 'waiting';
      const root = createRoot(document.createElement('div'));
      const render = () => act(async () => root.render(createElement(Page, { id: 's' })));
      await render();
      Object.assign(h, { focused: false, pathname: '/sessions/other' });
      await render();
      h.pathname = '/files/other';
      await render();
      h.hostAuto = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch)).toEqual([{ status: 'archived' }]);
      await act(async () => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cancel a departed task when its mounted page loses cached messages', async () => {
    vi.useFakeTimers();
    try {
      patches.length = 0;
      h.sessions = [session];
      h.bound = ['PR follow-up'];
      const root = createRoot(document.createElement('div'));
      const render = (messages: unknown[]) => act(async () => root.render(createElement(Page, { id: 's', messages })));
      const messages = [{ role: 'user', clientId: 'history' }];
      await render(messages);
      taskAutoArchive.setArmed('s', 'card', true);
      Object.assign(h, { focused: false, pathname: '/sessions/other' });
      await render(messages);
      await render([]);
      expect(patches).toEqual([]);
      h.bound = [];
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(patches.map(({ patch }) => patch.status)).toEqual(['archived']);
      await act(async () => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up the archive when the user comes back to the task during the checks', async () => {
    const root = createRoot(document.createElement('div'));
    const render = () => act(async () => root.render(createElement(Page, { id: 's' })));
    patches.length = 0;
    h.sessions = [session];
    await render();
    taskAutoArchive.setArmed('s', 'card', true);
    let release!: () => void;
    h.gate = new Promise<void>((resolve) => { release = resolve; });
    Object.assign(h, { focused: false, pathname: '/sessions/other' });
    await render();
    Object.assign(h, { focused: true, pathname: '/sessions/s' });
    await render();
    release();
    await settle();
    expect(patches).toEqual([]);
    expect(taskAutoArchive.getState('s')).toBe('pending');
    await act(async () => root.unmount());
  });

  it('matches a re-linked stale shard row by canonicalDeviceId without redundant getSession RPCs', async () => {
    patches.length = 0;
    const relinked = { ...session, deviceLinkDeviceId: 'old-mac', canonicalDeviceId: 'mac' };
    h.sessions = [relinked];
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page, { id: 's' })));
    taskAutoArchive.setArmed('s', 'card', true);
    await act(async () => root.unmount());
    await settle();
    expect(patches.map(({ patch }) => patch)).toEqual([{ status: 'archived' }]);
    expect(invoke).not.toHaveBeenCalledWith('mac', 'local-db:sessions:get', ['s']);

    patches.length = 0;
    invoke.mockClear();
    h.sessions = [{ ...relinked, status: 'archived' }];
    const root2 = createRoot(document.createElement('div'));
    await act(async () => root2.render(createElement(Page, { id: 's' })));
    taskAutoArchive.setArmed('s', 'card', true);
    await act(async () => root2.unmount());
    await settle();
    expect(patches).toEqual([]);
    expect(invoke).not.toHaveBeenCalledWith('mac', 'local-db:sessions:get', ['s']);
  });

  it.each([
    ['the host no longer allows it (another PR reopened, IM took over)', () => { h.hostAuto = false; }],
    ['the card cannot be read again', () => { h.hostAuto = 'error'; }],
    ['bound automations are unconfirmed', () => { h.bound = null; }],
    ['an automation is bound', () => { h.bound = ['Daily']; }],
    ['the composer has a draft', () => { h.draft = 'half a reply'; }],
    ['the worktree is dirty', () => { h.preview = { hasWorktree: true, dirty: true }; }],
    ['the worktree has an active git operation', () => { h.preview = { hasWorktree: true, dirty: true, state: 'git-operation' }; }],
    ['the worktree check timed out', () => { h.preview = { hasWorktree: true, dirty: true, state: 'timed-out' }; }],
    ['the worktree check failed', () => { h.preview = { hasWorktree: true, dirty: true, state: 'check-failed' }; }],
    ['the worktree check omits boolean dirty on clean state', () => { h.preview = { hasWorktree: true, state: 'clean' } as unknown as typeof h.preview; }],
    ['the worktree check returns non-boolean dirty on clean state', () => { h.preview = { hasWorktree: true, dirty: 'false', state: 'clean' } as unknown as typeof h.preview; }],
    ['the worktree check contradicts dirty:true with state:clean', () => { h.preview = { hasWorktree: true, dirty: true, state: 'clean' }; }],
    ['the worktree check returns an empty object', () => { h.preview = {} as unknown as typeof h.preview; }],
    ['the worktree check fails', () => { h.preview = null; }],
    ['the task is running', () => { h.running = true; }],
  ])('keeps the task when %s', async (_case, arrange) => {
    arrange();
    expect(await leaveAfterSeeing()).toEqual([]);
    expect(h.undo).not.toHaveBeenCalled();
  });
});
