import { mergeTeammateTaskStatus } from '@cindy/maker-shared/teammate-status';
import { describe, expect, it } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { ChatMessage, PendingAskUser } from '@/lib/makerChatStore';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import type { BotProfile } from '../botStore';
import { projectCompanionDecisions, withOwnProblems, type DecisionContentState } from '../companionDecisions';
import type { RemoteBot } from '../remoteBotRoster';
import { localTeammateStatus, remoteTeammateStatus } from '../teammateRosterStatus';
import { classifyBotWorkspaceTasks } from '../useBotWorkspaceData';
import type { AttentionWorker } from '../companionWorkerWaits';
import { collectDecisionSources, groupWorkersByLead, ownCompanionProblem, questionContext, type DecisionSourceInput } from '../useCompanionDecisions';

const waiting = { phase: 'needs-interaction' } as AgentIslandSessionActivity;
const profile = {
  id: 'mate', name: 'Mate', status: 'active',
  sessions: [
    { id: 'main', title: 'Mate', kind: 'chat', role: 'canonical', status: 'active', updatedAt: 1 },
    { id: 'thread', title: 'Topic', kind: 'thread', role: 'thread', status: 'active', updatedAt: 1 },
    { id: 'delegated', title: 'Delegated', kind: 'worker', role: 'delegation', status: 'active', updatedAt: 1 },
    { id: 'old', title: 'Old', kind: 'worker', role: 'delegation', status: 'archived', updatedAt: 1 },
    { id: 'group', title: 'Group', kind: 'group', role: 'group', status: 'active', updatedAt: 1 },
  ],
} as unknown as BotProfile;
const remoteBot = {
  id: 'mate', deviceId: 'pc', deviceName: 'PC', name: 'Mate', sessionId: 'remote-main', online: true,
} as RemoteBot;
const session = (id: string, extra: Partial<Session> = {}) => ({
  id, title: id, status: 'active', workingDir: '/tmp/app', agentKind: 'cc',
  createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z', ...extra,
}) as Session;

type EvaluateInput = Partial<Omit<DecisionSourceInput, 'activities'>> & {
  activities?: ReadonlyMap<string, AgentIslandSessionActivity>;
};

function evaluate(input: EvaluateInput, tasks: Session[] = [], awaiting: string[] = [],
  contents: Readonly<Record<string, DecisionContentState>> = {}) {
  const activities = input.activities ?? new Map<string, AgentIslandSessionActivity>();
  const summary = classifyBotWorkspaceTasks(
    tasks, new Set(), new Map(awaiting.map((id) => [id, 'awaiting' as const])), new Map(), () => null);
  const { waiting: sources, failed } = collectDecisionSources({
    bots: [], remoteBots: [], summary, workersByLead: new Map(), waitingSessionIds: new Set(), mainSessionId: 'open-chat', remotePhaseOf: () => undefined, ...input, activities,
  });
  const projected = projectCompanionDecisions(sources, (source) => contents[source.contentSessionId] ?? null, () => false, failed);
  const base = input.bots?.length ? localTeammateStatus(input.bots[0]!, activities, false, input.waitingSessionIds)
    : input.remoteBots?.length ? remoteTeammateStatus(input.remoteBots[0]!, false) : 'idle';
  const before = mergeTeammateTaskStatus(base, summary);
  const state = withOwnProblems(projected, [...input.bots ?? [], ...input.remoteBots ?? []].flatMap(ownCompanionProblem));
  return { sources, count: state.decisions.length, requests: state.decisions.map((item) => item.requestId), problems: state.problems, before };
}

