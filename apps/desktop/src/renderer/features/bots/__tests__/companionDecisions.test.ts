import { describe, expect, it } from 'vitest';
import type { PendingAskUser, PendingPermission } from '@/lib/makerChatStore';
import {
  decisionsForSource,
  projectCompanionDecisions,
  reconcileDecisionPanel,
  type CompanionDecision,
  type DecisionContentState,
  type DecisionSource,
  type DecisionSubmission,
} from '../companionDecisions';
import { decisionCardsShifted, decisionPanelPlacement } from '../companionDecisionLayout';

const source = (id: string, extra: Partial<DecisionSource> = {}): DecisionSource => ({
  sessionId: id, contentSessionId: id, deviceId: null, deviceName: null, title: id, waiting: true, ...extra,
});
const empty: DecisionContentState = {
  pendingAskUser: null, pendingAskUserQueue: [], pendingPermission: null, pendingPermissionQueue: [],
  pendingPlanReview: null, pendingPluginSetup: null, pendingPluginSetupQueue: [], pendingInputHandoff: null,
  pendingIssueConfirm: null, pendingRenameSessionsConfirm: null, pendingGhostGrantConfirm: null,
  pendingGhostGrantConfirmQueue: [], pendingRemoteDesktopConfirmation: null, pendingRemoteDesktopConfirmationQueue: [],
  historyLoaded: true, hasMoreMessages: false, remoteHostId: null, error: null, errorReason: null, firstMessageId: null, startedAnswerIds: '',
};
const content = (extra: Partial<DecisionContentState>): DecisionContentState => ({ ...empty, ...extra });
const ask = (requestId: string, question: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
  ({ requestId, questions: [question, ...more] }) as unknown as PendingAskUser;
const permission = (requestId: string, input: Record<string, unknown>, extra: Partial<PendingPermission> = {}) =>
  ({ requestId, toolName: 'Bash', input, ...extra }) as PendingPermission;
const kinds = (list: readonly CompanionDecision[]) => list.map((decision) => decision.kind);
const choice = { question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] };

