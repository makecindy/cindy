// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { applyRemoteScheduleTimingsToIndex } from '@/scheduler/remoteScheduleEvents';
import {
  buildOrcaDispatchCard,
  classifyOrcaDispatchTool,
  parseOrcaPersistedMessage,
  readOrcaPersistedSource,
} from '@/session/orcaCollab';
import { applyHomeContentFilters, createOrcaLeadHomeVisibilityPredicate } from '@/session/homeContentFilters';
import { DEFAULT_HOME_FILTERS, type HomeContentFilters } from '@/session/homeDisplaySettings';
import { projectOrcaQuestionRows } from '@/session/orcaQuestionRows';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { buildMobileHomePresentation, excludeOrcaWorkerSessions, mobileHomeSessionItems, selectVisibleDeviceSessions } from '@/session/mobileHome';
import { indexOwnedSharedHomeSessions } from '@/session/sharedHomeGroup';
import { mobileSessionIdentityKey } from '@/session/teammateWorkspaceTasks';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { __test_internals as expansion } from '@/session/expandedBlockMemory';
import { buildRemoteSessionSections } from '@/session/sessionList';
import { collaborationRenderer } from './fixtures/messageRendererComponents';

function executeDetail<T>(code: string, globals: Record<string, unknown>): T {
  const emitted = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(globals), emitted)(...Object.values(globals));
}

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function message(patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function session(patch: Partial<RemoteSession> & Pick<RemoteSession, 'id' | 'orcaRole'>): RemoteSession {
  return {
    userId: 'u1',
    title: patch.id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

describe('orcaCollab dispatch tool classification', () => {
  it('recognizes create_worker / create_workers / send_to_worker as bare and MCP-prefixed names', () => {
    expect(classifyOrcaDispatchTool('create_worker')).toBe('create');
    expect(classifyOrcaDispatchTool('mcp__cindy_orca__create_worker')).toBe('create');
    expect(classifyOrcaDispatchTool('mcp__lizi_orca__create_worker')).toBe('create');
    expect(classifyOrcaDispatchTool('create_workers')).toBe('create-batch');
    expect(classifyOrcaDispatchTool('mcp__cindy_orca__create_workers')).toBe('create-batch');
    expect(classifyOrcaDispatchTool('mcp__lizi_orca__create_workers')).toBe('create-batch');
    expect(classifyOrcaDispatchTool('send_to_worker')).toBe('send');
    expect(classifyOrcaDispatchTool('mcp__cindy_orca__send_to_worker')).toBe('send');
    expect(classifyOrcaDispatchTool('mcp__lizi_orca__send_to_worker')).toBe('send');
    expect(classifyOrcaDispatchTool('Read')).toBeNull();
    expect(classifyOrcaDispatchTool('xcreate_worker')).toBeNull();
  });
});

describe('buildOrcaDispatchCard', () => {
  it('summarizes create_worker with label + initial_task', () => {
    const card = buildOrcaDispatchCard('mcp__cindy_orca__create_worker', {
      role: 'developer',
      agent: 'codex',
      label: 'frontend',
      initial_task: '实现登录页',
    });
    expect(card).toEqual({ variant: 'dispatch', title: '派活给 Worker frontend', body: '实现登录页' });
  });

  it('falls back to role/agent meta when create_worker has no initial_task', () => {
    const card = buildOrcaDispatchCard('create_worker', { role: 'reviewer', agent: 'claude-code' });
    expect(card).toEqual({ variant: 'dispatch', title: '派活给 Worker reviewer', body: '角色 reviewer · claude-code' });
  });

  it('summarizes create_workers with the batch size and each worker task', () => {
    const card = buildOrcaDispatchCard('mcp__cindy_orca__create_workers', {
      workers: [
        { role: 'developer', agent: 'codex', label: 'frontend', initial_task: '实现登录页' },
        { role: 'reviewer', agent: 'claude-code', label: 'review', initial_task: '检查交互' },
      ],
    });
    expect(card).toEqual({
      variant: 'dispatch',
      title: '批量派活给 2 个 Worker',
      body: 'frontend：实现登录页\nreview：检查交互',
    });
  });

  it('keeps the empty batch title distinct from the body fallback', () => {
    expect(buildOrcaDispatchCard('mcp__cindy_orca__create_workers', { workers: [] })).toEqual({
      variant: 'dispatch',
      title: '批量派活给多个 Worker',
      body: '批量创建 Worker',
    });
  });

  it('summarizes send_to_worker with the message body', () => {
    const card = buildOrcaDispatchCard('mcp__cindy_orca__send_to_worker', {
      target_session_id: 'sess-123',
      message: '继续下一步',
    });
    expect(card).toEqual({ variant: 'dispatch', title: '发消息给 Worker', body: '继续下一步' });
  });

  it('returns null for non-dispatch tools', () => {
    expect(buildOrcaDispatchCard('Bash', { command: 'ls' })).toBeNull();
  });
});

describe('parseOrcaPersistedMessage', () => {
  it('parses the DB JSON worker report shape (string content) with the stamped worker role', () => {
    expect(parseOrcaPersistedMessage('{"orcaSource":"worker","content":"任务完成"}', 'frontend'))
      .toEqual({ variant: 'report', title: '来自 Worker「frontend」的消息', body: '任务完成' });
  });

  it('parses an already-object report and falls back to the generic Worker title', () => {
    expect(parseOrcaPersistedMessage({ orcaSource: 'worker', content: '已修复' }))
      .toEqual({ variant: 'report', title: '来自 Worker 的消息', body: '已修复' });
    expect(parseOrcaPersistedMessage({ orcaSource: 'worker', content: 'x' }, 'Worker')?.title)
      .toBe('来自 Worker 的消息');
  });

  it('parses a Lead → Worker message into a lead card, never exposing raw JSON', () => {
    const card = parseOrcaPersistedMessage('{"orcaSource":"lead","content":"请补测试"}', 'Lead');
    expect(card).toEqual({ variant: 'lead', title: '来自 Lead 的消息', body: '请补测试' });
    expect(JSON.stringify(card)).not.toContain('orcaSource');
    expect(parseOrcaPersistedMessage('{"orcaSource":"lead","content":""}')?.body).toBe('（空消息）');
  });

  it('returns null for normal user content / malformed JSON (fallback to plain text)', () => {
    expect(parseOrcaPersistedMessage('{"text":"hello"}')).toBeNull();
    expect(parseOrcaPersistedMessage('{"orcaSource":"other","content":"x"}')).toBeNull();
    expect(parseOrcaPersistedMessage('just a plain message')).toBeNull();
    expect(parseOrcaPersistedMessage('{not json')).toBeNull();
    expect(parseOrcaPersistedMessage({ text: 'hi', images: [] })).toBeNull();
  });

  it('reads only the Orca direction marker', () => {
    expect(readOrcaPersistedSource('{"orcaSource":"lead","content":"x"}')).toBe('lead');
    expect(readOrcaPersistedSource('{"orcaSource":"worker","content":"x"}')).toBe('worker');
    expect(readOrcaPersistedSource('plain')).toBeNull();
  });
});

describe('normalizeRemoteMessages with orca collaboration', () => {
  it('renders dispatch tool_use as a standalone system card and worker report as a report card', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'dispatch',
        role: 'tool_use',
        content: { toolName: 'mcp__cindy_orca__create_worker', input: { label: 'api', role: 'dev', agent: 'codex', initial_task: '建接口' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'report',
        role: 'user',
        content: '{"orcaSource":"worker","content":"接口完成"}',
        agentMeta: { origin: { kind: 'orca', senderLabel: 'api', senderSessionId: 'worker-1' } },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
    ]);

    const dispatch = items.find((item) => item.source.id === 'dispatch');
    expect(dispatch?.kind).toBe('system');
    expect(dispatch?.orcaCard).toEqual({ variant: 'dispatch', title: '派活给 Worker api', body: '建接口' });
    expect(dispatch?.orcaDispatchEvidence).toBeUndefined();

    const report = items.find((item) => item.source.id === 'report');
    expect(report?.kind).toBe('user');
    expect(report?.body).toBe('接口完成');
    expect(report?.orcaCard).toEqual({ variant: 'report', title: '来自 Worker「api」的消息', body: '接口完成' });
  });

  it('renders a system batch with its total and every original Worker report', () => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const [item] = normalizeRemoteMessages([message({ id: 'batch', role: 'user',
      content: JSON.stringify({ orcaSource: 'worker', content: body }),
      agentMeta: { origin: { kind: 'orca', senderLabel: 'A', senderSessionId: 'worker-1', autoBridge: true, autoBridgeBatchCount: 2 } },
    })]);
    expect(item).toMatchObject({ kind: 'user', body, orcaCard: {
      variant: 'report', title: '系统回传的 2 条 Worker 结果', body,
    } });
    expect(item.sessionOrigin).toBeUndefined();
  });

  it('renders a persisted Lead → Worker message in the worker session as a lead card', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'lead-message',
        role: 'user',
        content: '{"orcaSource":"lead","content":"先跑一遍测试"}',
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1' } },
      }),
    ]);
    expect(item).toMatchObject({
      kind: 'user',
      label: 'user',
      body: '先跑一遍测试',
      align: 'agent',
      orcaCard: { variant: 'lead', title: '来自 Lead 的消息', body: '先跑一遍测试' },
      sessionOrigin: { senderSessionId: 'lead-1' },
    });
  });

  it('renders create_workers tool_use as an Orca dispatch card', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'batch-dispatch',
        role: 'tool_use',
        content: {
          toolName: 'mcp__cindy_orca__create_workers',
          input: {
            workers: [
              { label: 'api', role: 'developer', agent: 'codex', initial_task: '实现接口' },
              { label: 'test', role: 'tester', agent: 'claude-code', initial_task: '补充测试' },
            ],
          },
        },
      }),
    ]);

    expect(item?.kind).toBe('system');
    expect(item?.orcaCard).toEqual({
      variant: 'dispatch',
      title: '批量派活给 2 个 Worker',
      body: 'api：实现接口\ntest：补充测试',
    });
  });

  it('pairs each dispatch occurrence to its own worker receipt when toolUseId is reused across turns', () => {
    const dispatchA = message({
      id: 'dispatch-a',
      role: 'tool_use',
      toolUseId: 'reused-send',
      content: {
        toolUseId: 'reused-send',
        toolName: 'mcp__cindy_orca__send_to_worker',
        input: { target_session_id: 'worker-a', message: '修前端' },
      },
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    const receiptA = message({
      id: 'receipt-a',
      role: 'tool_result',
      toolUseId: 'reused-send',
      content: JSON.stringify({ ok: true, target_session_id: 'worker-a', target_title: 'Worker A' }),
      createdAt: '2026-01-01T00:00:02.000Z',
    });
    const nextTurn = message({
      id: 'turn-2',
      role: 'user',
      content: '继续派发后端',
      createdAt: '2026-01-01T00:00:03.000Z',
    });
    const dispatchB = message({
      id: 'dispatch-b',
      role: 'tool_use',
      toolUseId: 'reused-send',
      content: {
        toolUseId: 'reused-send',
        toolName: 'mcp__cindy_orca__send_to_worker',
        input: { target_session_id: 'worker-b', message: '修后端' },
      },
      createdAt: '2026-01-01T00:00:04.000Z',
    });
    const receiptB = message({
      id: 'receipt-b',
      role: 'tool_result',
      toolUseId: 'reused-send',
      content: JSON.stringify({ ok: true, target_session_id: 'worker-b', target_title: 'Worker B' }),
      createdAt: '2026-01-01T00:00:05.000Z',
    });

    const inFlight = normalizeRemoteMessages([dispatchA, receiptA, nextTurn, dispatchB]);
    expect(inFlight.filter((item) => item.orcaCard).map((item) => ({
      id: item.source.id,
      evidence: item.orcaDispatchEvidence,
      settledAt: item.settledAt,
    }))).toEqual([
      {
        id: 'dispatch-a',
        evidence: {
          tasks: [{ sessionId: 'worker-a', title: 'Worker A', created: false, orcaDispatch: true, orcaWorkerRef: true }],
        },
        settledAt: receiptA.createdAt,
      },
      {
        id: 'dispatch-b',
        evidence: undefined,
        settledAt: undefined,
      },
    ]);

    const settled = normalizeRemoteMessages([dispatchA, receiptA, nextTurn, dispatchB, receiptB]);
    expect(settled.filter((item) => item.orcaCard).map((item) => ({
      id: item.source.id,
      evidence: item.orcaDispatchEvidence,
      settledAt: item.settledAt,
    }))).toEqual([
      {
        id: 'dispatch-a',
        evidence: {
          tasks: [{ sessionId: 'worker-a', title: 'Worker A', created: false, orcaDispatch: true, orcaWorkerRef: true }],
        },
        settledAt: receiptA.createdAt,
      },
      {
        id: 'dispatch-b',
        evidence: {
          tasks: [{ sessionId: 'worker-b', title: 'Worker B', created: false, orcaDispatch: true, orcaWorkerRef: true }],
        },
        settledAt: receiptB.createdAt,
      },
    ]);
  });

  it('leaves normal user messages and normal tools untouched (no orcaCard, no raw JSON leak)', () => {
    const items = normalizeRemoteMessages([
      message({ id: 'u', role: 'user', content: { text: 'hi there' } }),
      message({
        id: 't',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/a.ts' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);
    const user = items.find((item) => item.source.id === 'u');
    expect(user?.body).toBe('hi there');
    expect(user?.orcaCard).toBeUndefined();
    const tool = items.find((item) => item.source.id === 't');
    expect(tool?.kind).toBe('tool');
    expect(tool?.orcaCard).toBeUndefined();
  });
});

it('routes a waiting Lead row to the unanswered Worker and restores its own destination after the reply', () => {
  const lead = session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
  const worker = session({ id: 'w', orcaRole: 'worker', orcaLeadSessionId: lead.id, deviceLinkDeviceId: 'mac' });
  const waiting = new Set([worker.id]);
  const signals = {
    getSessionLiveActivity: () => null,
    getPendingInteractions: (id: string) => waiting.has(id) ? [{ request: { kind: 'ask_user_question' } }] : [],
  };
  const project = () => projectOrcaQuestionRows([worker, lead], signals);
  expect(project().pendingCounts.get(lead.id)).toBe(1);
  expect(project().workerTargets.get(lead.id)).toBe(worker);
  waiting.add(lead.id);
  expect(project().pendingCounts.get(lead.id)).toBe(2);
  expect(project().workerTargets.has(lead.id)).toBe(false);
  waiting.clear();
  expect(project().pendingCounts.size).toBe(0);
  expect(project().workerTargets.size).toBe(0);

  const background = { ...worker, orcaHasPendingQuestion: true };
  expect(projectOrcaQuestionRows([lead, background], signals).workerTargets.get(lead.id)).toBe(background);
  const legacy = { ...worker, orcaLeadSessionId: undefined };
  const recovered = projectOrcaQuestionRows([lead, legacy], {
    getPendingInteractions: () => [],
    getSessionLiveActivity: id => id === worker.id ? { sessionId: id, phase: 'needs-interaction', compactDetail: '' } : null,
  });
  expect(excludeOrcaWorkerSessions([lead, legacy], recovered.visibleWorkers)).toEqual([lead, legacy]);
  expect(recovered.pendingCounts.get(worker.id)).toBe(1);
});

describe('excludeOrcaWorkerSessions', () => {
  it('hides worker sub-sessions but keeps lead and normal sessions', () => {
    const kept = excludeOrcaWorkerSessions([
      session({ id: 'lead', orcaRole: 'lead' }),
      session({ id: 'worker', orcaRole: 'worker' }),
      session({ id: 'normal', orcaRole: null }),
    ]);
    expect(kept.map((item) => item.id)).toEqual(['lead', 'normal']);
  });
});

describe('selectVisibleDeviceSessions', () => {
  it('drops workers and keeps lead/normal rows in the same device and project', () => {
    const rows = selectVisibleDeviceSessions([
      session({
        id: 'lead',
        orcaRole: 'lead',
        deviceLinkDeviceId: 'dev-a',
        workingDir: '/repo/cindy',
      }),
      session({
        id: 'worker',
        orcaRole: 'worker',
        deviceLinkDeviceId: 'dev-a',
        workingDir: '/repo/cindy',
      }),
      session({
        id: 'other-device',
        orcaRole: null,
        deviceLinkDeviceId: 'dev-b',
        workingDir: '/repo/cindy',
      }),
      session({
        id: 'other-project',
        orcaRole: null,
        deviceLinkDeviceId: 'dev-a',
        workingDir: '/repo/infra',
      }),
      session({
        id: 'canonical-match',
        orcaRole: null,
        canonicalDeviceId: 'dev-a',
        deviceLinkDeviceId: 'stale-id',
        workingDir: '/repo/cindy',
      }),
    ], 'dev-a', '/repo/cindy');
    expect(rows.map((item) => item.id)).toEqual(['lead', 'canonical-match']);
  });

  it('keeps all non-worker rows for a device when no project dir is set', () => {
    const rows = selectVisibleDeviceSessions([
      session({ id: 'keep', orcaRole: null, deviceLinkDeviceId: 'dev-a', workingDir: '/repo/one' }),
      session({ id: 'worker', orcaRole: 'worker', deviceLinkDeviceId: 'dev-a', workingDir: '/repo/one' }),
      session({ id: 'other', orcaRole: 'lead', deviceLinkDeviceId: 'dev-b', workingDir: '/repo/one' }),
    ], 'dev-a');
    expect(rows.map((item) => item.id)).toEqual(['keep']);
  });

  it('feeds the derived rows into the device/project list sections', () => {
    const detail = ts.createSourceFile('device.tsx', readFileSync(resolve(process.cwd(), 'app/devices/[deviceId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const names = new Set(['sessions', 'effectiveScheduleIndex', 'sections']);
    const declarations: string[] = [];
    const component = detail.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'DeviceDetailScreenContent');
    if (!component?.body) throw new Error('Missing device detail component');
    for (const statement of component.body.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const node of statement.declarationList.declarations) {
        if (ts.isIdentifier(node.name) && names.has(node.name.text) && node.initializer) {
          declarations.push(`const ${node.getText(detail)};`);
        }
      }
    }
    const allSessions = [
      session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'dev-a', workingDir: '/repo/cindy' }),
      session({ id: 'worker', orcaRole: 'worker', deviceLinkDeviceId: 'dev-a', workingDir: '/repo/cindy' }),
      session({ id: 'other-device', orcaRole: null, deviceLinkDeviceId: 'dev-b', workingDir: '/repo/cindy' }),
      session({ id: 'normal', orcaRole: null, deviceLinkDeviceId: 'dev-a', workingDir: '/repo/cindy' }),
    ];
    const result = executeDetail<{ sections: ReturnType<typeof buildRemoteSessionSections> }>(
      declarations.join(String.fromCharCode(10)) + '; return { sections };', {
        useMemo: (compute: () => unknown) => compute(), selectVisibleDeviceSessions,
        buildRemoteSessionSections,
        visibleWorkerIds: new Set(), projectAliases: new Map(), allSessions, deviceId: 'dev-a', projectWorkingDir: '/repo/cindy',
        messagePreviewIndex: new Map(), pendingInteractionIndex: new Map(), scheduleIndex: new Map(),
        applyRemoteScheduleTimingsToIndex, scheduleEventSnapshot: { scheduleTimings: new Map() },
        searchQuery: '', statusFilter: 'all', automationScopeKey: null,
        i18nInstance: i18n, t: i18n.t.bind(i18n),
      });
    expect(result.sections.flatMap(section => section.data.map(row => row.session.id)).sort()).toEqual(['lead', 'normal']);
  });
});

describe('MessageRenderer wires the orca card', () => {
  it('routes real normalized cards and scopes remembered expansions by device and account', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const renderer = collaborationRenderer();
    const host = document.createElement('div');
    const root = createRoot(host);
    expansion.reset();
    const [normalized] = normalizeRemoteMessages([message({ id: 'dispatch', role: 'tool_use', content: {
      toolName: 'create_worker', input: { label: 'api', initial_task: 'Build API' },
    } })]);
    const item = { type: 'message', key: 'dispatch', message: normalized };
    const show = (deviceId: string) => createElement(renderer.RenderItemView, { item, actions: { remoteDeviceId: deviceId, screenWidth: 320 } });
    const toggle = () => host.querySelector<HTMLButtonElement>('[data-testid="message.orcaCard.dispatch"]')!;
    try {
      expansion.setExpanded('orca-toggled-' + JSON.stringify([1, JSON.stringify(['dev-a', 'dispatch']), 'dispatch']), true);
      act(() => root.render(show('dev-a')));
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      expect(host.textContent).not.toContain('Build API');
      act(() => toggle().click());
      expect(host.querySelector('[data-testid="message.orcaCardBody"]')?.textContent).toBe('Build API');
      const compact = toggle().getAttribute('data-style');
      act(() => root.render(createElement(renderer.RenderItemView, { item, actions: { remoteDeviceId: 'dev-a', screenWidth: 800 } })));
      expect(toggle().getAttribute('data-style')).not.toBe(compact);
      act(() => root.render(null));
      act(() => root.render(show('dev-a')));
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      act(() => root.render(show('dev-b')));
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      renderer.state.accountGeneration = 2;
      act(() => root.render(show('dev-a')));
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
    } finally {
      act(() => root.unmount());
      expansion.reset();
    }
  });
});

describe('same-computer Worker approvals on mobile task lists', () => {
  const lead = session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
  const worker = session({
    id: 'worker', orcaRole: 'worker', orcaLeadSessionId: lead.id, deviceLinkDeviceId: 'mac', orcaHasPendingQuestion: false,
  });
  const second = { ...worker, id: 'worker-2' };

  beforeEach(() => remoteSessionStore.setDeviceSessions('mac', 'Mac', [lead, worker, second]));
  afterEach(() => remoteSessionStore.clear());

  function push(sessionId: string, phase: string, interactionKind?: string) {
    remoteSessionStore.applyRemotePush('mac', SESSION_ACTIVITY_CHANNEL, {
      sessionId, phase, interactionKind, compactDetail: '', attention: false,
    });
  }

  function rows(isLeadAvailable: (row: RemoteSession) => boolean = () => true) {
    return projectOrcaQuestionRows(
      remoteSessionStore.getDeviceSessions('mac'), remoteSessionStore, undefined, true, isLeadAvailable,
    );
  }

  it.each(['permission', 'plan_review', 'input_handoff'])('routes the Lead row to a Worker waiting for %s until it settles', kind => {
    push(worker.id, 'needs-interaction', kind);
    expect(rows().pendingCounts.get(lead.id)).toBe(1);
    expect(rows().workerTargets.get(lead.id)?.id).toBe(worker.id);
    expect(rows().visibleWorkers.size).toBe(0);
    expect(remoteSessionStore.getPendingInteractions(worker.id, 'mac')).toEqual([]);

    push(worker.id, 'running');
    expect(rows().pendingCounts.size).toBe(0);
    expect(rows().workerTargets.size).toBe(0);
  });

  it('keeps the hint while one of several cards remains and drops it after the last answer', () => {
    push(worker.id, 'needs-interaction', 'permission');
    remoteSessionStore.setPendingInteractions(worker.id, [
      { request: { kind: 'permission', requestId: 'first' } },
      { request: { kind: 'permission', requestId: 'second' } },
    ], { deviceId: 'mac' });
    expect(rows().pendingCounts.get(lead.id)).toBe(2);
    remoteSessionStore.dismissInteraction(worker.id, 'first');
    expect(rows().pendingCounts.get(lead.id)).toBe(1);
    expect(rows().workerTargets.get(lead.id)?.id).toBe(worker.id);
    remoteSessionStore.dismissInteraction(worker.id, 'second');
    expect(rows().pendingCounts.has(lead.id)).toBe(false);
    expect(rows().workerTargets.size).toBe(0);
  });

  it('drops an expired card that this phone no longer follows once the computer reports the end', () => {
    remoteSessionStore.setPendingInteractions(worker.id, [
      { request: { kind: 'permission', requestId: 'stale' } },
    ], { deviceId: 'mac' });
    push(worker.id, 'needs-interaction', 'permission');
    expect(rows().pendingCounts.get(lead.id)).toBe(1);
    push(worker.id, 'completed');
    expect(rows().pendingCounts.has(lead.id)).toBe(false);
    expect(rows().workerTargets.size).toBe(0);
  });

  it('does not carry a waiting Worker into the next account', () => {
    push(worker.id, 'needs-interaction', 'permission');
    expect(rows().pendingCounts.get(lead.id)).toBe(1);
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [lead, worker]);
    expect(rows().pendingCounts.size).toBe(0);
    expect(rows().workerTargets.size).toBe(0);
  });

  it('counts every waiting Worker but opens a question first', () => {
    push(worker.id, 'needs-interaction', 'permission');
    remoteSessionStore.applySessionPatch('mac', second.id, { orcaHasPendingQuestion: true });
    expect(rows().pendingCounts.get(lead.id)).toBe(2);
    expect(rows().workerTargets.get(lead.id)?.id).toBe(second.id);
  });

  it.each(['permission', 'ask_user_question'])('opens the Lead first when it has its own %s card', kind => {
    push(worker.id, 'needs-interaction', 'permission');
    push(lead.id, 'needs-interaction', kind);
    expect(rows().pendingCounts.get(lead.id)).toBeGreaterThan(0);
    expect(rows().workerTargets.has(lead.id)).toBe(false);
  });

  it('shows the Worker itself when its Lead is not loaded and stays quiet for a hidden Lead', () => {
    push(worker.id, 'needs-interaction', 'permission');
    expect(rows(() => false).pendingCounts.has(lead.id)).toBe(false);
    expect(rows(() => false).workerTargets.size).toBe(0);
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [worker]);
    push(worker.id, 'needs-interaction', 'permission');
    expect(rows().visibleWorkers.has(worker.id)).toBe(true);
    expect(rows().pendingCounts.get(worker.id)).toBe(1);
  });

  it('leaves badge and live activity projections to their existing question scope', () => {
    push(worker.id, 'needs-interaction', 'permission');
    const badge = projectOrcaQuestionRows(remoteSessionStore.getDeviceSessions('mac'), remoteSessionStore);
    expect(badge.pendingCounts.size).toBe(0);
    expect(badge.workerTargets.size).toBe(0);
  });
});