describe('everything that lights the waiting dot can be answered from the main chat', () => {
  it.each([
    ['nothing', {}, [], [], 0],
    ['main chat', { bots: [profile], activities: new Map([['main', waiting]]) }, [], [], 1],
    ['topic', { bots: [profile], activities: new Map([['thread', waiting]]) }, [], [], 1],
    ['delegated task', { bots: [profile], activities: new Map([['delegated', waiting]]) }, [], [], 1],
    ['group and archived sessions', { bots: [profile], activities: new Map([['group', waiting], ['old', waiting]]) }, [], [], 0],
    ['dispatched task', { bots: [profile] }, [session('task')], ['task'], 1],
    ['remote dispatched task', { bots: [profile] }, [session('far', { deviceLinkDeviceId: 'pc' })], ['far'], 1],
    ['remote companion', { remoteBots: [{ ...remoteBot, teammateActivity: { phase: 'needs-interaction' } }] }, [], [], 1],
    ['every place at once', {
      bots: [profile], activities: new Map([['main', waiting], ['thread', waiting], ['delegated', waiting]]),
    }, [session('task'), session('delegated')], ['task', 'delegated'], 4],
  ] as const)('%s', (_name, input, tasks, awaiting, count) => {
    const result = evaluate(input as EvaluateInput, [...tasks], [...awaiting]);
    expect(result.count).toBe(count);
    expect(result.before === 'awaiting').toBe(count > 0);
  });

  const worker = (id: string, extra: Partial<AttentionWorker> = {}): AttentionWorker => ({
    leadSessionId: 'lead', leadDeviceId: null, workerSessionId: id, contentSessionId: id,
    deviceId: null, deviceName: null, hostUncertain: false, failed: false, ...extra,
  });

  it('lists every waiting worker instead of its lead', () => {
    const { sources, count } = evaluate({
      workersByLead: groupWorkersByLead([worker('one'), worker('two'), worker('other', { leadSessionId: 'elsewhere' })]),
    }, [session('lead')], ['lead']);
    expect(sources.filter((source) => !source.fallback)).toEqual([
      expect.objectContaining({ sessionId: 'one', title: 'lead', lead: { sessionId: 'lead', deviceId: null } }),
      expect.objectContaining({ sessionId: 'two', title: 'lead', lead: { sessionId: 'lead', deviceId: null } }),
    ]);
    expect(count).toBe(2);
  });

  it('keeps the lead computer for navigation and the worker computer for the answer', () => {
    const { sources } = evaluate({
      bots: [profile],
      workersByLead: groupWorkersByLead([
        worker('proxy', { leadSessionId: 'main', contentSessionId: 'far-chat', deviceId: 'pc', deviceName: 'PC' }),
      ]),
    });
    expect(sources).toEqual([expect.objectContaining({
      sessionId: 'proxy', contentSessionId: 'far-chat', deviceId: 'pc', deviceName: 'PC',
      lead: { sessionId: 'main', deviceId: null },
    })]);
  });

  it('keeps one computer from hiding what another computer waits for', () => {
    const asking = { ...remoteBot, teammateActivity: { phase: 'needs-interaction' } } as RemoteBot;
    const { sources, count } = evaluate({
      bots: [profile], waitingSessionIds: new Set(['main']),
      remoteBots: [asking, { ...asking, deviceId: 'mini', deviceName: 'Mini', sessionId: 'mini-main' }],
    });
    expect(sources.map((source) => source.sessionId)).toEqual(['main', 'remote-main', 'mini-main']);
    expect(count).toBe(3);
  });

  it('does not mix up leads that share an id on two computers', () => {
    const { sources } = evaluate({
      bots: [profile], workersByLead: groupWorkersByLead([worker('w', { leadSessionId: 'main', leadDeviceId: 'pc' })]),
    });
    expect(sources).toEqual([]);
  });

  it('lists a dispatched task that holds a request its own status does not report', () => {
    const tasks = [session('task', { autoContinuePending: true })];
    expect(evaluate({ bots: [profile] }, tasks).count).toBe(0);
    expect(evaluate({ bots: [profile], waitingSessionIds: new Set(['task']) }, tasks).sources)
      .toMatchObject([{ sessionId: 'task', waiting: true }]);
  });

  it('lists a main chat or topic that holds a question before any activity signal arrives', () => {
    const { sources, before } = evaluate({ bots: [profile], waitingSessionIds: new Set(['main', 'thread', 'group', 'old']) });
    expect(sources.map((source) => source.sessionId)).toEqual(['main', 'thread']);
    expect(before).toBe('awaiting');
    expect(evaluate({ bots: [profile], waitingSessionIds: new Set(['group', 'old']) }).before).not.toBe('awaiting');
  });

  it('counts requests rather than tasks and drops only the one that was answered', () => {
    const content = (questions: string[], permissions: string[]) => ({
      historyLoaded: true, startedAnswerIds: '',
      pendingAskUserQueue: questions.map((requestId) => ({ requestId, questions: [{ question: 'Which?', options: [{ label: 'A' }] }] })),
      pendingPermissionQueue: permissions.map((requestId) => ({ requestId, toolName: 'Read', input: { file_path: `/tmp/${requestId}` } })),
    }) as unknown as DecisionContentState;
    const seen = (questions: string[], permissions: string[]) => evaluate(
      { bots: [profile], waitingSessionIds: new Set(questions.length ? ['thread'] : []) },
      [session('task')], permissions.length ? ['task'] : [],
      { thread: content(questions, []), task: content([], permissions) },
    );
    expect(seen(['q'], ['first', 'second']).requests).toEqual(['q', 'first', 'second']);
    expect(seen([], ['first', 'second']).requests).toEqual(['first', 'second']);
    expect(seen([], ['second']).requests).toEqual(['second']);
    expect(seen([], []).requests).toEqual([]);
  });

  it('marks work on an ssh host as uncertain', () => {
    expect(evaluate({}, [session('ssh', { remoteHostId: 'host' })], ['ssh']).sources[0]?.hostUncertain).toBe(true);
  });
});

it('does not call a question plain while the start of its turn is on an earlier page', () => {
  const message = (role: string, content: string) => ({ clientId: content, role, content, text: content }) as unknown as ChatMessage;
  const ask = { requestId: 'q', questions: [{ question: 'Which?' }] } as unknown as PendingAskUser;
  const reply = message('assistant', 'here they are');
  expect(questionContext([reply], ask, true)).toBe('unseen');
  expect(questionContext([message('user', 'draw'), reply], ask, true)).toBe('plain');
  expect(questionContext([reply], ask, false)).toBe('plain');
  const asked = { ...message('ask_user', 'Which?'), askUserRequestId: 'q' } as ChatMessage;
  expect(questionContext([reply, asked, message('user', 'by the way')], ask, true)).toBe('unseen');
});