describe('decision projection', () => {
  it('answers plain questions in place and sends picture choices to the original topic', () => {
    const list = decisionsForSource(source('s'), content({
      pendingAskUser: ask('plain', choice),
      pendingAskUserQueue: [
        ask('picture', { question: 'Which look?', options: [{ label: 'A', preview: '![a](a.png)' }, { label: 'B' }] }),
        ask('multi', { ...choice, multiSelect: true }),
        ask('pages', choice, [{ question: 'And then?' }]),
      ],
    }), false);
    expect(list.map((decision) => decision.requestId)).toEqual(['plain', 'picture', 'multi', 'pages']);
    expect(kinds(list)).toEqual(['question', 'visual', 'open', 'open']);
  });

  it('allows a permission only when its whole content is on screen and the computer is known', () => {
    const project = (value: PendingPermission, extra: Partial<DecisionSource> = {}) =>
      decisionsForSource(source('s', extra), content({ pendingPermission: value }), false)[0]!;
    const shown = project(permission('p', { command: 'git status' }));
    expect(shown.kind === 'permission' && shown.preview).toContain('git status');
    expect(project(permission('p', { command: `echo ${'x'.repeat(2_000)}` })).kind).toBe('open');
    expect(project(permission('p', { command: 'git status' }), { hostUncertain: true }).kind).toBe('open');
    expect(project(permission('p', { serverName: 'mcp' }, { toolName: 'mcp_url' })).kind).toBe('open');
  });

  it('never offers approval for content that is not fully shown', () => {
    const kind = (toolName: string, input: Record<string, unknown>, extra: Partial<DecisionSource> = {}) =>
      decisionsForSource(source('s', extra), content({ pendingPermission: permission('p', input, { toolName }) }), false)[0]!;
    const small = kind('Write', { file_path: '/tmp/a.txt', content: 'hello' });
    expect(small.kind === 'permission' && small.preview).toBe('file_path: /tmp/a.txt\ncontent: hello');
    expect(kind('Write', { file_path: '/tmp/a.txt', content: 'x'.repeat(2_000) }).kind).toBe('open');
    expect(kind('Edit', { file_path: '/tmp/a.txt', old_string: 'a', new_string: 'b\n'.repeat(30) }).kind).toBe('open');
    expect(kind('Write', { file_path: '/tmp/a.txt' }).kind).toBe('open');
    expect(kind('Write', { file_path: '/tmp/a.txt', content: `a${'\n'.repeat(20)}` }).kind).toBe('open');
    const unsandboxed = kind('Bash', { command: 'ls', dangerouslyDisableSandbox: true });
    expect(unsandboxed.kind === 'permission' && unsandboxed.preview).toContain('dangerouslyDisableSandbox: true');
  });

  it('counts queued confirmations and app approvals one by one', () => {
    const items = (ids: string[]) => ids.map((requestId) => ({ requestId })) as never;
    const list = decisionsForSource(source('s'), content({
      pendingGhostGrantConfirm: { requestId: 'g1' } as never, pendingGhostGrantConfirmQueue: items(['g2']),
      pendingRemoteDesktopConfirmation: { requestId: 'd1' } as never, pendingRemoteDesktopConfirmationQueue: items(['d2']),
      pendingAppPermissions: items(['a1', 'a2']),
    }), false);
    expect(list.map((decision) => decision.requestId)).toEqual(['g1', 'g2', 'd1', 'd2', 'a1', 'a2']);
    expect(new Set(kinds(list))).toEqual(new Set(['open']));
  });

  it('only links to the topic when the session runs on an ssh host or its context is not loaded', () => {
    const item = ask('q', choice);
    const [approval] = decisionsForSource(source('s'), content({
      pendingPermission: permission('p', { command: 'ls' }), remoteHostId: 'ssh',
    }), false);
    const [unseen] = decisionsForSource(source('s'), content({
      pendingAskUser: item, unseenContextQuestions: new Set([item]),
    }), false);
    expect([approval?.kind, unseen?.kind]).toEqual(['open', 'open']);
  });

  it('still tells what a long permission is about without repeating the internal review notice', () => {
    const [item] = decisionsForSource(source('s'), content({
      pendingPermission: permission('p', { command: `rsync ${'x'.repeat(2_000)}` }, { autoReviewUnavailable: true, description: 'review notice' }),
    }), false);
    expect(item?.kind === 'open' && item.reason).toBe('long');
    expect(item?.kind === 'open' && item.text?.startsWith('rsync x')).toBe(true);
    expect(item?.kind === 'open' && item.text?.length).toBeLessThanOrEqual(200);
  });

  it('leaves plugin calls and unnamed computers to the original topic', () => {
    const project = (value: PendingPermission, extra: Partial<DecisionSource> = {}) =>
      decisionsForSource(source('s', extra), content({ pendingPermission: value }), false)[0]!.kind;
    const pluginCall = { ghost_id: 'mail', tool: 'send', device: 'other-pc', args: {} };
    expect(project(permission('p', pluginCall, { toolName: 'mcp__cindy__ghost_call' }))).toBe('open');
    expect(project(permission('p', { command: 'ls' }), { deviceId: 'pc' })).toBe('open');
    expect(project(permission('p', { command: 'ls' }), { deviceId: 'pc', deviceName: 'PC' })).toBe('permission');
  });

  it('sends a question to its topic when the picture sits in an option or in the message before it', () => {
    const inOption = ask('option', { question: 'Which?', options: [{ label: 'A', description: '![a](a.png)' }, { label: 'B' }] });
    const before = ask('before', choice);
    const kind = (value: PendingAskUser, extra: Partial<DecisionContentState> = {}) =>
      decisionsForSource(source('s'), content({ pendingAskUser: value, ...extra }), false)[0]!.kind;
    expect(kind(inOption)).toBe('visual');
    expect(kind(before)).toBe('question');
    expect(kind(before, { pictureQuestions: new Set([before]) })).toBe('visual');
    expect(kind(before, { historyLoaded: false })).toBe('open');
  });

  it('does not replace an answer already started in the original topic', () => {
    const list = decisionsForSource(source('s'), content({
      pendingAskUser: ask('started', choice), pendingAskUserQueue: [ask('fresh', choice)], startedAnswerIds: 'started',
    }), false);
    expect(kinds(list)).toEqual(['open', 'question']);
  });

  it('keeps every queued permission addressable', () => {
    const list = decisionsForSource(source('s'), content({
      pendingPermission: permission('first', { command: 'ls' }),
      pendingPermissionQueue: [permission('second', { command: 'pwd' })],
    }), false);
    expect(list.map((decision) => decision.requestId)).toEqual(['first', 'second']);
  });

  it('still offers the original topic when a waiting session has no readable content', () => {
    expect(decisionsForSource(source('s'), null, false)).toEqual([
      expect.objectContaining({ kind: 'open', reason: 'unavailable', title: 's', requestId: null }),
    ]);
    expect(decisionsForSource(source('s'), empty, true)).toEqual([]);
  });

  it('drops a remote roster placeholder once a concrete item explains the wait', () => {
    const task = source('task', { deviceId: 'pc' });
    const roster = source('main', { deviceId: 'pc', fallback: 'roster' });
    const project = (withMain: boolean) => projectCompanionDecisions([task, roster], (item) =>
      item === task ? content({ pendingAskUser: ask('q', choice) })
        : withMain ? content({ pendingAskUser: ask('own', choice) }) : null, () => false).decisions;
    expect(project(false).map((item) => item.requestId)).toEqual(['q']);
    expect(project(true).map((item) => item.requestId)).toEqual(['q', 'own']);
    expect(projectCompanionDecisions([roster], () => null, () => false).decisions).toHaveLength(1);
  });

  it('keeps that placeholder when the item there was sent by a task on this computer', () => {
    const worker = source('worker', { deviceId: 'pc', lead: { sessionId: 'task', deviceId: null } });
    const roster = source('main', { deviceId: 'pc', fallback: 'roster' });
    expect(projectCompanionDecisions([worker, roster], () => null, () => false).decisions.map((item) => item.sessionId))
      .toEqual(['worker', 'main']);
  });

  it('waits for the recheck before offering a placeholder again', () => {
    const some = projectCompanionDecisions([source('s')], () => null, () => false);
    const settling = projectCompanionDecisions([source('s')], () => null, () => true);
    expect(some.decisions).toHaveLength(1);
    expect(settling.decisions).toEqual([]);
  });
});

