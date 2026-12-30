// @vitest-environment jsdom

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginTaskPrLink, SessionInfoMeta } from '../SessionInfoMeta';
import { emitPatch } from '@/lib/sessionsBus';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import type { SessionPrRef } from '@/lib/gitContext.types';
import type { PrStatusResult } from '@/lib/gitContext.types';

const removals = new Map<string, () => void>();
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {
  subscribeToMessageRemovals: (id: string, cb: () => void) => {
    removals.set(id, cb);
    return () => removals.delete(id);
  },
} }));

let status: PrStatusResult | undefined;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) =>
      opts?.count != null ? `${key}:${opts.count}` : key,
  }),
}));

vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ fetchStatusesForSession: vi.fn() }),
  usePrStatus: () => status,
}));

const prRef: SessionPrRef = {
  id: 'pr-ref-1',
  sessionId: 'session-1',
  owner: 'makecindy',
  repo: 'cindy',
  prNumber: 2818,
  url: 'https://github.com/makecindy/cindy/pull/2818',
  firstSeenAt: 0,
  lastSeenAt: 0,
};

afterEach(() => {
  cleanup();
  status = undefined;
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty('--sidebar');
  document.documentElement.style.removeProperty('--sidebar-item-active');
});

beforeEach(() => {
  document.documentElement.classList.add('dark');
});

