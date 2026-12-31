// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { createElement, useCallback, useEffect } from 'react';
import { useStableCallback } from '@/hooks/useStableCallback';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import { isOrdinaryViewedSessionSource } from '@/hooks/useSessionRunningStatus';
import {
  BOT_GROUP_LANE_SESSION,
  findSessionNotificationSession,
  isBackgroundTaskNotificationTarget,
  sendSessionEventNotification,
} from '@/lib/sessionEventNotification';
import { isReviewSessionSource } from '../../../../shared/sessionSource';
import {
  formatOrcaWorkerNotificationTitle,
  shouldNotifyOrcaWorkerEvent,
} from '../lib/orcaLeadWorkerAttention';

const source = ts.createSourceFile('sidebar.tsx', readFileSync(resolve(
  process.cwd(), 'src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx',
), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const expanded = source.statements.find((statement): statement is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'ExpandedView',
)!;
const notifications = ts.createSourceFile('notifications.tsx', readFileSync(resolve(
  process.cwd(), 'src/renderer/features/cc-agent/SessionNotificationProvider.tsx',
), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const provider = notifications.statements.find((statement): statement is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'SessionNotificationProvider',
)!;
const viewedSessionAttentionSync = notifications.statements.find((statement): statement is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'ViewedSessionAttentionSync',
)!;
const declarationNames = new Set([
  'allSessionsForNotificationRef', 'unnamedLabelRef', 'fireSessionNotification',
]);
const refNames = new Set([
  'sessionsRef', 'allSessionsForNotificationRef', 'unnamedLabelRef',
]);
const statements = provider.body!.statements.filter(statement => {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some(declaration =>
      ts.isIdentifier(declaration.name) && declarationNames.has(declaration.name.text),
    );
  }
  if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) return false;
  const target = statement.expression.left;
  return ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)
    && refNames.has(target.expression.text);
});
const emitted = ts.transpileModule(
  statements.map(statement => statement.getText(notifications)).join('\n') + '\nreturn fireSessionNotification;',
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText;

function isAttentionStatement(statement: ts.Statement): boolean {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some(declaration =>
      ts.isIdentifier(declaration.name)
        && [
          'handleSessionClick', 'viewingOrdinarySession', 'activeLocalIslandActivity', 'activeLocalUnreadCompletion',
        ].includes(declaration.name.text),
    );
  }
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== 'useEffect') return false;
  const dependencies = call.arguments[1];
  if (!dependencies || !ts.isArrayLiteralExpression(dependencies)) return false;
  const names = dependencies.elements.map(dependency => dependency.getText());
  return names.includes('viewedSessionId') && names.includes('viewingOrdinarySession');
}
const attentionStatements = [
  ...viewedSessionAttentionSync.body!.statements.filter(isAttentionStatement),
  ...expanded.body!.statements.filter(isAttentionStatement),
];
if (attentionStatements.length !== 7) throw new Error('Missing production sidebar attention consumers');
const attentionCode = ts.transpileModule(
  attentionStatements.map(statement => statement.getText()).join('\n')
    .replaceAll('import.meta', 'importMeta'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

type IslandActivity = { phase: string; attention: boolean; completionToken?: string; lastActivityAtMs?: number | null };

function attentionSidebar(viewedSessionDeviceId?: string) {
  const clearAttention = vi.fn();
  const islandActivity = new Map<string, IslandActivity>();
  const bindings = {
    useCallback, useStableCallback, useEffect, window, isOrdinaryViewedSessionSource,
    useAgentIslandActivity: (sessionId: string) => islandActivity.get(sessionId) ?? null,
    getSessionDeviceId: (sessionId: string) => (sessionId === 'remote' ? 'host' : undefined),
    activeSessionRemoteReceiptKey: undefined, activeRemoteAttentionRev: 0,
    scheduleSessionIndex: new Map(), remoteScheduleIndex: new Map(),
    markAutomationSessionRunsRead: vi.fn(), clearSystemSessionAttention: clearAttention,
    resolveSidebarSessionClickAction: ({ id }: { id: string }) => ({ kind: 'navigate', anchorId: id, clearSelection: false }),
    isRemoteSessionWriteBlocked: () => false,
    openTargetInNewWindow: vi.fn(),
    toast: { warning: vi.fn() },
    t: (key: string) => key,
    sidebarScrollRef: { current: null },
    getVisibleSidebarSessionIds: () => [],
    selectionAnchorSessionIdRef: { current: null },
    selectedSessionIdsRef: { current: new Set<string>() }, setSelectedSessionIds: vi.fn(),
    setSelectionAnchorSessionId: vi.fn(), urgentSetRef: { current: new Set<string>() },
    attentionKindsRef: { current: new Map() },
    sessionsByIdRef: { current: new Map([
      ['shown', { id: 'shown', source: 'desktop' }],
      ['clicked', { id: 'clicked', source: 'desktop' }],
      ['plugin-page', { id: 'plugin-page', source: 'plugin-page' }],
    ]) },
    getRemoteSessionActivity: () => undefined,
    runningSessionIdsRef: { current: new Set() }, sidebarNotificationsRef: { current: new Set() },
    remoteWaitingRowsRef: { current: new Set<string>() },
    holdSidebarViewedPriority: vi.fn(), sidebarPriorityContext: (context: unknown) => context,
    releaseManualUnreadHold: vi.fn(),
    clearNotification: vi.fn(), activeSessionIdRef: { current: 'shown' },
    viewedSessionDeviceId,
    viewedSessionDeviceIdRef: { current: undefined },
    remoteProjectsStore: { pinSessionOrigin: vi.fn() },
    navigate: vi.fn(), resolveSessionRoute: async () => '/cc-agent/clicked',
    importMeta: { env: { DEV: false } }, perfLog: { debug: vi.fn() },
  };
  const consume = new Function(...Object.keys(bindings), 'viewedSessionId', 'viewedSessionSource',
    attentionCode + '\nreturn handleSessionClick;') as (...args: unknown[]) => (id: string) => void;
  function SidebarAttention({ viewedSessionId, clickedSessionId = 'clicked', viewedSessionSource = 'desktop' }: {
    viewedSessionId: string | null;
    clickedSessionId?: string;
    viewedSessionSource?: string;
  }) {
    const onSessionClick = consume(...Object.values(bindings), viewedSessionId, viewedSessionSource);
    return createElement('button', { onClick: () => onSessionClick(clickedSessionId) }, 'Open task');
  }
  return { Component: SidebarAttention, clearAttention, islandActivity, bindings };
}

type NotificationSession = {
  id: string;
  title: string;
  source: string;
  status?: 'active' | 'archived';
  deviceLinkDeviceId?: string;
  hiddenAt?: string | null;
  orcaRole?: 'lead' | 'worker' | null;
  orcaLeadSessionId?: string;
  orcaRemoteLead?: { leadDeviceId: string; leadSessionId: string; releasedAt?: number } | null;
  companion?: { role: 'canonical' | 'history' | 'thread' | 'routine' | 'group' | 'channel' } | null;
};
const send = vi.fn();
const reviewTarget = vi.fn(async () => false);
const botTitle = vi.fn(async (): Promise<string | null | typeof BOT_GROUP_LANE_SESSION> => null);
const leadOfWorker = vi.fn<(workerSessionId: string) => string | null>(() => null);
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

function dispatcher(
  local: NotificationSession[],
  remote: NotificationSession[] = [],
  sendNotification: unknown = send,
) {
  const bindings = {
    useMemo: (factory: () => unknown) => factory(),
    useRef: (current: unknown) => ({ current }),
    useCallback: (callback: unknown) => callback,
    useStableCallback: (callback: unknown) => callback,
    sessionsRef: { current: local.filter(session => session.status !== 'archived' && !isCindyMakeSource(session.source)) },
    allSessionsForAttention: local.filter(session => !isCindyMakeSource(session.source)),
    allSessionsForNotification: local,
    remoteProjectsStore: { getMergedRemoteSessions: () => remote },
    CINDY_MAKE_ENABLED: false,
    isCindyMakeSource,
    findSessionNotificationSession,
    isTaskListSession,
    isReviewSessionSource,
    projectDraftSessionTitle,
    sendSessionEventNotification: sendNotification,
    isReviewSessionNotificationTarget: reviewTarget,
    isBackgroundTaskNotificationTarget,
    botOwnedSessionNotificationTitle: botTitle,
    BOT_GROUP_LANE_SESSION,
    shouldNotifyOrcaWorkerEvent,
    formatOrcaWorkerNotificationTitle,
    findOrcaLeadSessionIdForWorker: leadOfWorker,
    t: () => 'Unnamed task',
  };
  return new Function(...Object.keys(bindings), emitted)(...Object.values(bindings)) as (
    sessionId: string, kind: 'done' | 'error' | 'needs-reply',
    options?: { inputHandoff?: true; inputHandoffRequestId?: string; alertEventId?: string },
  ) => void;
}

describe('disabled Make notification dispatch', () => {
  it.each(['ordinary', 'worker', 'unknown'] as const)('forwards handoff request identity for %s tasks', async route => {
    const options = { inputHandoff: true as const, inputHandoffRequestId: 'request-1' };
    const fire = dispatcher(route === 'unknown' ? [] : [{
      id: route, title: 'Task', source: 'desktop',
      ...(route === 'worker' ? { orcaRole: 'worker' as const } : {}),
    }]);
    fire(route, 'needs-reply', options);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledExactlyOnceWith(route, expect.any(String), 'needs-reply', expect.objectContaining(options));
  });

  it.each(['ordinary', 'worker', 'unknown'] as const)('forwards the alert identity for %s tasks', async route => {
    const options = { alertEventId: 'turn:100:ask:1' };
    const fire = dispatcher(route === 'unknown' ? [] : [{
      id: route, title: 'Task', source: 'desktop',
      ...(route === 'worker' ? { orcaRole: 'worker' as const } : {}),
    }]);
    fire(route, 'needs-reply', options);
    fire(route, 'error', { alertEventId: 'turn:100:error' });
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(route, expect.any(String), 'needs-reply', expect.objectContaining(options));
    expect(send).toHaveBeenCalledWith(route, expect.any(String), 'error', expect.objectContaining({ alertEventId: 'turn:100:error' }));
  });

  it.each(['cindy-make', 'cindy-make-merge'].flatMap(source =>
    (['local', 'archived', 'remote'] as const).flatMap(location =>
      (['done', 'error', 'needs-reply'] as const).map(kind => ({ source, location, kind })),
    ),
  ))('suppresses $kind for $location $source metadata omitted from UI lists', async ({ source, location, kind }) => {
    const session: NotificationSession = {
      id: 'hidden', title: 'Hidden Make task', source,
      status: location === 'archived' ? 'archived' : 'active',
      ...(location === 'remote' ? { deviceLinkDeviceId: 'host' } : {}),
    };
    const fire = dispatcher(location === 'remote' ? [] : [session], location === 'remote' ? [session] : []);
    fire('hidden', kind);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(reviewTarget).not.toHaveBeenCalled();
    expect(botTitle).not.toHaveBeenCalled();
  });

  it('keeps ordinary local and remote notifications', () => {
    dispatcher([{ id: 'ordinary', title: 'Ordinary task', source: 'desktop' }])('ordinary', 'done');
    expect(send).toHaveBeenCalledWith('ordinary', 'Ordinary task', 'done', {
      remoteDevice: false, remoteDeviceId: undefined,
    });
    dispatcher([], [{ id: 'remote', title: 'Remote task', source: 'desktop', deviceLinkDeviceId: 'host' }])('remote', 'needs-reply');
    expect(send).toHaveBeenCalledWith('remote', 'Remote task', 'needs-reply', {
      remoteDevice: true, remoteDeviceId: 'host',
    });
  });

  it('suppresses plugin background tasks and notifies again once they are shown', () => {
    dispatcher([{ id: 'bg', title: 'Background', source: 'plugin', hiddenAt: '2026-10-15T00:00:00.000Z' }])('bg', 'done');
    expect(send).not.toHaveBeenCalled();
    expect(reviewTarget).not.toHaveBeenCalled();
    dispatcher([{ id: 'bg', title: 'Background', source: 'plugin', hiddenAt: null }])('bg', 'done');
    expect(send).toHaveBeenCalledWith('bg', 'Background', 'done', { remoteDevice: false, remoteDeviceId: undefined });
  });

  it('preserves the unknown-task fallback', async () => {
    dispatcher([])('unknown', 'error');
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith('unknown', 'Unnamed task', 'error');
  });
});

describe('bot lane notification dispatch', () => {
  it.each((['group', 'channel'] as const).flatMap(role =>
    (['local', 'archived', 'remote'] as const).flatMap(location =>
      (['done', 'error', 'needs-reply'] as const).map(kind => ({ role, location, kind })),
    ),
  ))('suppresses $kind for a $location $role lane without another lookup', async ({ role, location, kind }) => {
    const session: NotificationSession = {
      id: 'lane', title: 'Group reply', source: 'bot', companion: { role },
      status: location === 'archived' ? 'archived' : 'active',
      ...(location === 'remote' ? { deviceLinkDeviceId: 'host' } : {}),
    };
    const fire = dispatcher(location === 'remote' ? [] : [session], location === 'remote' ? [session] : []);
    fire('lane', kind);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(reviewTarget).not.toHaveBeenCalled();
    expect(botTitle).not.toHaveBeenCalled();
  });

  it.each((['canonical', 'history', 'thread', 'routine', null, undefined] as const).flatMap(role =>
    (['done', 'error', 'needs-reply'] as const).map(kind => ({ role, kind })),
  ))('preserves $kind notifications for companion role $role', ({ role, kind }) => {
    dispatcher([{ id: 'task', title: 'Task reply', source: 'bot', companion: role == null ? role : { role } }])('task', kind);
    expect(send).toHaveBeenCalledExactlyOnceWith('task', 'Task reply', kind, {
      remoteDevice: false, remoteDeviceId: undefined,
    });
  });

  it.each(['done', 'error', 'needs-reply'] as const)('keeps the hidden-lane fallback silent for %s', async kind => {
    botTitle.mockResolvedValueOnce(BOT_GROUP_LANE_SESSION);
    dispatcher([])('hidden-lane', kind);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(botTitle).toHaveBeenCalledWith('hidden-lane');

    botTitle.mockResolvedValueOnce('Buddy');
    dispatcher([])('private-chat', kind);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledExactlyOnceWith('private-chat', 'Buddy', kind);
  });
});

describe('sidebar system attention consumers', () => {
  const localReadArgs = (sessionId: string) => [
    sessionId,
    'passive',
    undefined,
    { dismissReadCompletions: true },
  ];

  it('clears the viewed task on opening and window focus, replacing and removing its focus listener', () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { Component, clearAttention } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'first' }));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('first')]);
    fireEvent(window, new Event('focus'));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('first'), localReadArgs('first')]);

    view.rerender(createElement(Component, { viewedSessionId: 'second' }));
    clearAttention.mockClear();
    fireEvent(window, new Event('focus'));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('second')]);

    view.rerender(createElement(Component, { viewedSessionId: null }));
    clearAttention.mockClear();
    fireEvent(window, new Event('focus'));
    expect(clearAttention).not.toHaveBeenCalled();
    view.rerender(createElement(Component, { viewedSessionId: 'third' }));
    clearAttention.mockClear();
    view.unmount();
    hasFocus.mockRestore();
    fireEvent(window, new Event('focus'));
    expect(clearAttention).not.toHaveBeenCalled();
  });

  it('defers local reads across background schedule refreshes until focus', () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { Component, clearAttention, bindings } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'shown' }));
    clearAttention.mockClear();
    bindings.markAutomationSessionRunsRead.mockClear();
    hasFocus.mockReturnValue(false);
    bindings.scheduleSessionIndex = new Map();
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    bindings.remoteScheduleIndex = new Map();
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention).not.toHaveBeenCalled();
    expect(bindings.markAutomationSessionRunsRead).not.toHaveBeenCalled();
    hasFocus.mockReturnValue(true);
    fireEvent(window, new Event('focus'));
    expect(clearAttention).toHaveBeenCalledExactlyOnceWith(...localReadArgs('shown'));
    expect(bindings.markAutomationSessionRunsRead).toHaveBeenCalledTimes(1);
    hasFocus.mockRestore();
  });

  it('keeps remote focus receipts scoped to the viewed device', () => {
    const { Component, clearAttention } = attentionSidebar('phone');
    render(createElement(Component, { viewedSessionId: 'shared' }));
    clearAttention.mockClear();
    fireEvent(window, new Event('focus'));
    expect(clearAttention).toHaveBeenCalledExactlyOnceWith('shared', 'passive', 'phone');
  });

  it('leaves plugin task attention for the page readiness handler', async () => {
    const { Component, clearAttention } = attentionSidebar();
    render(createElement(Component, {
      viewedSessionId: 'plugin-page', viewedSessionSource: 'plugin-page', clickedSessionId: 'plugin-page',
    }));
    fireEvent(window, new Event('focus'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open task' })));
    expect(clearAttention).not.toHaveBeenCalled();
  });

  it('clears the viewed local task once per unread completion while the window is focused', () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { Component, clearAttention, islandActivity } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'shown' }));
    clearAttention.mockClear();

    islandActivity.set('shown', { phase: 'running', attention: false });
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention).not.toHaveBeenCalled();

    islandActivity.set('shown', { phase: 'completed', attention: true, completionToken: 'turn-1' });
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('shown')]);
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('shown')]);

    islandActivity.set('shown', { phase: 'completed', attention: false, completionToken: 'turn-1' });
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    islandActivity.set('shown', { phase: 'completed', attention: true, completionToken: 'turn-2' });
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('shown'), localReadArgs('shown')]);
    hasFocus.mockRestore();
  });

  it('keeps the unread completion while the window is in the background until it regains focus', () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const { Component, clearAttention, islandActivity } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'shown' }));
    clearAttention.mockClear();

    islandActivity.set('shown', { phase: 'completed', attention: true, completionToken: 'turn-1' });
    view.rerender(createElement(Component, { viewedSessionId: 'shown' }));
    expect(clearAttention).not.toHaveBeenCalled();

    hasFocus.mockReturnValue(true);
    fireEvent(window, new Event('focus'));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('shown')]);
    hasFocus.mockRestore();
  });

  it('leaves remote and plugin task completions to their own read paths', () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { Component, clearAttention, islandActivity } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'remote' }));
    clearAttention.mockClear();
    islandActivity.set('remote', { phase: 'completed', attention: true, completionToken: 'turn-1' });
    view.rerender(createElement(Component, { viewedSessionId: 'remote' }));
    expect(clearAttention).not.toHaveBeenCalled();

    islandActivity.set('plugin-page', { phase: 'completed', attention: true, completionToken: 'turn-1' });
    view.rerender(createElement(Component, { viewedSessionId: 'plugin-page', viewedSessionSource: 'plugin-page' }));
    expect(clearAttention).not.toHaveBeenCalled();
    hasFocus.mockRestore();
  });

  it('clears the clicked task, including re-opening the already active task', async () => {
    const { Component, clearAttention } = attentionSidebar();
    const view = render(createElement(Component, { viewedSessionId: 'shown' }));
    clearAttention.mockClear();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open task' })));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('clicked')]);

    view.rerender(createElement(Component, { viewedSessionId: 'shown', clickedSessionId: 'shown' }));
    clearAttention.mockClear();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open task' })));
    expect(clearAttention.mock.calls).toEqual([localReadArgs('shown')]);
  });
});