describe('remote Worker pending rows on mobile task lists', () => {
  const lead = session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'a', workingDir: '/lead-project', workspaceKind: 'project' });
  const worker = session({
    id: 'worker', orcaRole: null, deviceLinkDeviceId: 'b', workingDir: '/worker-project', workspaceKind: 'project',
    orcaHasPendingQuestion: false,
    orcaRemoteLead: { leadDeviceId: 'a', leadDeviceName: 'A', leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' },
  });

  afterEach(() => remoteSessionStore.clear());

  function pushActivity(phase: string, interactionKind?: string) {
    remoteSessionStore.applyRemotePush('b', SESSION_ACTIVITY_CHANNEL, { sessionId: worker.id, phase, interactionKind });
  }

  function listRows(leadAvailable: boolean) {
    const currentWorker = remoteSessionStore.getDeviceSessions('b').find(row => row.id === worker.id)!;
    return projectOrcaQuestionRows([lead, currentWorker], remoteSessionStore, undefined, true, () => leadAvailable);
  }

  it.each(['permission', 'plan_review', 'input_handoff', 'ask_user_question'])(
    'suppresses a repeated answered %s summary but accepts it again after running',
    kind => {
      remoteSessionStore.setDeviceSessions('b', 'B', [worker]);
      pushActivity('needs-interaction', kind);
      remoteSessionStore.setPendingInteractions(worker.id, [{ request: { kind, requestId: 'first' } }], { deviceId: 'b' });
      expect(listRows(false).visibleWorkers.has(worker.id)).toBe(true);
      remoteSessionStore.dismissInteraction(worker.id, 'first');
      pushActivity('needs-interaction', kind);
      expect(remoteSessionStore.hasKnownPendingInteractions(worker.id, 'b')).toBe(true);
      expect(listRows(false).visibleWorkers.has(worker.id)).toBe(false);

      pushActivity('running');
      expect(remoteSessionStore.hasKnownPendingInteractions(worker.id, 'b')).toBe(false);
      pushActivity('needs-interaction', kind);
      expect(remoteSessionStore.getPendingInteractions(worker.id, 'b')).toEqual([]);
      expect(listRows(false).visibleWorkers.has(worker.id)).toBe(true);
      if (kind === 'ask_user_question') {
        expect(listRows(false).pendingCounts.get(worker.id)).toBe(1);
        const reachable = listRows(true);
        expect(reachable.visibleWorkers.has(worker.id)).toBe(false);
        expect(reachable.workerTargets.get(lead.id)?.id).toBe(worker.id);
        expect(reachable.pendingCounts.get(lead.id)).toBe(1);
      }
    },
  );

  it('accepts a new interaction directly from idle and a later changed interaction kind', () => {
    remoteSessionStore.setDeviceSessions('b', 'B', [worker]);
    pushActivity('idle');
    remoteSessionStore.setPendingInteractions(worker.id, [], { deviceId: 'b' });
    expect(remoteSessionStore.hasKnownPendingInteractions(worker.id, 'b')).toBe(true);
    pushActivity('needs-interaction', 'permission');
    expect(listRows(false).visibleWorkers.has(worker.id)).toBe(true);

    remoteSessionStore.setPendingInteractions(worker.id, [], { deviceId: 'b' });
    expect(listRows(false).visibleWorkers.has(worker.id)).toBe(false);
    pushActivity('needs-interaction', 'ask_user_question');
    expect(listRows(false).visibleWorkers.has(worker.id)).toBe(true);
    expect(listRows(true).workerTargets.get(lead.id)?.id).toBe(worker.id);
  });

  it('accepts a newly reported pending question even without a phase or kind transition', () => {
    remoteSessionStore.setDeviceSessions('b', 'B', [worker]);
    pushActivity('needs-interaction', 'ask_user_question');
    remoteSessionStore.setPendingInteractions(worker.id, [], { deviceId: 'b' });
    expect(listRows(false).visibleWorkers.has(worker.id)).toBe(false);
    remoteSessionStore.applySessionPatch('b', worker.id, { orcaHasPendingQuestion: true });
    expect(remoteSessionStore.hasKnownPendingInteractions(worker.id, 'b')).toBe(false);
    expect(listRows(false).visibleWorkers.has(worker.id)).toBe(true);
    expect(listRows(true).workerTargets.get(lead.id)?.id).toBe(worker.id);
  });

  it.each(['permission', 'plan_review', 'input_handoff'])('shows %s while the online Lead cannot handle it', kind => {
    let pending = true;
    let pendingIsKnown = false;
    const signals = {
      getPendingInteractions: (id: string) => pending && id === worker.id ? [{ request: { kind } }] : [],
      getSessionLiveActivity: (id: string) => id === worker.id
        ? { sessionId: id, phase: 'needs-interaction' as const, compactDetail: '', interactionKind: kind } : null,
      hasKnownPendingInteractions: () => pendingIsKnown,
    };
    const rows = () => projectOrcaQuestionRows([lead, worker], signals, undefined, true, () => true);
    expect(rows().visibleWorkers.has(worker.id)).toBe(true);
    expect(rows().pendingCounts.get(worker.id)).toBe(1);
    expect(rows().workerTargets.has(lead.id)).toBe(false);
    expect(projectOrcaQuestionRows([lead, worker], signals).visibleWorkers.size).toBe(0);
    pending = false;
    expect(rows().visibleWorkers.has(worker.id)).toBe(true);
    pendingIsKnown = true;
    expect(rows().visibleWorkers.size).toBe(0);
    expect(rows().pendingCounts.size).toBe(0);
  });

  it.each(['device', 'project', 'offline', 'missing'])('keeps a question reachable when the Lead is %s', scope => {
    let waiting = true;
    const signals = {
      getPendingInteractions: (id: string) =>
        waiting && id === worker.id ? [{ request: { kind: 'ask_user_question' } }] : [],
      getSessionLiveActivity: () => null,
    };
    const matchesScope = createOrcaLeadHomeVisibilityPredicate({
      selectedDeviceId: scope === 'device' ? 'b' : null,
      filters: {
        projects: scope === 'project' ? ['device:b:/worker-project'] : 'all',
        vendor: 'all',
        lastActivity: 'all',
      },
      nowMs: Date.parse('2026-12-21T10:00:00.000Z'),
    });
    const isLeadAvailable = (row: RemoteSession) => scope !== 'offline' && matchesScope(row);
    const sessions = scope === 'missing' ? [worker] : [lead, worker];
    const rows = () => projectOrcaQuestionRows(sessions, signals, undefined, true, isLeadAvailable);
    expect(excludeOrcaWorkerSessions(sessions, rows().visibleWorkers)).toContain(worker);
    expect(rows().pendingCounts.get(worker.id)).toBe(1);
    expect(rows().workerTargets.has(lead.id)).toBe(false);
    expect(projectOrcaQuestionRows([lead, worker], signals, undefined, true, () => true).workerTargets.get(lead.id)).toBe(worker);
    waiting = false;
    expect(rows().visibleWorkers.size).toBe(0);
  });

  it('keeps a pending remote Worker visible when home harness filter excludes its Lead', () => {
    const nowMs = Date.parse('2026-12-21T10:00:00.000Z');
    const codexLead = session({
      ...lead,
      agentKind: 'codex',
      updatedAt: '2026-12-21T09:50:00.000Z',
    });
    const claudeWorker = session({
      ...worker,
      agentKind: 'cc',
      updatedAt: '2026-12-21T09:55:00.000Z',
    });
    const signals = {
      getPendingInteractions: (id: string) =>
        id === claudeWorker.id ? [{ request: { kind: 'ask_user_question' } }] : [],
      getSessionLiveActivity: () => null,
    };
    const ccOnlyFilters: HomeContentFilters = {
      projects: 'all',
      vendor: ['cc'],
      lastActivity: 'all',
    };
    const ccRows = projectOrcaQuestionRows(
      [codexLead, claudeWorker],
      signals,
      undefined,
      true,
      createOrcaLeadHomeVisibilityPredicate({ selectedDeviceId: null, filters: ccOnlyFilters, nowMs }),
    );
    expect(ccRows.visibleWorkers.has(claudeWorker.id)).toBe(true);
    expect(ccRows.pendingCounts.get(claudeWorker.id)).toBe(1);
    expect(ccRows.workerTargets.has(codexLead.id)).toBe(false);
    const filteredHome = applyHomeContentFilters(
      buildMobileHomePresentation({
        sessions: excludeOrcaWorkerSessions([codexLead, claudeWorker], ccRows.visibleWorkers),
        pendingInteractionIndex: ccRows.pendingCounts,
        now: nowMs,
      }),
      ccOnlyFilters,
      nowMs,
    );
    expect(mobileHomeSessionItems(filteredHome).map(item => item.session.id)).toEqual([claudeWorker.id]);

    const codexOnlyFilters: HomeContentFilters = {
      projects: 'all',
      vendor: ['codex'],
      lastActivity: 'all',
    };
    const codexRows = projectOrcaQuestionRows(
      [codexLead, claudeWorker],
      signals,
      undefined,
      true,
      createOrcaLeadHomeVisibilityPredicate({ selectedDeviceId: null, filters: codexOnlyFilters, nowMs }),
    );
    expect(codexRows.visibleWorkers.size).toBe(0);
    expect(codexRows.workerTargets.get(codexLead.id)?.id).toBe(claudeWorker.id);
    expect(codexRows.pendingCounts.get(codexLead.id)).toBe(1);

    const pinnedCodexLead = { ...codexLead, pinnedAt: '2026-12-21T09:00:00.000Z' };
    const pinnedRows = projectOrcaQuestionRows(
      [pinnedCodexLead, claudeWorker],
      signals,
      undefined,
      true,
      createOrcaLeadHomeVisibilityPredicate({ selectedDeviceId: null, filters: ccOnlyFilters, nowMs }),
    );
    expect(pinnedRows.visibleWorkers.size).toBe(0);
    expect(pinnedRows.workerTargets.get(pinnedCodexLead.id)?.id).toBe(claudeWorker.id);

    const ownedShared = indexOwnedSharedHomeSessions([{ hostDeviceId: 'a', sessionId: pinnedCodexLead.id }]);
    const sharedPinnedRows = projectOrcaQuestionRows(
      [pinnedCodexLead, claudeWorker],
      signals,
      undefined,
      true,
      createOrcaLeadHomeVisibilityPredicate({
        selectedDeviceId: null,
        filters: ccOnlyFilters,
        nowMs,
        ownedSharedSessions: ownedShared,
      }),
    );
    expect(sharedPinnedRows.visibleWorkers.has(claudeWorker.id)).toBe(true);
    expect(sharedPinnedRows.workerTargets.has(pinnedCodexLead.id)).toBe(false);
  });

  it('keeps a pending remote Worker visible when other home content filters exclude its Lead', () => {
    const nowMs = Date.parse('2026-12-21T10:00:00.000Z');
    const freshWorker = session({ ...worker, updatedAt: '2026-12-21T09:59:00.000Z' });
    const signals = {
      getPendingInteractions: (id: string) =>
        id === freshWorker.id ? [{ request: { kind: 'ask_user_question' } }] : [],
      getSessionLiveActivity: () => null,
    };
    const cases: Array<{
      name: string;
      leadPatch: Partial<RemoteSession>;
      filters: HomeContentFilters;
      teammateKey?: (row: RemoteSession) => string | undefined;
      isGroupAssistantSession?: (row: RemoteSession) => boolean;
    }> = [
      {
        name: 'lastActivity',
        leadPatch: { createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
        filters: { projects: 'all', vendor: 'all', lastActivity: '1d' },
      },
      {
        name: 'hideAutomations',
        leadPatch: { source: 'scheduler' },
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', hideAutomations: true },
      },
      {
        name: 'hideIm',
        leadPatch: { source: 'feishu' },
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', hideIm: true },
      },
      {
        name: 'hideTaskCreated',
        leadPatch: { createdBySession: { kind: 'session', sessionId: 'parent-1' } },
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', hideTaskCreated: true },
      },
      {
        name: 'plugins',
        leadPatch: { source: 'chat' },
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', plugins: 'plugins' },
      },
      {
        name: 'teammates none by teammateKey',
        leadPatch: {},
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', teammates: 'none' },
        teammateKey: (row) => (row.id === lead.id ? 'bot-1' : undefined),
      },
      {
        name: 'teammates none by groupAssistant',
        leadPatch: {},
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', teammates: 'none' },
        isGroupAssistantSession: (row) => row.id === lead.id,
      },
      {
        name: 'teammates subset',
        leadPatch: {},
        filters: { projects: 'all', vendor: 'all', lastActivity: 'all', teammates: ['bot-other'] },
        teammateKey: (row) => (row.id === lead.id ? 'bot-1' : undefined),
      },
    ];
    for (const testCase of cases) {
      const scopedLead = session({ ...lead, updatedAt: '2026-12-21T09:50:00.000Z', ...testCase.leadPatch });
      const rows = projectOrcaQuestionRows(
        [scopedLead, freshWorker],
        signals,
        undefined,
        true,
        createOrcaLeadHomeVisibilityPredicate({
          selectedDeviceId: null,
          filters: testCase.filters,
          nowMs,
          teammateKey: testCase.teammateKey,
          isGroupAssistantSession: testCase.isGroupAssistantSession,
        }),
      );
      expect(rows.visibleWorkers.has(freshWorker.id), testCase.name).toBe(true);
      expect(rows.workerTargets.has(scopedLead.id), testCase.name).toBe(false);
    }
  });

  it('wires effective home content filters into HomeSurface isOrcaLeadVisible', () => {
    const homeFile = ts.createSourceFile(
      'HomeSurface.tsx',
      readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    let initializer: ts.Expression | undefined;
    const visit = (node: ts.Node) => {
      if (!initializer && ts.isVariableDeclaration(node) && node.name.getText(homeFile) === 'isOrcaLeadVisible') {
        initializer = node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(homeFile);
    if (!initializer) throw new Error('Missing HomeSurface isOrcaLeadVisible');
    const codexLead = session({ ...lead, agentKind: 'codex', updatedAt: '2026-12-21T09:50:00.000Z' });
    const ccLead = session({ ...lead, id: 'lead-cc', agentKind: 'cc', updatedAt: '2026-12-21T09:50:00.000Z' });
    const predicate = executeDetail<(row: RemoteSession) => boolean>(
      `return (${initializer.getText(homeFile)});`,
      {
        useMemo: (build: () => unknown) => build(),
        createOrcaLeadHomeVisibilityPredicate,
        selectedDeviceId: null,
        hideAutomations: false,
        hideIm: false,
        hideTaskCreated: false,
        hideGroupChat: false,
        lastActivityFilter: DEFAULT_HOME_FILTERS.lastActivityFilter,
        projectFilter: DEFAULT_HOME_FILTERS.projectFilter,
        pluginFilter: undefined,
        effectiveTeammateFilter: 'all',
        vendorFilter: ['cc'],
        filterTick: Date.parse('2026-12-21T10:00:00.000Z'),
        ownedSharedSessions: new Set<string>(),
        homeTeammateKey: () => undefined,
        leadGroupAssistantSessionKeys: new Set<string>(),
        mobileSessionIdentityKey,
        liveActivityIndex: new Map(),
        remoteSessionStore,
        effectiveScheduleIndex: new Map(),
      },
    );
    expect(predicate(codexLead)).toBe(false);
    expect(predicate(ccLead)).toBe(true);
  });

  it('keeps the Lead’s own pending question ahead of a remote Worker question', () => {
    const localLead = { ...lead, orcaHasPendingQuestion: false };
    const signals = {
      getPendingInteractions: () => [{ request: { kind: 'ask_user_question' } }],
      getSessionLiveActivity: () => null,
    };
    const rows = projectOrcaQuestionRows([localLead, worker], signals, undefined, true, () => true);
    expect(rows.pendingCounts.get(lead.id)).toBe(2);
    expect(rows.workerTargets.has(lead.id)).toBe(false);
  });

  it('shows an unread error without adding a pending interaction count', () => {
    const failedWorker = { ...worker, orcaHasPendingQuestion: true };
    let attention = true;
    const signals = {
      getPendingInteractions: () => [],
      getSessionLiveActivity: (id: string) => id === worker.id
        ? { sessionId: id, phase: 'error' as const, compactDetail: '', attention } : null,
    };
    const rows = () => projectOrcaQuestionRows([failedWorker], signals, undefined, true, () => false);
    expect(rows().visibleWorkers.has(worker.id)).toBe(true);
    expect(rows().pendingCounts.has(worker.id)).toBe(false);
    attention = false;
    expect(rows().visibleWorkers.size).toBe(0);
    expect(rows().pendingCounts.size).toBe(0);
  });
});
