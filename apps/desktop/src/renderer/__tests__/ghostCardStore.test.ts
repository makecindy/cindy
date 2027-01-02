// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __resetGhostCardStoreForTest,
  ensureCard,
  ensureSessionCards,
  getGhostCardEntry,
  getGhostCardPending,
  getGhostCardSnapshot,
  ingestCardPending,
  ingestCardPush,
  refreshGhostCardPending,
  retainLocalCardSession,
  subscribeGhostCards,
  WORKING_CARD_PROTECT_TTL_MS,
} from '@/cindy-brain/ghostCardStore';

import { markGhostCardSuperseded } from '@cindy/maker-shared/ghost-card-form';
import type { GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { findSessionPrCard, projectPrCard } from '@/cindy-brain/useSessionPrCard';

type GetCardResult = { card: { ghostId: string; html: string; height: number } | null };
type ListResult = { cards: Array<{ callId: string; ghostId: string; html: string; height: number }> };

function mockApi(
  getCard?: (id: string) => Promise<GetCardResult>,
  listCardsBySession?: (id: string) => Promise<ListResult>,
) {
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    ghosts: {
      onCardUpdated: vi.fn(() => () => {}),
      ...(getCard ? { getCard } : {}),
      ...(listCardsBySession ? { listCardsBySession } : {}),
    },
  };
}