describe('Orca Worker notification dispatch', () => {
  const lead: NotificationSession = { id: 'lead', title: '重构登录', source: 'desktop', orcaRole: 'lead' };
  const worker: NotificationSession = {
    id: 'worker', title: 'Worker · developer', source: 'desktop', orcaRole: 'worker',
  };

  it('Worker 的完成仍不单独通知', () => {
    leadOfWorker.mockReturnValue('lead');
    dispatcher([lead, worker])('worker', 'done');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['error', 'needs-reply'] as const)('Worker 的 %s 以「Lead 标题 · Worker 标题」单独通知', (kind) => {
    leadOfWorker.mockReturnValue('lead');
    dispatcher([lead, worker])('worker', kind);
    expect(leadOfWorker).toHaveBeenCalledWith('worker');
    expect(send).toHaveBeenCalledWith('worker', '重构登录 · Worker · developer', kind);
  });

  it('preserves interaction and error alerts for a remote row with only a Lead link', () => {
    const fire = dispatcher([], [{
      id: 'unresolved-role', title: 'Remote task', source: 'desktop',
      deviceLinkDeviceId: 'host', orcaLeadSessionId: 'lead',
    }]);
    const handoff = { inputHandoff: true as const, inputHandoffRequestId: 'request' };
    fire('unresolved-role', 'needs-reply', handoff);
    fire('unresolved-role', 'error', { alertEventId: 'turn:100:error' });
    expect(send).toHaveBeenCalledWith('unresolved-role', 'Remote task', 'needs-reply', {
      remoteDevice: true, remoteDeviceId: 'host', ...handoff,
    });
    expect(send).toHaveBeenCalledWith('unresolved-role', 'Remote task', 'error', {
      remoteDevice: true, remoteDeviceId: 'host', alertEventId: 'turn:100:error',
    });
  });

  it('找不到 Lead 时退回 Worker 标题', () => {
    leadOfWorker.mockReturnValue(null);
    dispatcher([worker])('worker', 'error');
    expect(send).toHaveBeenCalledWith('worker', 'Worker · developer', 'error');
  });

  it('远程控制另一台电脑的 Worker 不在范围内', () => {
    leadOfWorker.mockReturnValue('lead');
    dispatcher([], [{ ...worker, deviceLinkDeviceId: 'host' }])('worker', 'error');
    expect(send).not.toHaveBeenCalled();
  });

  it('执行端跨电脑 Worker（orcaRole 为空、orcaRemoteLead 有值）的完成不按普通任务通知', () => {
    const remoteLeadWorker: NotificationSession = {
      id: 'remote-worker', title: '执行端 Worker', source: 'desktop',
      orcaRole: null, orcaRemoteLead: { leadDeviceId: 'lead-device', leadSessionId: 'lead-session' },
    };
    const fire = dispatcher([remoteLeadWorker]);
    fire('remote-worker', 'done');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['error', 'needs-reply'] as const)('执行端跨电脑 Worker 的 %s 仍单独通知', (kind) => {
    const remoteLeadWorker: NotificationSession = {
      id: 'remote-worker', title: '执行端 Worker', source: 'desktop',
      orcaRole: null, orcaRemoteLead: { leadDeviceId: 'lead-device', leadSessionId: 'lead-session' },
    };
    dispatcher([remoteLeadWorker])('remote-worker', kind);
    expect(send).toHaveBeenCalledExactlyOnceWith('remote-worker', '执行端 Worker', kind);
  });

  it('执行端跨电脑 Worker 完成不调用主进程 attention 标记或普通通知，异常提醒仍标记 attention', () => {
    const markAttention = vi.fn(async () => {});
    const showSessionEvent = vi.fn(async () => {});
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationMarkSessionAttention: markAttention,
      notificationShowSessionEvent: showSessionEvent,
    };
    try {
      const remoteLeadWorker: NotificationSession = {
        id: 'remote-worker', title: '执行端 Worker', source: 'desktop',
        orcaRole: null, orcaRemoteLead: { leadDeviceId: 'lead-device', leadSessionId: 'lead-session' },
      };
      const fire = dispatcher([remoteLeadWorker], [], sendSessionEventNotification);
      fire('remote-worker', 'done');
      expect(markAttention).not.toHaveBeenCalled();
      expect(showSessionEvent).not.toHaveBeenCalled();

      fire('remote-worker', 'needs-reply');
      expect(markAttention).toHaveBeenCalledExactlyOnceWith('remote-worker');
      expect(showSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'remote-worker', title: '执行端 Worker', kind: 'needs-reply',
      }));
    } finally {
      vi.restoreAllMocks();
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });
});