describe('decision panel items', () => {
  const decisions = (...ids: string[]) => ids.flatMap((id) =>
    decisionsForSource(source(id), content({ pendingAskUser: ask(id, choice) }), false));
  const none = () => undefined;
  const submitted = (status: DecisionSubmission['status']) => (): DecisionSubmission =>
    ({ status, answer: { kind: 'text', text: 'A' } });

  it('adds arrivals on the side that grows and keeps the existing order', () => {
    const [a, b] = decisions('a', 'b');
    const first = reconcileDecisionPanel([], [a!], none, 'end');
    expect(reconcileDecisionPanel(first, [b!, a!], none, 'end').map((item) => item.decision.sessionId)).toEqual(['a', 'b']);
    expect(reconcileDecisionPanel(first, [a!, b!], none, 'start').map((item) => item.decision.sessionId)).toEqual(['b', 'a']);
    expect(reconcileDecisionPanel(first, [a!], none, 'end')).toBe(first);
  });

  it('keeps settled items in place and says how each one ended', () => {
    const [a] = decisions('a');
    const first = reconcileDecisionPanel([], [a!], none, 'end');
    const stateAfter = (submission: () => DecisionSubmission | undefined) =>
      reconcileDecisionPanel(first, [], submission, 'end')[0]?.state;
    expect(stateAfter(submitted('accepted'))).toBe('answered');
    expect(stateAfter(submitted('submitting'))).toBe('waiting');
    expect(stateAfter(submitted('ended'))).toBe('ended');
    expect(stateAfter(submitted('noLongerPending'))).toBe('noLongerPending');
    expect(stateAfter(none)).toBe('elsewhere');
  });

  it('keeps a vanished request open until a fresh decision or an authoritative outcome arrives', () => {
    const [a] = decisions('a');
    const first = reconcileDecisionPanel([], [a!], none, 'end');
    const unconfirmed = reconcileDecisionPanel(first, [], submitted('unconfirmed'), 'end');
    expect(unconfirmed[0]?.state).toBe('waiting');
    const checkedPending = reconcileDecisionPanel(unconfirmed, [], submitted('retry'), 'end');
    expect(checkedPending[0]?.state).toBe('pendingInTopic');
    expect(reconcileDecisionPanel(checkedPending, [a!], submitted('retry'), 'end')[0]?.state).toBe('waiting');
    expect(reconcileDecisionPanel(unconfirmed, [], submitted('noLongerPending'), 'end')[0]?.state).toBe('noLongerPending');
  });

  it('does not add an unavailable placeholder for a session whose card is still submitting', () => {
    const [a] = decisions('a');
    const first = reconcileDecisionPanel([], [a!], none, 'end');
    const placeholder = decisionsForSource(source('a'), null, false);
    const next = reconcileDecisionPanel(first, placeholder, submitted('submitting'), 'end');
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ id: a!.key, state: 'waiting' });
  });

  it('does not claim an unreachable computer has been handled', () => {
    const remote = decisionsForSource(source('r', { deviceId: 'pc' }), content({ pendingAskUser: ask('r', choice) }), false);
    const first = reconcileDecisionPanel([], remote, none, 'end');
    const offline = reconcileDecisionPanel(first, [], none, 'end', () => false);
    expect(offline[0]?.state).toBe('offline');
    expect(reconcileDecisionPanel(offline, remote, none, 'end')[0]?.state).toBe('waiting');
  });

  it('turns a placeholder into the real question without adding a second card', () => {
    const placeholder = decisionsForSource(source('a'), null, false);
    const first = reconcileDecisionPanel([], placeholder, none, 'end');
    const next = reconcileDecisionPanel(first, decisions('a'), none, 'end');
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ id: first[0]!.id, decision: { kind: 'question' }, state: 'waiting' });
  });
});