afterEach(() => {
  __resetGhostCardStoreForTest();
  ownerTesting.reset();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const push = (callId: string, over: Partial<Parameters<typeof ingestCardPush>[0]> = {}) => ({
  callId,
  ghostId: 'g1',
  toolUseId: null,
  html: '<p>x</p>',
  height: 240,
  ...over,
});

function attachPendingHost(getCardPendingSnapshot: () => Promise<Record<string, GhostCardPendingView>>) {
  let publish!: (payload: { callId: string; pending: GhostCardPendingView | null }) => void;
  let connectionChanged: ((state: HostConnectionState) => void) | undefined;
  const observe = vi.fn((listener: (state: HostConnectionState) => void) => {
    connectionChanged = listener;
    return () => { connectionChanged = undefined; };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    hostClientMode: true,
    hostConnection: { client: 'desktop', onStateChanged: observe },
    ghosts: {
      onCardPending: (listener: typeof publish) => { publish = listener; },
      getCardPendingSnapshot,
    },
  };
  return {
    observe,
    publish: (payload: Parameters<typeof publish>[0]) => publish(payload),
    connectionChanged: (state: HostConnectionState) => connectionChanged?.(state),
  };
}

describe('ghostCardStore', () => {
  it.each(['done', 'rejected', 'account-change'] as const)('does not restore a late lock after %s', async outcome => {
    const read = Promise.withResolvers<Record<string, GhostCardPendingView>>();
    const view = { actionId: 'save', clickId: 'saveclick1', label: 'Saving', phase: 'slow' } as const;
    let publish!: (payload: { callId: string; pending: GhostCardPendingView | null }) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = { ghosts: {
      onCardPending: (listener: typeof publish) => { publish = listener; },
      getCardPendingSnapshot: vi.fn().mockResolvedValue({}).mockReturnValueOnce(Promise.resolve({})).mockReturnValueOnce(read.promise),
    } };
    subscribeGhostCards(vi.fn());
    const refresh = refreshGhostCardPending('card');
    const newer = outcome === 'rejected' ? { ...view, phase: 'rejected' as const, note: 'Declined' } : null;
    if (outcome === 'account-change') setDataOwnerGeneration('next', 1);
    else publish({ callId: 'card', pending: newer });
    read.resolve({ card: view, unrelated: view });
    expect(await refresh).toBe(outcome !== 'account-change');
    expect(getGhostCardPending('card')).toEqual(newer);
    expect(getGhostCardPending('unrelated')).toBeNull();
  });

  it('unlocks a card when a same-owner Host reconnect cannot replay its release', async () => {
    const { connectionChanged, publish } = attachPendingHost(async () => ({}));
    setDataOwnerGeneration('account', 1);
    subscribeGhostCards(vi.fn());
    connectionChanged({ status: 'connected', connection: 1, recovery: 1, reason: 'initial' });
    publish({ callId: 'card', pending: { actionId: 'save', clickId: 'saveclick1', label: 'Saving', phase: 'pending' } });
    expect(getGhostCardPending('card')?.phase).toBe('pending');

    connectionChanged({ status: 'disconnected', connection: 1, recovery: 1 });
    connectionChanged({ status: 'connected', connection: 2, recovery: 2, reason: 'history-lost' });

    await vi.waitFor(() => expect(getGhostCardPending('card')).toBeNull());
  });

  it.each(['newer push', 'failed snapshot', 'account change', 'newer connection'] as const)(
    'preserves the current card state after %s during Host recovery',
    async outcome => {
      const read = Promise.withResolvers<Record<string, GhostCardPendingView>>();
      const newer = { actionId: 'save', clickId: 'nextclick1', label: 'Saving', phase: 'pending' } as const;
      const snapshot = vi.fn().mockResolvedValueOnce({}).mockReturnValueOnce(read.promise).mockResolvedValue({ card: newer });
      const { connectionChanged, observe, publish } = attachPendingHost(snapshot);
      setDataOwnerGeneration('account', 1);
      subscribeGhostCards(vi.fn());
      subscribeGhostCards(vi.fn());
      expect(observe).toHaveBeenCalledTimes(1);
      connectionChanged({ status: 'connected', connection: 1, recovery: 1, reason: 'initial' });
      const previous = { ...newer, clickId: 'firstclick1' };
      publish({ callId: 'card', pending: previous });

      connectionChanged({ status: 'disconnected', connection: 1, recovery: 1 });
      const recovered: HostConnectionState = { status: 'connected', connection: 2, recovery: 2, reason: 'history-lost' };
      connectionChanged(recovered);
      connectionChanged(recovered);
      expect(snapshot).toHaveBeenCalledTimes(2);
      if (outcome === 'newer push') {
        publish({ callId: 'card', pending: newer });
      } else if (outcome === 'account change') {
        setDataOwnerGeneration('next', 2);
      } else if (outcome === 'newer connection') {
        connectionChanged({ status: 'disconnected', connection: 2, recovery: 2 });
        connectionChanged({ status: 'connected', connection: 3, recovery: 3, reason: 'restarted' });
      }

      if (outcome === 'failed snapshot') read.reject(new Error('unsupported channel'));
      else read.resolve({});
      await read.promise.catch(() => undefined);
      expect(getGhostCardPending('card')).toEqual(outcome === 'failed snapshot' ? previous : newer);
    },
  );

  describe.each(['full', 'targeted'] as const)('overlapping snapshots with the %s read settling first', first => {
    const older = { actionId: 'save', clickId: 'firstclick1', label: 'Saving', phase: 'unconfirmed' } as const;
    const newer = { ...older, clickId: 'nextclick1', phase: 'pending' } as const;
    const connected = (connection: number): HostConnectionState =>
      ({ status: 'connected', connection, recovery: connection, reason: connection === 1 ? 'initial' : 'history-lost' });

    function overlap(recovering = false) {
      const full = Promise.withResolvers<Record<string, GhostCardPendingView>>();
      const targeted = Promise.withResolvers<Record<string, GhostCardPendingView>>();
      const snapshot = vi.fn();
      if (recovering) snapshot.mockResolvedValueOnce({});
      snapshot.mockReturnValueOnce(full.promise).mockReturnValueOnce(targeted.promise).mockResolvedValue({});
      const host = attachPendingHost(snapshot);
      setDataOwnerGeneration('account', 1);
      subscribeGhostCards(vi.fn());
      host.connectionChanged(connected(1));
      if (recovering) {
        host.publish({ callId: 'card', pending: older });
        host.connectionChanged({ status: 'disconnected', connection: 1, recovery: 1 });
        host.connectionChanged(connected(2));
      }
      const refresh = refreshGhostCardPending('card');
      expect(snapshot).toHaveBeenCalledTimes(recovering ? 3 : 2);
      const settle = async (finishFull: () => void, finishTargeted: () => void) => {
        const steps = first === 'full' ? [finishFull, finishTargeted] : [finishTargeted, finishFull];
        for (const step of steps) {
          step();
          await new Promise(resolve => setTimeout(resolve));
        }
        return refresh;
      };
      return { ...host, full, targeted, settle };
    }

    it.each([false, true])('keeps the later read over the older view (recovering: %s)', async recovering => {
      const { full, targeted, settle } = overlap(recovering);
      expect(await settle(() => full.resolve({ card: older, other: older }), () => targeted.resolve({ card: newer }))).toBe(true);
      expect(getGhostCardPending('card')).toEqual(newer);
      expect(getGhostCardPending('other')).toEqual(older);
    });

    it('keeps the later lock when the recovery read predates it', async () => {
      const { full, targeted, settle } = overlap(true);
      expect(await settle(() => full.resolve({}), () => targeted.resolve({ card: newer }))).toBe(true);
      expect(getGhostCardPending('card')).toEqual(newer);
    });

    it.each([{ ...newer, phase: 'rejected' as const }, null])('keeps a live push over both reads (%o)', async pending => {
      const { full, publish, targeted, settle } = overlap();
      publish({ callId: 'card', pending });
      await settle(() => full.resolve({ card: older }), () => targeted.resolve({ card: newer }));
      expect(getGhostCardPending('card')).toEqual(pending);
    });

    it.each(['full', 'targeted'] as const)('uses the surviving view when the %s read fails', async failed => {
      const { full, targeted, settle } = overlap();
      const error = new Error('unavailable');
      expect(await settle(
        () => failed === 'full' ? full.reject(error) : full.resolve({ card: older }),
        () => failed === 'targeted' ? targeted.reject(error) : targeted.resolve({ card: newer }),
      )).toBe(failed === 'full');
      expect(getGhostCardPending('card')).toEqual(failed === 'full' ? newer : older);
    });

    it.each(['account change', 'reconnect'] as const)('drops both reads after %s', async change => {
      const { connectionChanged, full, targeted, settle } = overlap();
      if (change === 'account change') setDataOwnerGeneration('next', 2);
      else {
        connectionChanged({ status: 'disconnected', connection: 1, recovery: 1 });
        connectionChanged(connected(2));
      }
      expect(await settle(() => full.resolve({ card: older }), () => targeted.resolve({ card: newer }))).toBe(false);
      expect(getGhostCardPending('card')).toBeNull();
    });
  });

  it.each(['rejected', 'unconfirmed'] as const)('ignores legacy locks and old %s records on a failed retry', async phase => {
    const view = { actionId: 'save', clickId: 'previous1', label: 'Saving', phase };
    (window as unknown as { electronAPI: unknown }).electronAPI = { ghosts: {
      onCardPending: vi.fn(),
      getCardPendingSnapshot: async () => ({ card: view, legacy: { actionId: 'save', clickId: 'legacy123', phase: 'pending' } }),
    } };
    expect(await refreshGhostCardPending('card')).toBe(false);
    expect(await refreshGhostCardPending('legacy')).toBe(false);
    expect(getGhostCardPending('card')).toBeNull();
    expect(getGhostCardPending('legacy')).toBeNull();
  });

  it.each(['slow', null] as const)('merges unaffected snapshot cards after a %s push', async (phase) => {
    const snapshot = Promise.withResolvers<Record<string, GhostCardPendingView>>();
    const view = { actionId: 'pr:publish', clickId: 'initial', phase: 'pending' } as const;
    const newer = phase ? { ...view, phase } : null;
    let pushPending!: (payload: { callId: string; pending: GhostCardPendingView | null }) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = { ghosts: {
      onCardPending: (listener: typeof pushPending) => { pushPending = listener; },
      getCardPendingSnapshot: () => snapshot.promise,
    } };
    subscribeGhostCards(vi.fn());
    pushPending({ callId: 'second', pending: newer });
    snapshot.resolve({ first: view, second: view });
    await snapshot.promise;
    expect(getGhostCardPending('first')).toEqual(view);
    expect(getGhostCardPending('second')).toEqual(newer);
  });

  it('clears pending views and reloads the snapshot when the renderer changes accounts', async () => {
    const oldSnapshot = Promise.withResolvers<Record<string, GhostCardPendingView>>();
    const nextSnapshot = Promise.withResolvers<Record<string, GhostCardPendingView>>();
    const view = { actionId: 'pr:publish', clickId: 'initial', phase: 'slow' } as const;
    let pushPending!: (payload: { callId: string; pending: GhostCardPendingView | null }) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = { ghosts: {
      onCardPending: (listener: typeof pushPending) => { pushPending = listener; },
      getCardPendingSnapshot: vi.fn().mockReturnValueOnce(oldSnapshot.promise).mockReturnValueOnce(nextSnapshot.promise),
    } };
    setDataOwnerGeneration('first', 1);
    subscribeGhostCards(vi.fn());
    pushPending({ callId: 'old-pushed', pending: view });
    expect(getGhostCardPending('old-pushed')).toEqual(view);
    setDataOwnerGeneration('second', 2);
    oldSnapshot.resolve({ 'old-snapshot': view });
    nextSnapshot.resolve({ 'new-snapshot': view });
    await nextSnapshot.promise;
    expect(getGhostCardPending('old-pushed')).toBeNull();
    expect(getGhostCardPending('old-snapshot')).toBeNull();
    expect(getGhostCardPending('new-snapshot')).toEqual(view);
  });

  describe('after the Host event history is lost', () => {
    type Views = Record<string, GhostCardPendingView>;
    const stale = { actionId: 'save', clickId: 'staleclick', label: 'Saving', phase: 'slow' } as const;
    const next = { ...stale, clickId: 'nextclick1', phase: 'pending' } as const;
    function connect(client: 'desktop' | 'browser' = 'desktop') {
      let push!: (payload: { callId: string; pending: GhostCardPendingView | null }) => void;
      let notify: (state: HostConnectionState) => void = () => {};
      let state: HostConnectionState = { status: 'connected', connection: 1, recovery: 1, reason: 'initial' };
      const read = vi.fn<() => Promise<Views>>().mockResolvedValueOnce({});
      const dispatchCardAction = vi.fn();
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        hostClientMode: true,
        hostConnection: { client, retry: vi.fn(), onStateChanged: (listener: typeof notify) => { notify = listener; listener(state); return () => {}; } },
        ghosts: { dispatchCardAction, getCardPendingSnapshot: read, onCardPending: (listener: typeof push) => { push = listener; } },
      };
      setDataOwnerGeneration('first', 1);
      subscribeGhostCards(vi.fn());
      const report = (change: Partial<HostConnectionState>) => { state = { ...state, ...change }; notify(state); };
      return {
        read, dispatchCardAction, report,
        push: (callId: string, pending: GhostCardPendingView | null) => push({ callId, pending }),
        reconnect: (reason?: HostConnectionState['reason']) => {
          report({ status: 'disconnected' });
          report({ status: 'connecting', connection: state.connection + 1 });
          report({ status: 'connected', ...(reason ? { reason, recovery: state.recovery + 1 } : {}) });
        },
        settle: () => new Promise(resolve => setTimeout(resolve, 0)),
      };
    }

    it.each(['restarted', 'history-lost', 'invalid-cursor', 'initial', 'legacy'] as const)('drops only locks the Host no longer has (%s)', async reason => {
      const c = connect();
      const refused = { ...stale, phase: 'rejected', note: 'Declined' } as const;
      c.push('gone', stale);
      c.push('active', stale);
      c.push('refused', refused);
      c.read.mockResolvedValueOnce({ active: stale, missed: next });
      c.reconnect(reason);
      await c.settle();
      expect(getGhostCardPending('gone')).toBeNull();
      expect(getGhostCardPending('active')).toEqual(stale);
      expect(getGhostCardPending('refused')).toEqual(refused);
      expect(getGhostCardPending('missed')).toEqual(next);
      expect(c.read).toHaveBeenCalledTimes(2);
      expect(c.dispatchCardAction).not.toHaveBeenCalled();
    });

    it('does not reread for a replayed reconnect, a repeated state or a browser client', async () => {
      const c = connect();
      c.push('card', stale);
      c.reconnect();
      c.report({});
      await c.settle();
      expect(c.read).toHaveBeenCalledTimes(1);
      expect(getGhostCardPending('card')).toEqual(stale);
      __resetGhostCardStoreForTest();
      const browser = connect('browser');
      browser.push('card', stale);
      browser.reconnect('restarted');
      await browser.settle();
      expect(browser.read).toHaveBeenCalledTimes(1);
      expect(getGhostCardPending('card')).toEqual(stale);
    });

    it.each([
      ['a new click', [next], {}, next],
      ['the same click', [stale], {}, stale],
      ['a finished and repeated click', [null, stale], {}, stale],
      ['a finished click', [null], { card: stale }, null],
    ] as const)('keeps %s pushed while the snapshot is in flight', async (_name, pushes, views, expected) => {
      const c = connect();
      const snapshot = Promise.withResolvers<Views>();
      c.push('card', stale);
      c.push('other', stale);
      c.read.mockReturnValueOnce(snapshot.promise);
      c.reconnect('restarted');
      for (const pending of pushes) c.push('card', pending);
      snapshot.resolve(views);
      await c.settle();
      expect(getGhostCardPending('card')).toEqual(expected);
      expect(getGhostCardPending('other')).toBeNull();
      c.push('other', next);
      expect(getGhostCardPending('other')).toEqual(next);
    });

    it('ignores snapshots requested before a later recovery', async () => {
      const c = connect();
      const [first, target, second] = [1, 2, 3].map(() => Promise.withResolvers<Views>());
      c.push('card', stale);
      c.read.mockReturnValueOnce(first!.promise).mockReturnValueOnce(target!.promise).mockReturnValueOnce(second!.promise);
      c.reconnect('restarted');
      const retry = refreshGhostCardPending('card');
      c.reconnect('restarted');
      second!.resolve({ active: next });
      await c.settle();
      first!.resolve({ card: stale });
      target!.resolve({ card: stale });
      expect(await retry).toBe(false);
      await c.settle();
      expect(getGhostCardPending('card')).toBeNull();
      expect(getGhostCardPending('active')).toEqual(next);
    });

    it.each(['rejected', 'empty'] as const)('keeps locks after a %s read and tries again on the next connection', async failure => {
      const c = connect();
      c.push('card', stale);
      if (failure === 'rejected') c.read.mockRejectedValueOnce(new Error('offline'));
      else c.read.mockResolvedValueOnce(null as unknown as Views);
      c.reconnect('restarted');
      await c.settle();
      expect(getGhostCardPending('card')).toEqual(stale);
      c.report({ status: 'disconnected' });
      c.report({ status: 'connecting', connection: 3 });
      expect(c.read).toHaveBeenCalledTimes(2);
      c.read.mockResolvedValueOnce({});
      c.report({ status: 'connected' });
      await c.settle();
      expect(getGhostCardPending('card')).toBeNull();
      c.reconnect();
      await c.settle();
      expect(c.read).toHaveBeenCalledTimes(3);
    });

    describe('diagnoses a failed recovery read', () => {
      const secret = 'private-card /private/path';
      const remote = (text: string) => new Error(`Error invoking remote method 'snapshot': ${text}`);
      const timeout = () => remote(`Error: [CONNECTION_TIMEOUT] ${secret}`);
      function observe() {
        const c = connect();
        const log = vi.fn();
        (window as unknown as { electronAPI: { logToMain: unknown } }).electronAPI.logToMain = log;
        const fail = async (error: unknown, reason?: HostConnectionState['reason']) => {
          c.read.mockRejectedValueOnce(error);
          c.reconnect(reason);
          await c.settle();
        };
        const failure = (phase: string, code: string) =>
          ['warn', 'ghost-card-store', `card pending recovery failed ${JSON.stringify({ phase, code })}`];
        const recovered = ['info', 'ghost-card-store', 'card pending recovery restored'];
        return { ...c, log, fail, failure, recovered };
      }

      it.each([
        ['a timeout', timeout(), 'CONNECTION_TIMEOUT'],
        ['an unlisted code', remote(`Error: [PRIVATE_CARD] ${secret}`), 'UNKNOWN'],
        ['a plain error', new Error(secret), 'UNKNOWN'],
        ['a thrown value', secret, 'UNKNOWN'],
      ])('records only a controlled code for %s and keeps the lock', async (_name, error, code) => {
        const c = observe();
        c.push('card', stale);
        await c.fail(error, 'restarted');
        expect(c.log.mock.calls).toEqual([c.failure('read', code)]);
        expect(getGhostCardPending('card')).toEqual(stale);
        expect(c.read).toHaveBeenCalledTimes(2);
      });

      it.each([null, [secret], secret])('records an unusable snapshot without its content (%#)', async views => {
        const c = observe();
        c.read.mockResolvedValueOnce(views as unknown as Views);
        c.reconnect('restarted');
        await c.settle();
        expect(c.log.mock.calls).toEqual([c.failure('validate', 'INVALID_SNAPSHOT')]);
      });

      it('separates a failure while applying the snapshot from a failed read', async () => {
        const c = observe();
        subscribeGhostCards(() => { throw new Error(secret); });
        c.read.mockResolvedValueOnce({ card: next });
        c.reconnect('restarted');
        await c.settle();
        expect(c.log.mock.calls).toEqual([c.failure('apply', 'UNKNOWN')]);
      });

      it('records state changes once and starts over after a success', async () => {
        const c = observe();
        await c.fail(timeout(), 'restarted');
        await c.fail(timeout());
        await c.fail(timeout(), 'history-lost');
        await c.fail(remote('Error: [CONNECTION_FAILED] offline'));
        c.read.mockResolvedValue({});
        c.reconnect();
        await c.settle();
        c.reconnect('restarted');
        await c.settle();
        await c.fail(timeout(), 'restarted');
        expect(c.log.mock.calls).toEqual([
          c.failure('read', 'CONNECTION_TIMEOUT'), c.failure('read', 'CONNECTION_FAILED'),
          c.recovered, c.failure('read', 'CONNECTION_TIMEOUT'),
        ]);
      });

      it('starts over without a restored record when the account changes', async () => {
        const c = observe();
        await c.fail(timeout(), 'restarted');
        c.read.mockResolvedValueOnce({});
        setDataOwnerGeneration('second', 2);
        await c.settle();
        await c.fail(timeout(), 'restarted');
        expect(c.log.mock.calls).toEqual([c.failure('read', 'CONNECTION_TIMEOUT'), c.failure('read', 'CONNECTION_TIMEOUT')]);
      });

      it.each([
        ['a local abort', new DOMException(secret, 'AbortError')],
        ['a forwarded abort', remote(`AbortError: ${secret}`)],
        ['a closed document', remote(`Error: [CONNECTION_CANCELLED] ${secret}`)],
        ['an account switch', remote(`Error: [OWNER_CHANGED] ${secret}`)],
      ])('ignores %s without ending the current failure state', async (_name, error) => {
        const c = observe();
        await c.fail(error, 'restarted');
        expect(c.log).not.toHaveBeenCalled();
        await c.fail(timeout());
        await c.fail(error);
        await c.fail(timeout());
        expect(c.log.mock.calls).toEqual([c.failure('read', 'CONNECTION_TIMEOUT')]);
      });

      it.each(['recovery', 'account'] as const)('ignores a failed read replaced by a new %s', async change => {
        const c = observe();
        const snapshot = Promise.withResolvers<Views>();
        c.read.mockReturnValueOnce(snapshot.promise).mockResolvedValue({});
        c.reconnect('restarted');
        if (change === 'recovery') c.reconnect('restarted');
        else setDataOwnerGeneration('second', 2);
        await c.settle();
        snapshot.reject(timeout());
        await c.settle();
        expect(c.log).not.toHaveBeenCalled();
      });
    });

    it('discards a recovery snapshot when the account returns to the same generation', async () => {
      const c = connect();
      const snapshot = Promise.withResolvers<Views>();
      c.push('card', stale);
      c.read.mockReturnValueOnce(snapshot.promise).mockResolvedValue({});
      c.reconnect('restarted');
      setDataOwnerGeneration('second', 2);
      setDataOwnerGeneration('first', 1);
      c.push('card', next);
      snapshot.resolve({ foreign: stale });
      await c.settle();
      expect(getGhostCardPending('card')).toEqual(next);
      expect(getGhostCardPending('foreign')).toBeNull();
    });
  });

  it.each([
    { sessionId: 'old', animatedHtml: '<b>live</b>', state: 'done' as const },
    { sessionId: 'old', animatedHtml: '<b>live</b>', state: null },
    { sessionId: null },
  ])(
    'reclaims finished historical pushes %o', async (extra) => {
      mockApi(async () => ({ card: { ghostId: 'g1', html: '<p>x</p>', height: 240 } }));
      for (let i = 0; i <= 512; i++) ingestCardPush(push(String(i), extra));
      await vi.waitFor(() => expect(getGhostCardEntry('0')).toBeUndefined());
      ensureCard('0', 'reopened');
      await vi.waitFor(() => expect(getGhostCardEntry('0')).toMatchObject({ status: 'ready', html: '<p>x</p>' }));
    },
  );

  it.each([true, false])('protects a fork reference across a racing push (%s)', async racing => {
    const saved = { ghostId: 'g1', html: '<p>x</p>', height: 240 };
    mockApi(async () => ({ card: saved }));
    const closeSource = retainLocalCardSession('source');
    const closeFork = retainLocalCardSession('fork');
    if (racing) ensureCard('shared', 'fork');
    ingestCardPush(push('shared', { sessionId: racing ? null : 'source' }));
    if (!racing) ensureCard('shared', 'fork');
    closeSource();
    for (let i = 0; i < 512; i++) ingestCardPush(push(String(i), { sessionId: 'fork' }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getGhostCardEntry('shared')?.status).toBe('ready');
    closeFork();
    await vi.waitFor(() => expect(getGhostCardEntry('shared')).toBeUndefined());
  });

  it('retries the history check without another push or view change', async () => {
    vi.useFakeTimers();
    try {
      let persisted = false;
      mockApi(async () => ({ card: persisted ? { ghostId: 'g1', html: '<p>x</p>', height: 240 } : null }));
      retainLocalCardSession('open');
      ingestCardPush(push('retry', { sessionId: 'closed' }));
      for (let i = 0; i < 512; i++) ingestCardPush(push(String(i), { sessionId: 'open' }));
      await vi.advanceTimersByTimeAsync(1);
      expect(getGhostCardEntry('retry')?.status).toBe('ready');
      persisted = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getGhostCardEntry('retry')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last visible view and restores evicted history after it closes', async () => {
    const rows = Array.from({ length: 512 }, (_, i) => ({
      callId: 'history-' + i, ghostId: 'g1', html: '<p>saved</p>', height: 80,
    }));
    const list = vi.fn(async () => ({ cards: rows }));
    mockApi(async () => ({ card: null }), list);
    ingestCardPush(push('unsaved', { sessionId: 'background', turnCard: true }));
    const closeTask = retainLocalCardSession('task');
    const closePreview = retainLocalCardSession('task');
    await vi.waitFor(() => expect(getGhostCardEntry('history-0')?.status).toBe('ready'));
    closeTask();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getGhostCardEntry('history-0')?.status).toBe('ready');
    closePreview();
    await vi.waitFor(() => expect(getGhostCardEntry('history-0')).toBeUndefined());
    expect(getGhostCardEntry('unsaved')?.status).toBe('ready');
    const closeAgain = retainLocalCardSession('task');
    await vi.waitFor(() => expect(getGhostCardEntry('history-0')?.status).toBe('ready'));
    expect(list).toHaveBeenCalledTimes(2);
    closeAgain();
  });

  it('reclaims stale unviewed working cards after WORKING_CARD_PROTECT_TTL_MS once persisted', async () => {
    vi.useFakeTimers();
    try {
      mockApi(async () => ({ card: { ghostId: 'g1', html: '<p>x</p>', height: 240 } }));
      ingestCardPush(push('stale-working', { sessionId: 'closed-session', state: 'working' }));
      for (let i = 0; i < 512; i += 1) ingestCardPush(push(`fill-${i}`, { sessionId: 'open-session' }));
      retainLocalCardSession('open-session');
      await vi.advanceTimersByTimeAsync(1);
      expect(getGhostCardEntry('stale-working')?.status).toBe('ready');

      await vi.advanceTimersByTimeAsync(WORKING_CARD_PROTECT_TTL_MS - 1_000);
      expect(getGhostCardEntry('stale-working')?.status).toBe('ready');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(getGhostCardEntry('stale-working')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('protects pending-locked working cards past WORKING_CARD_PROTECT_TTL_MS and reclaims after lock clears', async () => {
    vi.useFakeTimers();
    try {
      mockApi(async () => ({ card: { ghostId: 'g1', html: '<p>x</p>', height: 240 } }));
      ingestCardPush(push('locked-working', { sessionId: 'closed-session', state: 'working' }));
      ingestCardPending('locked-working', {
        actionId: 'save',
        clickId: 'click-1',
        label: 'Saving',
        phase: 'pending',
      });
      retainLocalCardSession('open-session');
      for (let i = 0; i < 512; i += 1) ingestCardPush(push(`fill-${i}`, { sessionId: 'open-session' }));

      await vi.advanceTimersByTimeAsync(WORKING_CARD_PROTECT_TTL_MS + 60_000);
      expect(getGhostCardEntry('locked-working')?.status).toBe('ready');

      ingestCardPending('locked-working', null);
      await vi.advanceTimersByTimeAsync(0);
      expect(getGhostCardEntry('locked-working')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reruns trim when a view releases while an earlier DB verification read is in flight', async () => {
    const verify = Promise.withResolvers<GetCardResult>();
    mockApi(async (id) => {
      if (id === 'in-flight') return verify.promise;
      return { card: { ghostId: 'g1', html: '<p>x</p>', height: 240 } };
    });
    const releaseViewed = retainLocalCardSession('viewed-session');
    ingestCardPush(push('viewed-card', { sessionId: 'viewed-session' }));
    ingestCardPush(push('in-flight', { sessionId: 'closed-session' }));
    const keepOpen = retainLocalCardSession('open-session');
    for (let i = 0; i < 512; i += 1) ingestCardPush(push(`fill-${i}`, { sessionId: 'open-session' }));
    await Promise.resolve();
    await Promise.resolve();

    releaseViewed();
    verify.resolve({ card: null });
    await vi.waitFor(() => expect(getGhostCardEntry('viewed-card')).toBeUndefined());
    keepOpen();
  });

  it('preserves the logical identity of an in-place plugin on its live card', () => {
    ingestCardPush(push('org', { ghostId: 'helper', logicalGhostId: '_ns__acme__helper', sessionId: 'session-a' }));
    expect(getGhostCardSnapshot().liveCards[0]).toMatchObject({
      ghostId: 'helper', logicalGhostId: '_ns__acme__helper', sessionId: 'session-a',
    });
  });

  it('推送入库:ready 条目 + 活卡登记;换海报只刷内容不重复登记', () => {
    ingestCardPush(push('c1', { toolUseId: 'tu1' }));
    let snap = getGhostCardSnapshot();
    expect(snap.byCallId.get('c1')).toMatchObject({ status: 'ready', html: '<p>x</p>' });
    expect(snap.liveCards).toHaveLength(1);
    expect(snap.liveCards[0]).toMatchObject({ callId: 'c1', toolUseId: 'tu1' });

    ingestCardPush(push('c1', { html: '<p>v2</p>' }));
    snap = getGhostCardSnapshot();
    expect(snap.byCallId.get('c1')).toMatchObject({ html: '<p>v2</p>' });
    expect(snap.liveCards).toHaveLength(1);
  });

  it('订阅者在推送时收到通知,version 递增', () => {
    const cb = vi.fn();
    const unsub = subscribeGhostCards(cb);
    const v0 = getGhostCardSnapshot().version;
    ingestCardPush(push('c1'));
    expect(cb).toHaveBeenCalledTimes(1);
    expect(getGhostCardSnapshot().version).toBe(v0 + 1);
    unsub();
    ingestCardPush(push('c2'));
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('ensureCard:命中 → ready;null → missing;幂等不重打', async () => {
    const getCard = vi.fn(async (id: string): Promise<GetCardResult> =>
      id === 'hit'
        ? { card: { ghostId: 'g1', html: '<p>db</p>', height: 300 } }
        : { card: null },
    );
    mockApi(getCard);

    ensureCard('hit');
    ensureCard('hit');
    ensureCard('miss');
    await vi.waitFor(() => {
      expect(getGhostCardSnapshot().byCallId.get('hit')).toMatchObject({
        status: 'ready',
        html: '<p>db</p>',
      });
      expect(getGhostCardSnapshot().byCallId.get('miss')).toEqual({ status: 'missing' });
    });
    expect(getCard).toHaveBeenCalledTimes(2);
    ensureCard('miss');
    expect(getCard).toHaveBeenCalledTimes(2);
  });

  it('取件在途时推送先到:ready 不被取件结果回退', async () => {
    let resolveGet: (r: GetCardResult) => void = () => {};
    mockApi(() => new Promise<GetCardResult>((r) => (resolveGet = r)));

    ensureCard('c1');
    ingestCardPush(push('c1', { html: '<p>live</p>' }));
    resolveGet({ card: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(getGhostCardSnapshot().byCallId.get('c1')).toMatchObject({
      status: 'ready',
      html: '<p>live</p>',
    });
  });

  it('无 electronAPI(测试/无桥环境)ensureCard 落 missing 不抛', () => {
    ensureCard('c1');
    expect(getGhostCardSnapshot().byCallId.get('c1')).toEqual({ status: 'missing' });
  });

  it('IPC 失败落 missing', async () => {
    mockApi(async () => Promise.reject(new Error('ipc down')));
    ensureCard('c1');
    await vi.waitFor(() => {
      expect(getGhostCardSnapshot().byCallId.get('c1')).toEqual({ status: 'missing' });
    });
  });
  it('权威实测高回填内存条目:ready 条目更新并广播,等值/非 ready 静默', async () => {
    const { noteCardMeasuredHeight } = await import('@/cindy-brain/ghostCardStore');
    ingestCardPush(push('c1', { height: 500 }));
    const cb = vi.fn();
    subscribeGhostCards(cb);
    noteCardMeasuredHeight('c1', 613);
    expect(getGhostCardSnapshot().byCallId.get('c1')).toMatchObject({ height: 613 });
    expect(cb).toHaveBeenCalledTimes(1);
    noteCardMeasuredHeight('c1', 613);
    expect(cb).toHaveBeenCalledTimes(1);
    noteCardMeasuredHeight('nope', 300);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('turn 级自绘卡(turnCard):只入卡库不进 liveCards 锚定池(review P1)', () => {
    ingestCardPush(push('msg-clientid', { turnCard: true }));
    const snap = getGhostCardSnapshot();
    expect(snap.byCallId.get('msg-clientid')).toMatchObject({ status: 'ready' });
    expect(snap.liveCards).toHaveLength(0);
    ingestCardPush(push('tool-call-id'));
    expect(getGhostCardSnapshot().liveCards).toHaveLength(1);
  });

  it('ensureSessionCards:批量灌 byCallId(含 turn 级自绘卡 callId=消息 clientId),幂等,不覆盖已 ready', async () => {
    const list = vi.fn(async (): Promise<ListResult> => ({
      cards: [
        { callId: 'tool-uuid', ghostId: 'g1', html: '<p>tool</p>', height: 200 },
        { callId: 'msg-clientid', ghostId: 'g2', html: '<p>自绘</p>', height: 180 },
      ],
    }));
    mockApi(undefined, list);
    ingestCardPush(push('msg-clientid', { ghostId: 'gX', html: '<p>live</p>' }));

    ensureSessionCards('s1');
    ensureSessionCards('s1');
    await vi.waitFor(() => {
      expect(getGhostCardEntry('tool-uuid')).toMatchObject({ status: 'ready', html: '<p>tool</p>' });
    });
    expect(getGhostCardEntry('msg-clientid')).toMatchObject({ status: 'ready', html: '<p>live</p>' });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('ensureSessionCards:取件失败允许重试(loadedSessions 回滚)', async () => {
    const list = vi
      .fn<() => Promise<ListResult>>()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValueOnce({ cards: [{ callId: 'c9', ghostId: 'g', html: '<p>ok</p>', height: 160 }] });
    mockApi(undefined, list as unknown as (id: string) => Promise<ListResult>);
    ensureSessionCards('s1');
    await vi.waitFor(() => {
      ensureSessionCards('s1');
      expect(getGhostCardEntry('c9')).toMatchObject({ status: 'ready' });
    });
  });
});

describe('PR popover card identity', () => {
  const html = '<div data-ghost-pr-status="Octo/repo#42">Following</div><button data-ghost-action="prui:settings" aria-label="PR 设置"></button>';
  it('keeps live updates on the original action identity and excludes other tasks and PRs', () => {
    ingestCardPush(push('mine', { sessionId: 'task-a', html }));
    ingestCardPush(push('foreign', { sessionId: 'task-b', html }));
    ingestCardPush(push('other-pr', { sessionId: 'task-a', html: html.replace('#42', '#43') }));
    const mine = findSessionPrCard(getGhostCardSnapshot(), 'task-a', 'github:github.com/octo/repo#42');
    expect(mine?.callId).toBe('mine');
    expect(projectPrCard(mine!.html, 'Following').settingsLabel).toBe('PR 设置');
    ingestCardPush(push('mine', { html: html.replace('Following', 'Stopped') }));
    expect(findSessionPrCard(getGhostCardSnapshot(), 'task-a', 'github:github.com/octo/repo#42')?.html).toContain('Stopped');
    expect(findSessionPrCard(getGhostCardSnapshot(), 'task-c', 'github:github.com/octo/repo#42')).toBeNull();
    ingestCardPush(push('replacement', { sessionId: 'task-a', html }));
    ingestCardPush(push('mine', { html: markGhostCardSuperseded(html, 'replacement') }));
    expect(findSessionPrCard(getGhostCardSnapshot(), 'task-a', 'github:github.com/octo/repo#42')?.callId).toBe('replacement');
  });
  it('recovers task ownership from history without overwriting a newer pushed card', async () => {
    mockApi(undefined, async () => ({ cards: [{ callId: 'mine', ghostId: 'g1', html, height: 240 }] }));
    ingestCardPush(push('mine', { html: html.replace('Following', 'Stopped') }));
    ensureSessionCards('task-a');
    await Promise.resolve();
    expect(findSessionPrCard(getGhostCardSnapshot(), 'task-a', 'github:github.com/octo/repo#42')).toMatchObject({
      callId: 'mine', html: html.replace('Following', 'Stopped'),
    });
  });
});

describe('PR popover presentation', () => {
  it('separates the existing controls from the duplicate card header and CI', async () => {
    const { default: cards } = await import('../../../scripts/fixtures/pr-popover/cards.json');
    const following = projectPrCard(cards['on-summary-task'], 'Following');
    const footer = document.createElement('div');
    footer.innerHTML = following.summaryHtml!;
    expect(footer.querySelector('[data-ghost-action="pr:stop"]')).not.toBeNull();
    const live = footer.querySelector('[data-ghost-live-label="Following"]');
    expect(live?.textContent).toBe('Following');
    expect(live?.querySelector('[data-ghost-live]')).not.toBeNull();
    expect(footer.querySelector('[data-ghost-pr-status]')).toBeNull();
    expect(footer.textContent).not.toContain('build(mobile)');
    expect(following.settingsHtml).toBeNull();
    const settings = projectPrCard(cards['off-settings-custom'], 'Following');
    const panel = document.createElement('div');
    panel.innerHTML = settings.settingsHtml!;
    expect(settings.settingsLabel).toBe('PR 设置');
    expect(panel.querySelector('[data-ghost-action="prset:modelPick"][data-ghost-model-select]')).not.toBeNull();
    expect(panel.querySelectorAll('[data-ghost-toggle]')).toHaveLength(3);
    expect(panel.querySelector('[data-ghost-action="pr:follow"]')).toBeNull();
    expect(settings.summaryHtml).not.toContain('prset:modelPick');
  });
  it('keeps a pending action visible even when the plugin temporarily removes buttons', () => {
    const pending = projectPrCard('<div data-ghost-pr-open-only="octo/repo#42" style="margin-left:auto">正在开启跟进…</div>', 'Following');
    expect(pending.summaryHtml).toContain('正在开启跟进…');
    expect(pending.settingsHtml).toBeNull();
  });
  it('shows the state and task link of a PR followed by another task', async () => {
    const { default: cards } = await import('../../../scripts/fixtures/pr-popover/cards.json');
    const reference = projectPrCard(cards['reference-task'], 'Following');
    const row = document.createElement('div');
    row.innerHTML = reference.summaryHtml!;
    expect(row.querySelector('.pr-summary-actions')?.textContent).toBe('其他任务正在跟进打开跟进任务 ↗');
    expect(row.querySelector('[data-ghost-action="pr:open-task"]')?.getAttribute('data-ghost-session-link'))
      .toBe('cindy://session/follow-task');
    expect(reference.settingsLabel).toBeNull();
  });

  it('preserves the full 3-scope settings container when marked with data-ghost-pr-settings', () => {
    const html = [
      '<div data-ghost-width="full">',
      '<button data-ghost-action="prui:settings" aria-label="收起 PR 设置"></button>',
      '<div data-ghost-pr-open-only="octo/repo#42" style="margin-left:auto"><button data-ghost-action="pr:follow" aria-label="自动跟进"></button></div>',
      '<div data-ghost-pr-open-only="octo/repo#42"><div data-ghost-pr-settings="PR 设置" style="border-top:1px solid var(--border-default);padding:12px 16px">',
      '<div class="scope-bar"><button data-ghost-action="prset:scope:pr" data-ghost-selected="">本 PR</button><button data-ghost-action="prset:scope:repo">本仓库</button><button data-ghost-action="prset:scope:global">所有任务</button></div>',
      '<button data-ghost-toggle="off" data-ghost-action="prset:autoMerge">全绿后自动合并</button>',
      '</div></div>',
      '</div>',
    ].join('');
    const projected = projectPrCard(html, 'Following');
    expect(projected.settingsLabel).toBe('PR 设置');
    expect(projected.summaryHtml).toContain('pr:follow');
    expect(projected.summaryHtml).not.toContain('prset:scope:pr');
    const panel = document.createElement('div');
    panel.innerHTML = projected.settingsHtml!;
    expect(panel.querySelector('[data-ghost-action="prset:scope:pr"]')).not.toBeNull();
    expect(panel.querySelector('[data-ghost-action="prset:autoMerge"]')).not.toBeNull();
  });

  it('parses card HTML in an inert DOMParser document while keeping hoisted head styles', () => {
    const createElementSpy = vi.spyOn(document, 'createElement');
    const html = [
      '<style>.card-style{color:red}</style>',
      '<img src="x" onerror="window.__prCardXssTriggered = true">',
      '<div data-ghost-pr-open-only="octo/repo#42" style="margin-left:auto"><button data-ghost-action="pr:follow">Follow</button></div>',
    ].join('');
    const projected = projectPrCard(html, 'Following');
    expect(createElementSpy).not.toHaveBeenCalled();
    expect((window as unknown as { __prCardXssTriggered?: boolean }).__prCardXssTriggered).toBeUndefined();
    expect(projected.summaryHtml).toContain('<style>.card-style{color:red}</style>');
    expect(projected.summaryHtml).toContain('data-ghost-action="pr:follow"');
    createElementSpy.mockRestore();
  });
});