describe('SessionInfoMeta PR 徽标', () => {
  describe('plugin reviews', () => {
    const review = {
      sessionId: 'one', ghostId: 'review', callId: 'a', updatedAt: 10, number: 7,
      status: 'open', url: 'https://reviews.example/7',
    };
    const plugin = {
      instanceKey: 'review', enabled: true, approval: { state: 'approved' },
      manifest: { id: 'review', name: 'Reviews', card: { externalLinks: true } },
    };
    const link = (sessionId: string) => createElement(PluginTaskPrLink, { sessionId, isActive: false });
    function host(connected = false) {
      setDataOwnerGeneration('owner');
      const stop = vi.fn();
      const listSync = vi.fn(() => ({ ghosts: [plugin] }));
      const openExternal = vi.fn().mockResolvedValue({ success: true });
      const listCardsBySession = vi.fn().mockResolvedValue({
        taskPrs: [review], ...(connected && { taskPrPlugins: [['review', 'Reviews']] }),
      });
      let push!: (payload: unknown) => void;
      let change!: (payload: unknown) => void;
      let notify!: (state: unknown) => void;
      const disconnect = vi.fn();
      const hostConnection = {
        client: 'desktop',
        onStateChanged: vi.fn((fn: typeof notify) => {
          notify = fn;
          fn({ status: 'connected', recovery: 1, connection: 1 });
          return disconnect;
        }),
      };
      let created!: (payload: unknown) => void;
      let deleted!: (payload: unknown) => void;
      const localDb = { messages: {
        onCreated: (fn: typeof created) => { created = fn; return () => {}; },
        onDeleted: (fn: typeof deleted) => { deleted = fn; return () => {}; },
      } };
      vi.stubGlobal('electronAPI', { localDb, openExternal, hostClientMode: connected, hostConnection, ghosts: {
        listCardsBySession, listSync,
        onCardUpdated: (fn: typeof push) => { push = fn; return stop; },
        onChanged: (fn: typeof change) => { change = fn; return () => {}; },
      } });
      return {
        stop, openExternal, listCardsBySession, listSync, disconnect, hostConnection,
        created: (message: unknown) => created({ sessionId: 'one', message }),
        deleted: () => deleted({ sessionId: 'one', clientId: 'a' }),
        recover: () => act(() => notify({ status: 'connected', recovery: 2, connection: 2, reason: 'history-lost' })),
        push: (html: string, overrides = {}) => act(() => push({ ...review, html, updatedAt: 12, ...overrides })),
        roster: (item: unknown) => act(() => change({ ghosts: [item] })),
      };
    }

    afterEach(() => {
      cleanup();
      __resetInstalledGhostsStoreForTest();
      setDataOwnerGeneration(null);
      vi.unstubAllGlobals();
    });

    it('batches mounted tasks and opens only the active declaration without selecting the task', async () => {
      const api = host();
      const click = vi.fn();
      const view = render(createElement('div', { onClick: click }, link('one'), link('two')));
      fireEvent.click(await screen.findByRole('button', { name: /Reviews #7.*open.*reviews.example/ }));
      expect(api.listCardsBySession).toHaveBeenCalledExactlyOnceWith({ taskPrSessionIds: ['one', 'two'] });
      expect(api.openExternal).toHaveBeenCalledWith(review.url);
      expect(click).not.toHaveBeenCalled();
      const html = '<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Review</a>';
      api.listCardsBySession.mockResolvedValueOnce({ taskPrs: [review, { ...review, callId: 'b' }] });
      api.push(html, { callId: 'b' });
      expect(screen.getByText('#7')).toBeTruthy();
      expect(await screen.findByRole('button', { name: /#8.*merged/ })).toBeTruthy();
      expect(api.listCardsBySession).toHaveBeenLastCalledWith({ taskPrSessionIds: ['one'] });
      api.push('<p>Withdrawn</p>', { callId: 'b', ghostId: 'other' });
      expect(screen.getByText('#8')).toBeTruthy();
      api.push('<p>Withdrawn</p>', { callId: 'b' });
      expect(screen.getByText('#7')).toBeTruthy();
      api.push(html);
      expect(screen.getByText('#8')).toBeTruthy();
      api.roster({ ...plugin, enabled: false });
      expect(screen.queryByRole('button')).toBeNull();
      api.roster({ ...plugin, manifest: { ...plugin.manifest, card: {} } });
      expect(screen.queryByRole('button')).toBeNull();
      api.roster(plugin);
      expect(screen.getByText('#8')).toBeTruthy();
      api.push('<p>Withdrawn</p>');
      api.push(html, { updatedAt: 11 });
      expect(screen.queryByRole('button')).toBeNull();
      view.unmount();
      expect(api.stop).toHaveBeenCalledTimes(1);
      expect(api.listCardsBySession).toHaveBeenCalledTimes(2);
    });

    it('uses one native review without querying plugin cards for GitHub or GitLab', () => {
      const api = host();
      for (const provider of ['github', 'gitlab'] as const) {
        const view = render(createElement(SessionInfoMeta, {
          pieces: [{ key: 'pr', text: '' }], prRef: { ...prRef, provider }, pluginPr: link('one'),
        }));
        expect(view.container.textContent).toBe(provider === 'github' ? '#2818' : '!2818');
        view.unmount();
      }
      expect(api.stop).not.toHaveBeenCalled();
      expect(api.listCardsBySession).not.toHaveBeenCalled();
    });

    it('drops rewound and cleared links, including stale reads and pushes for hidden cards', async () => {
      const api = host();
      const view = render(link('one'));
      await screen.findByText('#7');
      let resolve!: (value: unknown) => void;
      api.listCardsBySession.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValue({ taskPrs: [] });
      await act(async () => { removals.get('one')?.(); });
      expect(screen.queryByRole('button')).toBeNull();
      await act(async () => emitPatch('one', { clearedAt: new Date().toISOString() }));
      await act(async () => resolve({ taskPrs: [review] }));
      await act(async () => api.push('<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Review</a>'));
      expect(screen.queryByRole('button')).toBeNull();
      expect(api.listCardsBySession).toHaveBeenCalledTimes(4);
      view.unmount();
      expect(removals.size).toBe(0);
    });

    it('requires fresh visibility after deletion and handles a tool result arriving after the card', async () => {
      const api = host();
      render(link('one'));
      await screen.findByText('#7');
      api.listCardsBySession.mockResolvedValue({ taskPrs: [] });
      await act(async () => api.deleted());
      expect(screen.queryByRole('button')).toBeNull();
      await act(async () => api.push('<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Review</a>'));
      expect(screen.queryByRole('button')).toBeNull();
      await act(async () => api.created({ role: 'user', content: { xdt_card_id: 'a' } }));
      expect(api.listCardsBySession).toHaveBeenCalledTimes(3);
      api.listCardsBySession.mockResolvedValueOnce({ taskPrs: [{ ...review, number: 8, updatedAt: 12 }] });
      await act(async () => api.created({ role: 'tool_result', content: { xdt_card_id: 'a' } }));
      expect(screen.getByText('#8')).toBeTruthy();
    });

    it('batches up to 100 tasks and discards old links on Host recovery without polling', async () => {
      const api = host(true);
      const view = render(createElement('div', null, ...Array.from({ length: 101 }, (_, i) => link(i ? String(i) : 'one'))));
      await screen.findByText('#7');
      expect(api.listCardsBySession.mock.calls.map(([query]) => query.taskPrSessionIds.length)).toEqual([100, 1]);
      expect(api.hostConnection.onStateChanged).toHaveBeenCalledOnce();
      api.listCardsBySession.mockResolvedValue({ taskPrs: [] });
      api.recover();
      api.recover();
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledTimes(4));
      expect(screen.queryByText('#7')).toBeNull();
      view.unmount();
      expect(api.disconnect).toHaveBeenCalledOnce();
    });

    it('drops a persisted link when recovery missed plugin disable and keeps later roster changes live', async () => {
      const api = host(true);
      render(link('one'));
      await screen.findByText('#7');
      api.listCardsBySession.mockResolvedValue({ taskPrs: [review], taskPrPlugins: [] });
      await act(async () => { api.recover(); });
      expect(api.listCardsBySession).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('button')).toBeNull();
      api.push('<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Review</a>');
      expect(screen.queryByRole('button')).toBeNull();
      api.roster(plugin);
      expect(screen.getByText('#8')).toBeTruthy();
      api.roster({ ...plugin, approval: { state: 'invalid' } });
      expect(screen.queryByRole('button')).toBeNull();
      expect(api.listCardsBySession).toHaveBeenCalledTimes(2);
    });

    it('does not trust stale sync data before a Host snapshot and accepts a later grant', async () => {
      const api = host(true);
      api.listCardsBySession.mockResolvedValueOnce({ taskPrs: [review] });
      await act(async () => { render(link('one')); });
      expect(screen.queryByRole('button')).toBeNull();
      api.recover();
      await screen.findByText('#7');
      api.roster({ ...plugin, manifest: { ...plugin.manifest, card: {} } });
      expect(screen.queryByRole('button')).toBeNull();
      expect(api.listSync).not.toHaveBeenCalled();
    });

    it('keeps a newer revocation when the earlier recovery snapshot arrives late', async () => {
      const api = host(true);
      render(link('one'));
      await screen.findByText('#7');
      let resolve!: (value: unknown) => void;
      api.listCardsBySession.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      api.recover();
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledTimes(2));
      api.roster({ ...plugin, enabled: false });
      await act(async () => resolve({ taskPrs: [review], taskPrPlugins: [['review', 'Reviews']] }));
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('ignores a pre-recovery snapshot that finishes after the new read', async () => {
      const api = host(true);
      let resolve!: (value: unknown) => void;
      api.listCardsBySession.mockReturnValueOnce(new Promise(done => { resolve = done; }))
        .mockResolvedValueOnce({ taskPrs: [{ ...review, number: 9, status: 'merged' }], taskPrPlugins: [['review', 'Reviews']] });
      render(link('one'));
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledOnce());
      api.recover();
      await screen.findByText('#9');
      await act(async () => resolve({ taskPrs: [review] }));
      expect(screen.queryByText('#7')).toBeNull();
      expect(screen.getByText('#9')).toBeTruthy();
    });

    it('hides links until the retried Host batch confirms eligibility and keeps newer card pushes', async () => {
      const api = host(true);
      render(link('one'));
      await screen.findByText('#7');
      vi.useFakeTimers();
      try {
        api.listCardsBySession.mockRejectedValueOnce(new Error('CONNECTION_FAILED'));
        await act(async () => { api.recover(); });
        api.push('<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Review</a>');
        expect(screen.queryByRole('button')).toBeNull();
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        expect(screen.getByText('#8')).toBeTruthy();
        expect(api.listCardsBySession).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('retries a failed initial batch only once and skips unmounted rows', async () => {
      vi.useFakeTimers();
      try {
        const api = host();
        api.listCardsBySession.mockRejectedValue(new Error('offline'));
        const first = render(link('one'));
        render(link('two'));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        first.unmount();
        await act(async () => vi.advanceTimersByTimeAsync(10000));
        expect(api.listCardsBySession).toHaveBeenCalledTimes(2);
        expect(api.listCardsBySession).toHaveBeenLastCalledWith({ taskPrSessionIds: ['two'] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('never revives a withdrawn declaration from a delayed snapshot', async () => {
      const api = host();
      let resolve!: (value: unknown) => void;
      api.listCardsBySession.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      render(link('one'));
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledOnce());
      api.push('<p>Withdrawn</p>');
      await act(async () => resolve({ taskPrs: [review] }));
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('discards history for a previous data owner even when the task id is reused', async () => {
      const api = host();
      let resolve!: (value: unknown) => void;
      api.listCardsBySession.mockReturnValueOnce(new Promise(done => { resolve = done; }))
        .mockResolvedValueOnce({ taskPrs: [] });
      render(link('one'));
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledOnce());
      act(() => setDataOwnerGeneration('different'));
      await waitFor(() => expect(api.listCardsBySession).toHaveBeenCalledTimes(2));
      await act(async () => resolve({ taskPrs: [review] }));
      expect(screen.queryByRole('button')).toBeNull();
    });
  });

  it('open + 未解决 thread 时打角点,夜间未选中用深表面绿', () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'open',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 3,
    };

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
        isActive: false,
      }),
    );

    expect(screen.getByText('#2818')).toBeTruthy();
    expect(screen.getByTitle(/unresolved:3/)).toBeTruthy();
    const icon = container.querySelector('svg');
    expect(icon).toBeTruthy();
    expect((icon as SVGElement).style.color).toBe('var(--pr-open-on-dark)');
    expect(container.querySelector('[aria-hidden].rounded-full')).toBeTruthy();
  });

  it('夜间选中改走浅表面绿', () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'open',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 0,
    };

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
        isActive: true,
      }),
    );

    const icon = container.querySelector('svg');
    expect((icon as SVGElement).style.color).toBe('var(--pr-open-on-light)');
    expect(container.querySelector('[aria-hidden].rounded-full')).toBeNull();
  });

  it('merged 即使还有 thread 或失败检查也不打点', () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'merged',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 2,
      checks: { total: 3, passed: 1, failed: 2, pending: 0, skipped: 0 },
    };

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
      }),
    );

    expect(container.querySelector('[aria-hidden].rounded-full')).toBeNull();
  });

  it('open/draft 仅有 CI 检查失败时打同款角点并在 hover title 显示失败数', () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'open',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 0,
      checks: { total: 4, passed: 2, failed: 2, pending: 0, skipped: 0 },
    };

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
        isActive: false,
      }),
    );

    const badge = screen.getByTitle(/checksFailed:2/);
    expect(badge.getAttribute('title')).not.toContain('unresolved');
    expect(container.querySelector('[aria-hidden].rounded-full')).toBeTruthy();
  });

  it('同时存在未解决评论和 CI 检查失败时 hover title 两项并列且共用单一角点', () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'draft',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 1,
      checks: { total: 3, passed: 0, failed: 3, pending: 0, skipped: 0 },
    };

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
        isActive: false,
      }),
    );

    const badge = screen.getByTitle(/unresolved:1.*checksFailed:3/);
    expect(badge).toBeTruthy();
    expect(container.querySelectorAll('[aria-hidden].rounded-full')).toHaveLength(1);
  });

  it('同模式切主题只改 data-theme 时重读选中表面', async () => {
    status = {
      ok: true,
      owner: prRef.owner,
      repo: prRef.repo,
      prNumber: prRef.prNumber,
      status: 'open',
      title: 'demo',
      htmlUrl: prRef.url,
      branch: 'feat/demo',
      unresolvedCount: 0,
    };
    document.documentElement.style.setProperty('--sidebar-item-active', '0.0 0.0% 93.3%');

    const { container } = render(
      createElement(SessionInfoMeta, {
        pieces: [{ key: 'pr', text: '' }],
        prRef,
        isActive: true,
      }),
    );
    expect((container.querySelector('svg') as SVGElement).style.color).toBe(
      'var(--pr-open-on-light)',
    );

    document.documentElement.style.setProperty('--sidebar-item-active', '0.0 0.0% 18.0%');
    document.documentElement.dataset.theme = 'monokai-pro';

    await waitFor(() => {
      expect((container.querySelector('svg') as SVGElement).style.color).toBe(
        'var(--pr-open-on-dark)',
      );
    });
  });
});