describe('everything that lights the failed dot is named in the main chat', () => {
  const failed = { phase: 'error' } as AgentIslandSessionActivity;
  const interrupted = { interruptedTurnStartedAt: 1 };
  const far = { deviceLinkDeviceId: 'pc', deviceLinkDeviceName: 'PC' };
  const farWorker: AttentionWorker = {
    leadSessionId: 'lead', leadDeviceId: 'pc', workerSessionId: 'w', contentSessionId: 'w',
    deviceId: 'pc', deviceName: 'PC', hostUncertain: false, failed: true,
  };
  it.each([
    ['main chat', { bots: [profile], activities: new Map([['main', failed]]) }, [], ['main', null, null]],
    ['topic', { bots: [profile], activities: new Map([['thread', failed]]) }, [], ['thread', null, null]],
    ['delegated task', { bots: [profile], activities: new Map([['delegated', failed]]) }, [], ['delegated', null, null]],
    ['dispatched task', { bots: [profile] }, [session('task', interrupted)], ['task', null, null]],
    ['task on another computer', { bots: [profile] }, [session('far', { ...interrupted, ...far })], ['far', 'pc', null]],
    ['worker', { workersByLead: groupWorkersByLead([farWorker]) }, [session('lead', far)], ['w', 'pc', null]],
    ['companion without a task', { bots: [{ ...profile, needsAttention: true, failureReason: 'provider_quota_limit' }] }, [], ['main', null, 'quota']],
    ['remote main chat', { remoteBots: [{ ...remoteBot, teammateActivity: { phase: 'error' } }] }, [], ['remote-main', 'pc', null]],
    ['remote main chat with an unknown connection', { remoteBots: [{ ...remoteBot, online: false, connectionKnown: false, teammateActivity: { phase: 'error' } }] }, [], ['remote-main', 'pc', null]],
    ['remote companion without a task', { remoteBots: [{ ...remoteBot, needsAttention: true }] }, [], ['remote-main', 'pc', 'attention']],
  ] as const)('%s', (_name, input, tasks, [sessionId, deviceId, cause]) => {
    const { problems, count, before } = evaluate(input as unknown as EvaluateInput, [...tasks]);
    expect(problems).toEqual([expect.objectContaining({ sessionId, deviceId, cause })]);
    expect(count).toBe(0);
    if (!('workersByLead' in input) && sessionId !== 'thread') expect(before).toBe('error');
  });

  it('has an entry whenever the merged status is an error, and none once the task runs again', () => {
    const broken = session('task', interrupted);
    const first = evaluate({ bots: [profile] }, [broken]);
    expect(first.before).toBe('error');
    expect(first.problems).toHaveLength(1);
    const resumed = evaluate({ bots: [profile] }, [{ ...broken, autoContinuePending: true }]);
    expect(resumed.problems).toEqual([]);
    expect(resumed.before).not.toBe('error');
  });

  it('leaves out the failure the open chat already shows, but still says why the companion cannot work', () => {
    const input: EvaluateInput = { bots: [profile], mainSessionId: 'main', activities: new Map([['main', failed], ['thread', failed]]) };
    expect(evaluate(input).problems.map((problem) => problem.sessionId)).toEqual(['thread']);
    const blocked = { ...profile, needsAttention: true, failureReason: 'provider_quota_limit' } as BotProfile;
    expect(evaluate({ bots: [blocked], mainSessionId: 'main' }).problems)
      .toEqual([expect.objectContaining({ sessionId: 'main', cause: 'quota' })]);
  });

  it('does not call a computer that is merely offline a failure', () => {
    expect(evaluate({ remoteBots: [{ ...remoteBot, online: false }] }).problems).toEqual([]);
  });

  it('counts one failed task on another computer once, although that roster repeats it for the companion', () => {
    const roster = { remoteBots: [{ ...remoteBot, teammateActivity: { phase: 'error' as const } }] };
    const once = evaluate(roster, [session('far', { ...interrupted, ...far })]);
    expect(once.problems.map((problem) => problem.sessionId)).toEqual(['far']);
    const elsewhere = evaluate(roster, [session('far', { ...interrupted, deviceLinkDeviceId: 'mini', deviceLinkDeviceName: 'Mini' })]);
    expect(elsewhere.problems.map((problem) => problem.sessionId).sort()).toEqual(['far', 'remote-main']);
  });

  it('lists the main chat of a remote companion next to a failed task when it failed by itself', () => {
    const both = evaluate({
      remoteBots: [{ ...remoteBot, teammateActivity: { phase: 'error' } }], remotePhaseOf: () => 'error',
    }, [session('far', { ...interrupted, ...far })]);
    expect(both.problems.map((problem) => problem.sessionId).sort()).toEqual(['far', 'remote-main']);
  });

  it('keeps failures out of the count of things to decide', () => {
    const both = evaluate({ bots: [profile] }, [session('ask'), session('broken', interrupted)], ['ask']);
    expect([both.count, both.problems.length]).toEqual([1, 1]);
  });
});
