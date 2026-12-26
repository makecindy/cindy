import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import ts from 'typescript';
import * as React from 'react';
import { projectHistoryView } from '@cindy/maker-shared/message-window';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { messageReadingPosition } from '../session/messageReadingPosition';
import { clearRemoteHistoryViews, getRemoteHistoryView, mountRemoteHistoryView } from '../session/remoteHistoryViews';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';

const page = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function findNode<T extends ts.Node>(find: (node: ts.Node) => node is T): T {
  let result: T | undefined;
  function visit(node: ts.Node) {
    if (find(node)) result = node;
    ts.forEachChild(node, visit);
  }
  visit(page);
  if (!result) throw new Error('Missing production session behavior');
  return result;
}
function evaluate(expression: ts.Expression, bindings: Record<string, unknown>): any {
  const code = ts.transpileModule('const value = ' + expression.getText(page), { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  return new Function(...Object.keys(bindings), code + '\nreturn value;')(...Object.values(bindings));
}
function variable(name: string): ts.Expression {
  const declaration = findNode((node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && node.name.getText(page) === name);
  if (!declaration.initializer) throw new Error('Missing production initializer: ' + name);
  return declaration.initializer;
}
function callback(name: string, bindings: Record<string, unknown>): (...args: any[]) => any {
  const initializer = variable(name);
  if (!ts.isCallExpression(initializer)) throw new Error('Expected production useCallback: ' + name);
  return evaluate(initializer.arguments[0], bindings);
}
function effect(dependencies: string[], bindings: Record<string, unknown>): () => void {
  const call = findNode((node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect'
    && node.arguments.length > 1 && ts.isArrayLiteralExpression(node.arguments[1]) && node.arguments[1].elements.map(item => item.getText(page)).join(',') === dependencies.join(','));
  return evaluate(call.arguments[0], bindings);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function containingCondition(node: ts.Node): ts.ConditionalExpression {
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isConditionalExpression(current)) current = current.parent;
  if (!current) throw new Error('Missing production state branch');
  return current as ts.ConditionalExpression;
}

describe('mobile session page async controls', () => {
  it('replaces revoked shared content with the ended state and suppresses retry controls', () => {
    const ended = findNode((node): node is ts.JsxSelfClosingElement => ts.isJsxSelfClosingElement(node) && node.tagName.getText(page) === 'SharedTaskEndedState');
    const banner = findNode((node): node is ts.JsxSelfClosingElement => ts.isJsxSelfClosingElement(node) && node.tagName.getText(page) === 'ConnectionBanner');
    const replace = vi.fn();
    const bindings = { React, isSharedTaskAccessRevoked: true, ScrollView: 'ScrollView', SharedTaskEndedState: 'Ended',
      messageListTopOverlayHeight: 30, spacing: { lg: 16 }, router: { replace } };
    const tree = evaluate(containingCondition(ended), bindings);
    expect(tree.props.children.type).toBe('Ended');
    tree.props.children.props.onReturnToTasks();
    expect(replace).toHaveBeenCalledExactlyOnceWith('/devices');
    expect(evaluate(containingCondition(banner), bindings)).toBeNull();
  });

  it.each(['edited', 'withdrawn', 'unsent', 'no push'])('rolls back a failed queue removal without replacing newer input: %s', async (update) => {
    const sessionId = 'queue-rollback';
    const item = (clientId: string, text: string) => ({
      clientId, text, persistedContent: text, model: 'm', workingDir: '/project', createOpts: {},
      chatMessage: { clientId, role: 'user', content: text },
    });
    const original = item('a', 'old');
    const edited = item('a', 'new');
    const other = item('b', 'other');
    const failed = deferred<void>();
    const done = deferred<void>();
    const remove = vi.fn(async () => { await failed.promise; throw new Error('remove failed'); });
    const setError = vi.fn();
    let hidden: ReadonlySet<string> = new Set();
    const runOptimisticQueueAction = callback('runOptimisticQueueAction', {
      sessionId, remoteSessionStore, queueBusy: false, outboxConnectionDispatchBlocked: false,
      setQueueBusy: (busy: boolean) => { if (!busy) done.resolve(); },
      setError, formatRemoteError: (error: Error) => error.message,
    });
    const cancel = callback('removeQueueItem', {
      sessionId, remoteSessionStore, runOptimisticQueueAction, maker: { input: { remove } },
      setLocallyRemovedQueueClientIds: (apply: (ids: ReadonlySet<string>) => ReadonlySet<string>) => { hidden = apply(hidden); },
    });
    try {
      const read = () => remoteSessionStore.getInputProjection(sessionId);
      remoteSessionStore.setInputProjection(sessionId, { sessionId, pendingQueue: [original, other] });
      cancel('a');
      expect(remove).toHaveBeenCalledExactlyOnceWith(sessionId, 'a');
      expect(read().pendingQueue).toEqual([other]);
      expect(hidden.has('a')).toBe(true);
      if (update !== 'no push') {
        remoteSessionStore.applyRemotePush('pc', 'maker:input:projection', {
          sessionId, pendingQueue: update === 'edited' ? [other, edited] : [other],
          withdrawnQueueClientIds: update === 'withdrawn' ? ['a'] : [],
          unsentInputs: update === 'unsent' ? [{ item: edited, generation: 'g' }] : [],
        }, 1);
      }
      const before = read();
      const epoch = remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      failed.resolve();
      await done.promise;
      expect(setError).toHaveBeenLastCalledWith('remove failed');
      expect(hidden.has('a')).toBe(false);
      if (update === 'no push') {
        expect(read().pendingQueue).toEqual([original, other]);
      } else {
        expect(read().pendingQueue).toEqual(update === 'edited' ? [other, edited] : [other]);
        expect(read()).toBe(before);
        expect(remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId)).toBe(epoch);
      }
    } finally {
      remoteSessionStore.clear();
    }
  });

  it.each(['unchanged', 'sessionId', 'deviceId', 'accountProviderId'])('suppresses stale reset alerts when refresh changes %s', async (changed) => {
    const identity = { deviceId: 'd1', sessionId: 's1', accountProviderId: 'openai' };
    const scope = evaluate(variable('accountControlScope'), identity);
    const accountControlScopeRef = { current: scope };
    const refresh = deferred<void>();
    const alert = vi.fn();
    const clearRetry = vi.fn();
    const reset = callback('resetCodexRateLimits', { codexRateLimits: null, codexResetRetryKey: 'expired-offer', codexResetBusy: false,
      setCodexResetRetryKey: clearRetry, refreshAccountUsage: () => refresh.promise, accountControlScopeRef, accountControlScope: scope,
      Alert: { alert }, t: (key: string) => key });
    const pending = reset();
    expect(clearRetry).toHaveBeenCalledExactlyOnceWith(null);
    expect(alert).not.toHaveBeenCalled();
    if (changed !== 'unchanged') accountControlScopeRef.current = evaluate(variable('accountControlScope'), { ...identity, [changed]: 'changed' });
    refresh.resolve();
    await pending;
    if (changed === 'unchanged') expect(alert).toHaveBeenCalledExactlyOnceWith('session.screen.resetReconfirmTitle', 'session.screen.resetOfferExpired');
    else expect(alert).not.toHaveBeenCalled();
  });

  it.each([
    { result: { clientIds: ['part-1', '', null, 'part-2', 42] }, removed: ['part-1', 'part-2'] },
    { result: { clientIds: [] }, removed: ['requested'] },
    { result: {}, removed: ['requested'] },
  ])('applies the host deletion group, with legacy fallback: $removed', async ({ result, removed }) => {
    const hostResult = deferred<typeof result>();
    const removeMessages = vi.fn();
    const hostDelete = vi.fn(() => hostResult.promise);
    const busy = vi.fn();
    const alert = vi.fn();
    const remove = callback('deleteMessage', { deviceId: 'd1', sessionId: 's1', messageActionBusy: null,
      Alert: { alert }, t: (key: string) => key, maker: { deleteMessage: hostDelete },
      remoteSessionStore: { removeMessages, trackMessageDeletion: () => ({ confirms: () => false, retain: () => {}, release: () => {} }) },
      setMessageActionBusy: busy, setError: vi.fn() });
    remove('requested');
    expect(hostDelete).not.toHaveBeenCalled();
    const actions = alert.mock.calls[0][2] as { style: string; onPress?: () => void }[];
    actions.find(action => action.style === 'destructive')!.onPress!();
    expect(hostDelete).toHaveBeenCalledExactlyOnceWith('s1', 'requested');
    expect(removeMessages).not.toHaveBeenCalled();
    hostResult.resolve(result);
    await hostResult.promise;
    expect(removeMessages).toHaveBeenCalledExactlyOnceWith('s1', removed, 'd1');
    expect(busy.mock.calls).toEqual([[{ clientId: 'requested', kind: 'delete' }], [null]]);
  });

  it('resyncs once per recovered online connection without reloading on unchanged ticks', () => {
    const bindings = { connectionEpoch: 1, status: 'online', syncedConnectionEpochRef: { current: 1 }, latchOutboxTransportHold: vi.fn(), load: vi.fn() };
    const run = () => effect(['connectionEpoch', 'latchOutboxTransportHold', 'load', 'status'], bindings)();
    run();
    bindings.connectionEpoch = 2; bindings.status = 'offline'; run();
    expect(bindings.load).not.toHaveBeenCalled();
    bindings.status = 'online'; run(); run();
    expect(bindings.load).toHaveBeenCalledTimes(1);
    expect(bindings.latchOutboxTransportHold).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('resyncs only a same-device availability recovery and leaves initial or switched devices to mount', () => {
    const bindings = { deviceId: 'd1', targetAvailableDeviceRef: { current: null as string | null }, targetAvailableRef: { current: null as boolean | null },
      targetAvailableForDispatch: true as boolean | null, status: 'online', latchOutboxTransportHold: vi.fn(), load: vi.fn() };
    const run = () => effect(['deviceId', 'latchOutboxTransportHold', 'load', 'status', 'targetAvailableForDispatch'], bindings)();
    run(); run();
    bindings.deviceId = 'd2'; run();
    expect(bindings.load).not.toHaveBeenCalled();
    bindings.targetAvailableForDispatch = false; run();
    bindings.targetAvailableForDispatch = true; run(); run();
    expect(bindings.load).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('restricts fork and rewind actions for shared-task peers=%s', (shared) => {
    const forkAtMessage = vi.fn(); const previewRewindAtMessage = vi.fn();
    const bindings = { deviceId: 'd1', isSharedTaskPeer: () => shared, forkAtMessage, previewRewindAtMessage };
    for (const [prop, handler] of [['onForkMessage', forkAtMessage], ['onPreviewRewind', previewRewindAtMessage]] as const) {
      const attribute = findNode((node): node is ts.JsxAttribute => ts.isJsxAttribute(node) && node.name.getText(page) === prop);
      if (!attribute.initializer || !ts.isJsxExpression(attribute.initializer) || !attribute.initializer.expression) throw new Error('Missing page action binding: ' + prop);
      const action = evaluate(attribute.initializer.expression, bindings);
      if (shared) expect(action).toBeUndefined();
      else { action('m1'); expect(handler).toHaveBeenCalledExactlyOnceWith('m1'); }
    }
  });
});

describe('reading position across a requested deletion', () => {
  const device = 'reader';
  const session = 'task';
  const row = (id: string): RemoteMessage => ({ id: 'stored-' + id, clientId: id, sessionId: session, role: 'assistant',
    content: 'Text ' + id, toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z' });
  const all = ['q1', 'm1', 'q2', 'm2'];
  let hostRows: string[];
  let entry: ReturnType<typeof getRemoteHistoryView>;
  let unmount: () => void;
  let openSubscriptions: number;
  const load = (ids: string[]) => remoteSessionStore.setMessages(session, ids.map(row));
  const bookmark = () => messageReadingPosition(device, session).read();
  const save = () => {
    const value = { anchor: { key: 'message-m1', viewportOffset: -10 }, atEnd: false };
    messageReadingPosition(device, session).write(value);
    expect(bookmark()).toBe(value);
    return value;
  };
  const push = (clientIds: string[], clientId = 'm2', source = device) => {
    hostRows = hostRows.filter(id => !clientIds.includes(id));
    remoteSessionStore.applyRemotePush(source, 'local-db:messages:deleted', { sessionId: session, clientId, clientIds });
  };
  const track = (subscribe: (listener: () => void) => () => void) => (listener: () => void) => {
    const stop = subscribe(listener);
    openSubscriptions += 1;
    return () => { openSubscriptions -= 1; stop(); };
  };
  const request = () => {
    let resolve!: (value: { clientIds?: unknown }) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<{ clientIds?: unknown }>((yes, no) => { resolve = yes; reject = no; });
    const alert = vi.fn();
    const done = deferred<void>();
    callback('deleteMessage', { deviceId: device, sessionId: session, messageActionBusy: null, Alert: { alert },
      t: (key: string) => key, maker: { deleteMessage: () => result }, remoteSessionStore,
      setMessageActionBusy: (value: unknown) => { if (value === null) done.resolve(); }, setError: vi.fn(),
      isSessionRunningRemoteError: () => false, formatRemoteError: String })('m2');
    (alert.mock.calls[0][2] as { style: string; onPress?: () => void }[])
      .find(action => action.style === 'destructive')!.onPress!();
    return {
      reply: (clientIds?: unknown) => { resolve({ clientIds }); return done.promise; },
      fail: () => { reject(new Error('timed out')); return done.promise; },
    };
  };

  beforeEach(async () => {
    setMobileAuthOwner('first-reader');
    hostRows = [...all];
    load(all);
    const reader = {
      readHistoryView: vi.fn(async () => ({ version: 1 as const, items: projectHistoryView(hostRows.map(row), false),
        hasMore: false, nextCursor: null })),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    entry = getRemoteHistoryView(device, session, reader);
    unmount = mountRemoteHistoryView(entry, reader, true);
    await entry.view.refresh();
    remoteSessionStore.enterSessionMessageDetail(session);
    openSubscriptions = 0;
    const subscribeMessages = remoteSessionStore.subscribeSessionMessages.bind(remoteSessionStore);
    vi.spyOn(remoteSessionStore, 'subscribeSessionMessages')
      .mockImplementation((id, listener) => track(next => subscribeMessages(id, next))(listener));
    const subscribeView = entry.view.subscribe;
    vi.spyOn(entry.view, 'subscribe').mockImplementation(track(subscribeView));
    save();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    unmount();
    clearRemoteHistoryViews();
    remoteSessionStore.leaveSessionMessageDetail(session, 'detail-blur');
    load([]);
    setMobileAuthOwner(null);
  });

  it.each([
    { name: 'one message', pushed: ['m2'], returned: ['m2'] },
    { name: 'a group in another order', pushed: ['m2', 'q2'], returned: ['q2', 'm2'] },
    { name: 'a repeated push', pushed: ['m2'], returned: ['m2'], repeat: true },
    { name: 'an unloaded message', pushed: ['m2'], returned: ['m2'], unloaded: true },
  ])('keeps a position saved between the push and reply for $name', async ({ pushed, returned, repeat, unloaded }) => {
    if (unloaded) load([]);
    const pending = request();
    push(pushed);
    if (repeat) push(pushed);
    expect(bookmark()).toBeUndefined();
    await entry.view.refresh();
    const saved = save();
    const reset = vi.spyOn(entry.view, 'reset');
    await pending.reply(returned);
    expect(bookmark()).toBe(saved);
    expect(reset).toHaveBeenCalledTimes(1);
    await entry.view.refresh();
    expect(openSubscriptions).toBe(0);
  });

  it.each<[string, () => void | Promise<unknown>, unknown?]>([
    ['no push arrived', () => {}],
    ['no push arrived for an unloaded message', () => load([])],
    ['the reply has more messages', () => push(['m2']), ['m2', 'q2']],
    ['the push has more messages', () => push(['m2', 'q2'])],
    ['the reply has no group', () => push(['m2']), []],
    ['the reply group is malformed', () => push(['m2']), ['m2', null]],
    ['the push belongs to another request', () => push(['m2'], 'q2')],
    ['the push belongs to another device', async () => {
      hostRows = ['q1', 'm1', 'q2']; entry.view.reset(); await entry.view.refresh();
      push(['m2'], 'm2', 'other');
    }],
    ['the pushed group changed', () => { push(['m2', 'q2']); push(['m2']); }, ['m2', 'q2']],
    ['another deletion came first', () => { push(['q1'], 'q1'); push(['m2']); }],
    ['another deletion came later', () => { push(['m2']); push(['q1'], 'q1'); }],
    ['the message returned to the mirror', async () => { push(['m2']); await entry.view.refresh(); load(all); }],
    ['the message returned to the history view', async () => { push(['m2']); hostRows = [...all]; await entry.view.refresh(false, true); }],
    ['the message returned to the mirror and left', () => { push(['m2']); load(all); load(hostRows); }],
    ['the message returned to the history view and left', async () => {
      push(['m2']); hostRows = [...all]; await entry.view.refresh(false, true);
      hostRows = ['q1', 'm1', 'q2']; await entry.view.refresh(false, true);
    }],
    ['the account changed', () => { push(['m2']); setMobileAuthOwner('second-reader'); }],
    ['the page was left and reopened', () => {
      push(['m2']);
      remoteSessionStore.leaveSessionMessageDetail(session, 'detail-blur');
      remoteSessionStore.enterSessionMessageDetail(session);
    }],
  ])('clears the position on reply when %s', async (_name, interfere, returned = ['m2']) => {
    const pending = request();
    await interfere();
    save();
    await pending.reply(returned);
    expect(bookmark()).toBeUndefined();
    await entry.view.refresh();
    expect(openSubscriptions).toBe(0);
  });

  it('releases a failed request without vouching for the next one', async () => {
    const failed = request();
    push(['m2']);
    await failed.fail();
    await entry.view.refresh();
    expect(openSubscriptions).toBe(0);
    const next = request();
    save();
    await next.reply(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it.each([
    { name: 'one message', returned: ['m2'], pushed: ['m2'] },
    { name: 'a group in another order', returned: ['q2', 'm2'], pushed: ['m2', 'q2'] },
  ])('keeps a position saved after the reply for $name until the matching push arrives', async ({ returned, pushed }) => {
    const pending = request();
    hostRows = hostRows.filter(id => !pushed.includes(id));
    await pending.reply(returned);
    expect(bookmark()).toBeUndefined();
    await entry.view.refresh();
    expect(entry.view.getSnapshot().ready).toBe(true);
    const reset = vi.spyOn(entry.view, 'reset');
    const saved = save();
    push(pushed);
    expect(bookmark()).toBe(saved);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(entry.view.getSnapshot().ready).toBe(false);
    await entry.view.refresh();
    expect(openSubscriptions).toBe(0);
    push(['q1'], 'q1');
    expect(bookmark()).toBeUndefined();
  });

  it.each([
    ['the pushed group has more messages', () => push(['m2', 'q2'])],
    ['the pushed group belongs to another request', () => push(['m2'], 'q2')],
  ] as const)('clears a position saved after the reply when %s', async (_name, interfere) => {
    const pending = request();
    await pending.reply(['m2']);
    save();
    interfere();
    expect(bookmark()).toBeUndefined();
    expect(openSubscriptions).toBe(0);
  });

  it('stops vouching for a reply-first deletion after a push from another device', async () => {
    const pending = request();
    await pending.reply(['m2']);
    const saved = save();
    push(['m2'], 'm2', 'other');
    expect(bookmark()).toBe(saved);
    expect(openSubscriptions).toBe(0);
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('stops vouching for a reply-first deletion after a push from another session', async () => {
    const pending = request();
    await pending.reply(['m2']);
    const saved = save();
    remoteSessionStore.applyRemotePush(device, 'local-db:messages:deleted', {
      sessionId: 'other-task', clientId: 'm2', clientIds: ['m2'],
    });
    expect(bookmark()).toBe(saved);
    expect(openSubscriptions).toBe(0);
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('stops vouching for a reply-first deletion after the account changes', async () => {
    const pending = request();
    await pending.reply(['m2']);
    save();
    setMobileAuthOwner('second-reader');
    expect(openSubscriptions).toBe(0);
    save();
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('stops vouching for a reply-first deletion after the page is left', async () => {
    const pending = request();
    await pending.reply(['m2']);
    save();
    remoteSessionStore.leaveSessionMessageDetail(session, 'detail-blur');
    expect(openSubscriptions).toBe(0);
    save();
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('stops vouching for a reply-first deletion after the message returns', async () => {
    const pending = request();
    await pending.reply(['m2']);
    const saved = save();
    load(all);
    expect(openSubscriptions).toBe(0);
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('does not vouch for a reply-first deletion after the request failed', async () => {
    const failed = request();
    await failed.fail();
    expect(openSubscriptions).toBe(0);
    save();
    push(['m2']);
    expect(bookmark()).toBeUndefined();
  });

  it('releases a retained reply-first deletion when the push does not arrive in time', async () => {
    vi.useFakeTimers();
    try {
      const pending = request();
      await pending.reply(['m2']);
      expect(openSubscriptions).toBeGreaterThan(0);
      save();
      vi.advanceTimersByTime(60_000);
      expect(openSubscriptions).toBe(0);
      push(['m2']);
      expect(bookmark()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a request that never returns so a late reply cannot vouch for the push', async () => {
    vi.useFakeTimers();
    try {
      const pending = request();
      vi.advanceTimersByTime(60_000);
      await pending.reply(['m2']);
      save();
      push(['m2']);
      expect(bookmark()).toBeUndefined();
      expect(openSubscriptions).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