describe('decision panel layout', () => {
  it('opens above its anchor, stays below the title bar and fits a narrow window', () => {
    const anchor = { left: 300, top: 700, bottom: 728 };
    expect(decisionPanelPlacement(anchor, { width: 1200, height: 800, top: 54 })).toMatchObject({ x: 300, y: 692, maxHeight: 692 - 54, growth: 'start' });
    const narrow = decisionPanelPlacement(anchor, { width: 360, height: 800, top: 54 });
    expect(narrow.x).toBeGreaterThanOrEqual(12);
    expect(narrow.x + narrow.width).toBeLessThanOrEqual(360 - 12);
  });

  it('opens below when the anchor sits too high', () => {
    const placed = decisionPanelPlacement({ left: 300, top: 120, bottom: 150 }, { width: 1200, height: 800, top: 54 });
    expect(placed).toMatchObject({ y: 158, growth: 'end' });
    expect(placed.y + placed.maxHeight).toBeLessThanOrEqual(800 - 12);
  });

  it('notices displaced cards but ignores new ones', () => {
    const before = new Map([['a', 0]]);
    expect(decisionCardsShifted(before, new Map([['a', 0], ['b', 90]]))).toBe(false);
    expect(decisionCardsShifted(before, new Map([['a', 20]]))).toBe(true);
  });
});
