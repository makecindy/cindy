// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { createRemoteSyncCoordinator, useRemoteSyncTask } from '@/device-link/remoteSyncTask';
import { describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { readHomeSessionList } from '@/session/homeDeviceSync';
import { readTeammateTasks } from '@/session/readTeammateTasks';
import { resolveVisibleConnectionError } from '@/components/connectionBannerVisibility';
import {
  resolveSessionMessageEmptyState,
  type SessionMessageEmptyStateInput,
  shouldSuppressEmptyMessageState,
  shouldSuppressRemoteListEmptyState,
} from '@/session/sessionEmptyState';
import { HistoryViewController } from '@cindy/maker-shared/message-window';
import zhMessages from '@/i18n/locales/zh-CN/message.json';

const detailSource = ts.createSourceFile('detail.tsx', readFileSync(
  resolve(process.cwd(), 'app/devices/[deviceId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let syncCode = '';
const detail = detailSource.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'DeviceDetailScreenContent');
const detailBody = detail?.body?.statements ?? [];
const declarations = (names: string[]) => detailBody.filter(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(item => names.includes(item.name.getText(detailSource))));
const effect = (text: string) => detailBody.find(node => ts.isExpressionStatement(node)
  && node.getText(detailSource).startsWith('useEffect(') && node.getText(detailSource).includes(text));

const presentation = new Map<string, string>();
const pendingPlaceholders: string[] = [];
function compileExpression(expression: ts.Expression) {
  return ts.transpileModule(`const result = ${expression.getText(detailSource)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText + '\nreturn result;';
}
function findSync(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer
    && ['effectiveError', 'suppressListEmptyState'].includes(node.name.getText(detailSource))) {
    presentation.set(node.name.getText(detailSource), compileExpression(node.initializer));
  }
  if (ts.isJsxAttribute(node) && node.name.getText(detailSource) === 'ListEmptyComponent'
    && node.initializer && ts.isJsxExpression(node.initializer)
    && node.initializer.expression && ts.isConditionalExpression(node.initializer.expression)) {
    pendingPlaceholders.push(compileExpression(node.initializer.expression.whenTrue));
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(detailSource) === 'syncSessions'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    syncCode = ts.transpileModule(`const sync = ${node.initializer.arguments[0].getText(detailSource)};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }
  ts.forEachChild(node, findSync);
}
findSync(detailSource);

it('uses the same visible failure for empty-state suppression and every pending placeholder', () => {
  const bindings: Record<string, unknown> = {
    error: '[DEVICE_UNRESPONSIVE] circuit open', deviceUnresponsive: true,
    resolveVisibleConnectionError, shouldSuppressRemoteListEmptyState,
    syncedListQueryScope: 'current', listQueryScope: 'current', loading: false,
    indexedSearch: { status: 'idle' }, React, RemoteListSyncingPlaceholder: 'syncing',
  };
  const evaluate = (code: string) => new Function(...Object.keys(bindings), code)(...Object.values(bindings));
  for (const [error, deviceUnresponsive, hasVisibleFailure] of [
    ['[DEVICE_UNRESPONSIVE] circuit open', true, false],
    ['[DEVICE_UNRESPONSIVE] circuit open', false, false],
    ['[INVOKE_TIMEOUT] timed out', false, false],
    ['[INTERNAL] failed', false, true],
  ] as const) {
    bindings.error = error;
    bindings.deviceUnresponsive = deviceUnresponsive;
    bindings.effectiveError = evaluate(presentation.get('effectiveError')!);
    expect(evaluate(presentation.get('suppressListEmptyState')!)).toBe(hasVisibleFailure);
    for (const code of pendingPlaceholders) {
      const element = evaluate(code);
      expect(element === null).toBe(hasVisibleFailure);
      if (element) expect(element.type).toBe('syncing');
    }
  }
});

it.each(['resolve', 'reject'])('keeps a new filter pending when the old request settles with %s', async (outcome) => {
  const firstScope = { deviceId: 'mac', filter: 'active' };
  const listQueryScopeRef = { current: firstScope };
  let finish!: (rows: unknown[]) => void;
  let fail!: (error: Error) => void;
  const invoke = vi.fn((_device: string, channel: string) => channel === 'local-db:sessions:list'
    ? new Promise<unknown[]>((yes, no) => { finish = yes; fail = no; })
    : Promise.resolve(channel === 'local-db:history:query'
      ? { ok: true, sessions: [] } : { collectionId: 'teammates', items: [] }));
  const published: unknown[][] = [];
  let syncedScope: unknown = null;
  let loading = false;
  let loadingRequest: object | null = null;
  let error: unknown = null;
  const compile = (listQueryScope: typeof firstScope) => {
    const bindings = {
      deviceId: 'mac', deviceName: 'Mac', listQueryScope, listQueryScopeRef,
      getListConnectionEpoch: () => 1,
      getMobileAuthOwner, isMobileAuthOwnerCurrent, readHomeSessionList, readTeammateTasks,
      requestedListFilter: listQueryScope.filter, automationScopeKey: null, includeScheduleHistory: false, statusFilter: listQueryScope.filter,
      remoteListStatusFilter: (filter: string) => filter,
      LIST_LIMIT: 200, invoke, subscribe: async () => undefined, getSubscriptionIdentity: () => 1,
      withTransientRemoteRetry: (read: () => Promise<unknown>) => read(),
      remoteSessionStore: {
        getHomeSessions: () => [],
        captureDeviceSessionListMutationEpoch: () => 0,
        isDeviceSessionListMutationEpochCurrent: () => true,
        setDeviceSessions: (_id: string, _name: string, rows: unknown[]) => {
          if (JSON.stringify(published.at(-1)) !== JSON.stringify(rows)) published.push(rows);
        },
      },
      remoteScheduleEventStore: { clearDeviceMirrorInvalidation: () => undefined },
      invalidateOfflineScheduleIndexFailureFor: () => undefined,
      isCurrentSessionScheduleIndex: () => true,
      loadSharedSessionScheduleIndex: async () => new Map(), maker: {}, canLoadScheduleIndex: () => true,
      setScheduleIndex: () => undefined, setLastSyncedAt: () => undefined,
      setSyncedListQueryScope: (value: unknown) => { syncedScope = value; },
      setLoading: (value: boolean) => { loading = value; },
      setListLoadingRequest: (next: object | ((current: object | null) => object | null)) => {
        loadingRequest = typeof next === 'function' ? next(loadingRequest) : next;
        loading = loadingRequest !== null;
      },
      setError: (value: unknown) => { error = value; }, formatRemoteError: String,
    };
    return new Function(...Object.keys(bindings), `${syncCode}\nreturn sync;`)(...Object.values(bindings)) as () => Promise<void>;
  };
  const oldRun = compile(firstScope)();
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledWith('mac', 'local-db:sessions:list', expect.any(Array));
  listQueryScopeRef.current = { deviceId: 'mac', filter: 'archived' };
  listQueryScopeRef.current = { ...firstScope };
  if (outcome === 'resolve') finish([]); else fail(new Error('old failure'));
  await oldRun;
  expect(published).toEqual([]);
  expect(syncedScope).toBeNull();
  expect(error).toBeNull();
  expect(loading).toBe(true);

  const currentRun = compile(listQueryScopeRef.current)();
  await Promise.resolve();
  finish([]);
  await currentRun;
  expect(published).toEqual([[]]);
  expect(syncedScope).toBe(listQueryScopeRef.current);
  expect(loading).toBe(false);
  expect(shouldSuppressRemoteListEmptyState({
    itemCount: 0, hasSyncedThisOpen: syncedScope === listQueryScopeRef.current, loading,
  })).toBe(false);
});

const base = {
  loading: false,
  showSyncingShell: false,
  messageCount: 0,
  hasSyncedThisOpen: false,
  remoteUnavailable: false,
};

describe('session message empty presentation', () => {
  const input: SessionMessageEmptyStateInput = {
    subscriptionIdentity: JSON.stringify(['d1', 's1', 1]), historyRead: null,
    historySnapshot: { ready: false, items: [] }, messageCount: 0,
    loading: false, showSyncingShell: false, remoteUnavailableReason: null,
    status: 'online', targetAvailable: true,
    historyNotCachedMessage: zhMessages.renderer.historyNotCached,
  };

  it('stays optimistic when only the phone link is stopped instead of blaming the computer', () => {
    expect(resolveSessionMessageEmptyState({ ...input, status: 'stopped' })).toEqual({
      syncingWhileEmpty: true, emptyMessage: undefined,
    });
  });

  it('honors an empty restored history cache on an offline cold reopen', async () => {
    const view = new HistoryViewController({
      page: async () => ({ version: 1 as const, items: [], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    view.setNetworkAvailable(false);
    await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true }));
    expect(resolveSessionMessageEmptyState({ ...input, status: 'online', targetAvailable: false, historySnapshot: view.getSnapshot() }))
      .toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
  });

  it.each([
    { status: 'connecting', presence: null, syncing: true, copy: undefined },
    { status: 'stopped', presence: false, syncing: true, copy: undefined },
    { status: 'online', presence: false, syncing: false, copy: '历史消息尚未缓存，连接电脑后同步' },
  ] as const)('distinguishes $status with presence=$presence from confirmed unavailability', ({ status, presence, syncing, copy }) => {
    expect(resolveSessionMessageEmptyState({ ...input, status, targetAvailable: presence }))
      .toEqual({ syncingWhileEmpty: syncing, emptyMessage: copy });
  });
});

describe('shouldSuppressEmptyMessageState', () => {
  it('suppresses the empty state on cold open before the first sync (0 msgs, not synced, online)', () => {
    expect(shouldSuppressEmptyMessageState(base)).toBe(true);
  });

  it('shows the empty state once a sync completed and the session is genuinely empty', () => {
    expect(shouldSuppressEmptyMessageState({ ...base, hasSyncedThisOpen: true })).toBe(false);
  });

  it('does not suppress when there is content', () => {
    expect(shouldSuppressEmptyMessageState({ ...base, messageCount: 80 })).toBe(false);
    expect(shouldSuppressEmptyMessageState({ ...base, messageCount: 80, hasSyncedThisOpen: true })).toBe(false);
  });

  it('does not suppress when remote is unavailable (offline / revoked keeps the placeholder)', () => {
    expect(shouldSuppressEmptyMessageState({ ...base, remoteUnavailable: true })).toBe(false);
  });

  it('suppresses while loading or showing the syncing shell regardless of other flags', () => {
    expect(shouldSuppressEmptyMessageState({ ...base, loading: true, hasSyncedThisOpen: true })).toBe(true);
    expect(shouldSuppressEmptyMessageState({ ...base, showSyncingShell: true, hasSyncedThisOpen: true })).toBe(true);
    expect(shouldSuppressEmptyMessageState({ ...base, loading: true, remoteUnavailable: true })).toBe(true);
  });
});

describe('shouldSuppressRemoteListEmptyState', () => {
  it.each([{ loading: true }, { failed: true }])('does not report an empty result during %o', (state) => {
    expect(shouldSuppressRemoteListEmptyState({
      itemCount: 0, hasSyncedThisOpen: true, ...state,
    })).toBe(true);
    expect(shouldSuppressRemoteListEmptyState({
      itemCount: 3, hasSyncedThisOpen: true, ...state,
    })).toBe(false);
  });

  it('suppresses the empty state on cold open before the first sync completes (0 items, not synced)', () => {
    expect(shouldSuppressRemoteListEmptyState({ itemCount: 0, hasSyncedThisOpen: false })).toBe(true);
  });

  it('shows the empty state once a sync completed and the list is genuinely empty', () => {
    expect(shouldSuppressRemoteListEmptyState({ itemCount: 0, hasSyncedThisOpen: true })).toBe(false);
  });

  it('never suppresses when the list has content (store pre-seeded before the first sync)', () => {
    expect(shouldSuppressRemoteListEmptyState({ itemCount: 3, hasSyncedThisOpen: false })).toBe(false);
    expect(shouldSuppressRemoteListEmptyState({ itemCount: 3, hasSyncedThisOpen: true })).toBe(false);
  });
});

it.each([
  ['before', 'resolve', 'list'],
  ['after', 'reject', 'list'],
  ['before', 'resolve', 'companion batch'],
  ['unavailable', 'reject', 'list'],
] as const)('recovers the device list (%s React commit, old read %s, %s)', async (order, outcome, inFlight) => {
  const scope = declarations([
    'listQueryScope', 'listQueryScopeRef', 'listConnectionEpochRef', 'getListConnectionEpoch', '[syncedListQueryScope, setSyncedListQueryScope]',
    '[loading, setLoading]', '[listLoadingRequest, setListLoadingRequest]', 'loading', '[error, setError]',
  ]);
  const scopeCommit = detailBody.find(node => ts.isExpressionStatement(node) && node.getText(detailSource).startsWith('useLayoutEffect(')
    && node.getText(detailSource).includes('listQueryScopeRef'));
  const setup = declarations(['syncSessions'])[0];
  const reseed = effect('registerReseedHandler');
  const initial = effect('[loadSessions, listQueryScope]');
  if (!scopeCommit || !setup || !reseed || !initial) throw new Error('Missing production device list entry');
  const runner = detailSource.text.slice(setup.getStart(detailSource), reseed.getStart(detailSource));
  const source = ts.transpileModule(`return function DeviceScope({ connectionEpoch }) {
    ${scope.map(node => node.getText(detailSource)).join('\n')}
    ${scopeCommit.getText(detailSource)}
    ${runner}
    ${reseed.getText(detailSource)}
    ${initial.getText(detailSource)}
    return React.createElement('output', null, error ?? (loading ? 'pending' : 'ready'));
  };`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let liveEpoch = 1;
  let resolveOldRead!: (value: unknown[]) => void, rejectOldRead!: (error: Error) => void;
  const oldRead = new Promise<unknown[]>((yes, no) => { resolveOldRead = yes; rejectOldRead = no; });
  const projectRow = { id: 'recovered-task', title: 'Recovered', source: 'cc', status: 'active' };
  const teammate = { id: 'companion-task', title: 'Fresh companion', source: 'bot', status: 'active', companion: { id: 'bot', role: 'routine' } };
  let batchCalls = 0;
  const invoke = vi.fn((_device: string, channel: string) => {
    if (channel === 'local-db:sessions:list') {
      return inFlight === 'list' && liveEpoch === 1 ? oldRead : Promise.resolve([projectRow]);
    }
    if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [teammate] });
    if (channel === 'local-db:sessions:get-many') return ++batchCalls === 1 ? oldRead : Promise.resolve([teammate]);
    return Promise.resolve({ collectionId: 'teammates', items: [] });
  });
  const listCalls = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:list').length;
  const registered = new Map<string, () => void>();
  const setDeviceSessions = vi.fn();
  const ret = vi.fn();
  const bindings = {
    React, useState: React.useState, useEffect: React.useEffect, useMemo: React.useMemo,
    useLayoutEffect: React.useLayoutEffect, useRef: React.useRef, useCallback: React.useCallback,
    useRemoteSyncTask, createRemoteSyncCoordinator, getMobileAuthOwner, isMobileAuthOwnerCurrent,
    getConnectionEpoch: () => liveEpoch,
    deviceId: 'fixture-device', deviceName: 'Fixture', includeScheduleHistory: false, requestedListFilter: 'active',
    canLoadScheduleIndex: () => false, getSubscriptionIdentity: () => 1, subscribe: async () => undefined,
    unsubscribe: async () => undefined, invoke, maker: {}, LIST_LIMIT: 200,
    remoteSessionStore: {
      getHomeSessions: () => [], captureDeviceSessionListMutationEpoch: () => 0,
      isDeviceSessionListMutationEpochCurrent: () => true, requestReseed: ret, setDeviceSessions,
      registerReseedHandler: (id: string, run: () => void) => {
        registered.set(id, run);
        return () => registered.delete(id);
      },
    },
    withTransientRemoteRetry: (read: () => Promise<unknown>) => read(),
    readHomeSessionList,
    readTeammateTasks: inFlight === 'companion batch' ? readTeammateTasks : async ({ sessions }: { sessions: unknown[] }) => sessions,
    remoteScheduleEventStore: { clearDeviceMirrorInvalidation: () => undefined },
    invalidateOfflineScheduleIndexFailureFor: () => undefined, loadSharedSessionScheduleIndex: async () => new Map(),
    isCurrentSessionScheduleIndex: () => false, setScheduleIndex: () => undefined, setLastSyncedAt: () => undefined,
    formatRemoteError: (error: Error) => error.message,
  };
  const DeviceScope = new Function(...Object.keys(bindings), source)(...Object.values(bindings)) as React.ComponentType<{ connectionEpoch: number }>;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div'), root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(DeviceScope, { connectionEpoch: 1 })));
    expect(listCalls()).toBe(1);
    if (inFlight === 'companion batch') expect(batchCalls).toBe(1);
    expect(host.textContent).toBe('pending');
    liveEpoch = 2;
    const updateReact = () => root.render(React.createElement(DeviceScope, { connectionEpoch: 2 }));
    if (order !== 'before') await React.act(async () => updateReact());
    expect(listCalls()).toBe(1);
    if (order === 'unavailable') {
      expect(host.textContent).toBe('ready');
    } else {
      await React.act(async () => registered.get('fixture-device')?.());
      expect(listCalls()).toBe(2);
      if (order === 'before') await React.act(async () => updateReact());
      expect(listCalls()).toBe(2);
      if (inFlight === 'companion batch') expect(batchCalls).toBe(2);
      expect(setDeviceSessions.mock.lastCall?.[2]).toEqual(inFlight === 'list' ? [projectRow] : [
        { ...projectRow, taskTeammate: null }, { ...teammate, taskTeammate: null },
      ]);
      expect(host.textContent).toBe('ready');
    }
    const commitsBeforeOldRead = setDeviceSessions.mock.calls.length;
    await React.act(async () => {
      if (outcome === 'resolve') resolveOldRead([{ ...teammate, title: 'Obsolete companion' }]);
      else rejectOldRead(new Error('stale failed read'));
    });
    expect(host.textContent).toBe('ready');
    expect(setDeviceSessions).toHaveBeenCalledTimes(commitsBeforeOldRead);
  } finally {
    await React.act(async () => root.unmount());
    rejectOldRead(new Error('fixture cleanup'));
    await Promise.resolve();
  }
});
