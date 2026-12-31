// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SystemCard } from '@/components/chat/SystemCard';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { makerChatStore } from '@/lib/makerChatStore';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../../shared/orca-worker-project';
import type { AgentInputProjection } from '../../../../shared/agentInputQueue';
import { OrcaTeamEnableChatCard, OrcaTeamCardActionsContext } from '../OrcaTeamEnableChatCard';
import { revalidateWorkersProjection } from '../hooks/workerProjectionStore';
import { useOrcaTeamEnableRun } from '../OrcaTeamEnableDialog';
import { useOrcaTeamCanvasProgress } from '../OrcaTeamEnableProgress';
import { dispatchDeferredUiAssignment } from '../deferredUiAssignment';
import type { OrcaMemberCreationResult } from '../orcaMemberCreation';
import { orcaTeamEnableRuns, type TeamEnableMember } from '../orcaTeamEnableRun';
import { registerLeadWorkerCreationDialog } from '../orcaLeadTeamEditor';
import type { WorkerTeamDraft } from '../workerTeamDraft';

vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/features/learn/LearnStatusCard', () => ({ LearnStatusCard: () => null }));
vi.mock('@/components/new-chat/ModelIconMark', () => ({
  ModelIconMark: ({ providerId }: { providerId: string }) => <span data-model-icon={providerId} />,
}));
vi.mock('@/hooks/useDeviceProviders', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));

const draft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
const viewId = 'lead-pane';
const members: TeamEnableMember[] = [
  { id: 'dev-1', displayName: '开发 1', modelLabel: 'GPT-6.2-Sol', form: {
    role: 'developer', model: 'gpt-6.2-sol', agent: 'codex', providerId: null, initialTask: 'Fix the issue',
  } },
  { id: 'dev-2', displayName: '开发 2', modelLabel: 'Sonnet 4.6', form: {
    role: 'developer', model: 'claude-sonnet-4-6', agent: 'claude-code', providerId: null, initialTask: '',
    executionDeviceId: 'office', executionDeviceName: 'Windows 工作站',
  } },
  { id: 'review', displayName: '审查', form: {
    role: 'reviewer', model: 'gpt-6.2-sol', agent: 'codex', providerId: null, initialTask: '',
  } },
];
const noTeam = { teamId: null, hardLimit: 5, workers: [] };
const activeTeam = { teamId: 'team', hardLimit: 5, workers: [
  { workerId: 'worker-1', sessionId: 'worker-session-1', label: 'developer', status: 'idle' as const },
] };
const send = vi.fn();
const persist = vi.fn();

function created(lead: string, number: number, dispatched: boolean): Extract<OrcaMemberCreationResult, { status: 'created' }> {
  return {
    status: 'created', leadSessionId: lead, workerId: `worker-${number}`, workerSessionId: `worker-session-${number}`,
    label: number === 1 ? 'developer' : 'developer-2', dispatched,
  };
}

function LeadTimeline({ sessionId }: { sessionId: string }) {
  const snapshot = useSyncExternalStore(
    listener => makerChatStore.subscribe(sessionId, listener),
    () => makerChatStore.getSnapshot(sessionId),
  );
  return <OrcaTeamCardActionsContext.Provider value={{ viewId }}>
    {snapshot.messages.map(row => row.systemCardType && (
      <SystemCard key={row.clientId} cardType={row.systemCardType} data={row.systemCardData} sessionId={sessionId} />
    ))}
  </OrcaTeamCardActionsContext.Provider>;
}

beforeEach(async () => {
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', undefined);
  vi.stubGlobal('electronAPI', { maker: { send }, localDb: { messages: { create: persist } } });
  send.mockClear();
  persist.mockClear();
  setDataOwnerGeneration('chat-card-owner');
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await i18n.changeLanguage('en');
});

it('hides the team status card and its progress actions in a production build with team mode disabled', async () => {
  const lead = 'disabled-lead';
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead,
    members: [members[0]!],
    enableFirst: async () => created(lead, 1, false),
    append: async () => created(lead, 2, false),
    readActiveTeamState: async () => noTeam,
    readRoster: async () => activeTeam,
  }, draft, vi.fn(), { viewId })!;
  expect(makerChatStore.getSnapshot(lead).messages[0]?.systemCardData).toEqual({ runId: run.id });

  await run.queue.start();
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
  const { container } = render(<LeadTimeline sessionId={lead} />);
  expect(container.childElementCount).toBe(0);
});

it('updates the same local card in the background and retries only a definite failure', async () => {
  const lead = 'existing-lead';
  const first = Promise.withResolvers<OrcaMemberCreationResult>();
  const failure = Promise.withResolvers<OrcaMemberCreationResult>();
  const lost = Promise.withResolvers<OrcaMemberCreationResult>();
  const enableFirst = vi.fn(() => first.promise);
  const append = vi.fn()
    .mockReturnValueOnce(failure.promise)
    .mockReturnValueOnce(lost.promise)
    .mockResolvedValueOnce(created(lead, 2, false));
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members, enableFirst, append,
    readActiveTeamState: async () => enableFirst.mock.calls.length ? activeTeam : noTeam,
    readRoster: async () => activeTeam,
  }, draft, vi.fn(), { viewId })!;
  const finishing = run.queue.start();
  const localCard = makerChatStore.getSnapshot(lead).messages[0];
  expect(localCard).toMatchObject({ systemCardType: 'orca-team-enable', isLocalSystemCard: true, content: '', systemCardData: { runId: run.id } });

  render(<LeadTimeline sessionId={lead} />);
  expect(screen.getByRole('heading', { name: '正在创建团队' })).toBeTruthy();
  expect(screen.getByText('已就绪 0 / 3 人')).toBeTruthy();
  expect(screen.getByRole('button', { name: '查看团队' }).closest('header')).toBeTruthy();
  const developer = within(screen.getByText('开发 2').closest('li')!);
  expect(screen.queryByText('developer-2')).toBeNull();
  expect(developer.getByText('Windows 工作站')).toBeTruthy();
  expect(developer.getByText('Sonnet 4.6')).toBeTruthy();
  expect(developer.getByRole('img', { name: 'Claude Code' }).getAttribute('title')).toBe('Claude Code');
  expect(developer.queryByText('Claude Code')).toBeNull();

  await act(async () => {
    orcaTeamEnableRuns.background(viewId);
    first.resolve(created(lead, 1, true));
    failure.resolve({ status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Prepare failed') } });
    lost.resolve({ status: 'uncertain', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Lost receipt') } });
    await finishing;
  });
  expect(screen.getByRole('heading', { name: '团队建好了一部分' })).toBeTruthy();
  expect(screen.getByText('已就绪 1 / 3 人')).toBeTruthy();
  expect(screen.getByText('已就绪 · 首条任务已发送')).toBeTruthy();
  expect(screen.getByText(/^待核实/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '查看团队' }));
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
  await act(async () => {
    const retry = screen.getByRole('button', { name: '重试创建失败的成员' });
    expect(retry.closest('header')).toBeTruthy();
    fireEvent.click(retry);
    await run.queue.start();
  });
  expect(append.mock.calls.slice(2)).toEqual([[expect.objectContaining({ leadSessionId: lead, label: 'developer-2' })]]);
  expect(screen.getByText('已就绪 2 / 3 人')).toBeTruthy();
  expect(screen.getByText('已就绪 · 等待分配任务')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试创建失败的成员' })).toBeNull();
  expect(makerChatStore.getSnapshot(lead).messages).toEqual([localCard]);
  expect(send).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});

it('retries without a team view only while the session allows card actions', async () => {
  const lead = 'lead-without-team-view';
  const enableFirst = vi.fn<() => Promise<OrcaMemberCreationResult>>()
    .mockResolvedValueOnce({
      status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Prepare failed') },
    })
    .mockResolvedValueOnce(created(lead, 1, true));
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: members.slice(0, 1), enableFirst,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, undefined, {})!;
  await run.queue.start();

  const card = <OrcaTeamEnableChatCard sessionId={lead} runId={run.id} />;
  const { rerender } = render(
    <OrcaTeamCardActionsContext.Provider value={{ viewId: null }}>{card}</OrcaTeamCardActionsContext.Provider>,
  );
  expect(screen.getByRole('button', { name: '重试创建失败的成员' })).toBeTruthy();

  rerender(<OrcaTeamCardActionsContext.Provider value={null}>{card}</OrcaTeamCardActionsContext.Provider>);
  expect(screen.getByText('已就绪 0 / 1 人')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试创建失败的成员' })).toBeNull();
  expect(enableFirst).toHaveBeenCalledTimes(1);

  rerender(<OrcaTeamCardActionsContext.Provider value={{ viewId: null }}>{card}</OrcaTeamCardActionsContext.Provider>);
  expect(screen.queryByRole('button', { name: '查看团队' })).toBeNull();
  const retry = screen.getByRole('button', { name: '重试创建失败的成员' });
  expect(retry.closest('header')).toBeTruthy();
  await act(async () => {
    fireEvent.click(retry);
    await run.queue.start();
  });
  expect(enableFirst).toHaveBeenCalledTimes(2);
  expect(screen.getByText('已就绪 1 / 1 人')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试创建失败的成员' })).toBeNull();
});

it('replaces an unresolved route with the actual model after the final member is created', async () => {
  const lead = 'lead-with-route';
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const member = {
    ...members[0],
    modelLabel: '专家',
    form: { ...members[0].form, model: 'gpt-5.6-sol', modelGroup: '1dc0967d-1983-4cf4-af5b-580a6795b4bf', routeTaskEffort: 'low' },
  };
  const listWorkersByLead = vi.fn(async () => [{
    id: 'worker-1', sessionId: 'worker-session-1',
    session: { agentKind: 'codex', model: 'byok-openai-codex/gpt-6.2-sol', modelGroupRouteName: '专家', effort: 'medium' },
  }]);
  Object.assign(window.electronAPI.localDb, { orcaWorkflows: { listWorkersByLead } });
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: [member], enableFirst: () => receipt.promise,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  const finishing = run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  expect(screen.getByText('专家')).toBeTruthy();
  expect(screen.queryByText('GPT-5.6-Sol')).toBeNull();

  await act(async () => {
    receipt.resolve(created(lead, 1, true));
    await finishing;
    await revalidateWorkersProjection(lead);
  });

  const card = screen.getByRole('region', { name: '团队全部建好' });
  expect(Array.from(card.children, ({ tagName }) => tagName)).toEqual(['HEADER', 'UL']);
  expect(within(card).getByRole('listitem')).toBeTruthy();
  expect(within(card).getByText('已就绪 1 / 1 人').closest('header')).toBeTruthy();
  expect(within(card).getByRole('button', { name: '查看团队' }).closest('header')).toBeTruthy();
  expect(screen.getByText('GPT-6.2 Sol · 中')).toBeTruthy();
  expect(screen.queryByText('专家')).toBeNull();
});

it('shows the actual routed model instead of the raw plugin model id when an ACP source route picks another candidate', async () => {
  const lead = 'lead-with-acp-source-route';
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const member = {
    ...members[0],
    modelLabel: 'Plugin GPT',
    pluginEngineName: 'Plugin Engine',
    form: {
      ...members[0].form,
      agent: 'acp' as const,
      providerId: 'plugin-engine-a',
      model: 'plugin-a/gpt-6.2-sol',
      modelGroup: 'src:shared-gpt-6.2-sol',
      routeTaskEffort: 'low',
    },
  };
  const listWorkersByLead = vi.fn(async () => [{
    id: 'worker-1', sessionId: 'worker-session-1',
    session: { agentKind: 'codex', model: 'byok-openai-codex/gpt-6.2-sol', modelGroupRouteName: 'GPT-6.2 Sol', effort: 'medium' },
  }]);
  Object.assign(window.electronAPI.localDb, { orcaWorkflows: { listWorkersByLead } });
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: [member], enableFirst: () => receipt.promise,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  const finishing = run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  expect(screen.getByText('Plugin GPT')).toBeTruthy();

  await act(async () => {
    receipt.resolve(created(lead, 1, true));
    await finishing;
    await revalidateWorkersProjection(lead);
  });

  expect(screen.getByText('GPT-6.2 Sol · 中')).toBeTruthy();
  expect(screen.queryByText(/plugin-a\/gpt-6\.2-sol/)).toBeNull();
});

it.each([
  { scenario: 'named remote', leadDeviceId: 'studio', computer: { name: 'Mac Studio', platform: 'darwin', isCurrent: false }, label: 'Mac Studio' },
  { scenario: 'unnamed remote', leadDeviceId: 'studio', computer: { name: 'Lead 所在电脑', platform: null, isCurrent: false, nameIsFallback: true }, label: '任务所在电脑' },
  { scenario: 'remote without a canvas', leadDeviceId: 'studio', computer: undefined, label: '任务所在电脑' },
  { scenario: 'local', leadDeviceId: undefined, computer: undefined, label: '本机' },
  { scenario: 'named local', leadDeviceId: undefined, computer: { name: 'Local workstation with a long name', platform: 'darwin', isCurrent: true }, label: '本机' },
])('shows the default execution computer for $scenario and preserves explicitly named devices', async ({ scenario, leadDeviceId, computer, label }) => {
  const lead = `summary-device-${scenario}`;
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, leadDeviceId, members: members.slice(0, 2), enableFirst: () => receipt.promise,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId, canvas: computer ? { lead: { name: lead, computer }, devices: [], members: {} } : undefined })!;
  const finishing = run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  const [defaultMember, explicitMember] = screen.getAllByRole('listitem');
  expect(within(defaultMember).getByText(label)).toBeTruthy();
  expect(within(explicitMember).getByText('Windows 工作站')).toBeTruthy();
  await act(async () => {
    receipt.resolve(created(lead, 1, false));
    await finishing;
  });
});

it.each([
  { ready: 2, title: '成员已添加' },
  { ready: 1, title: '部分成员已添加' },
  { ready: 0, title: '添加成员未完成' },
])('labels an append summary $title for $ready created members', async ({ ready, title }) => {
  const lead = `append-summary-${ready}`;
  const release = Promise.withResolvers<void>();
  const append = vi.fn(async ({ label }): Promise<OrcaMemberCreationResult> => {
    await release.promise;
    const index = label === 'developer-2' ? 1 : 2;
    return index <= ready ? { ...created(lead, index + 1, false), label }
      : { status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Prepare failed') } };
  });
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: members.slice(0, 2), expectedTeamId: activeTeam.teamId, append,
    readActiveTeamState: async () => activeTeam, readRoster: async () => activeTeam,
  }, draft, undefined, { viewId, appendTeam: { id: activeTeam.teamId, existingMembers: [] } })!;
  const finishing = run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  expect(screen.getByRole('heading', { name: '正在添加成员' })).toBeTruthy();
  await act(async () => {
    release.resolve();
    await finishing;
  });
  expect(screen.getByRole('heading', { name: title })).toBeTruthy();
  expect(screen.getByText(`已就绪 ${ready} / 2 人`)).toBeTruthy();
});

it.each([false, true])('shows the submitted companion model choice in progress and summary (explicit=%s)', async explicit => {
  const lead = `companion-model-${explicit}`;
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const member: TeamEnableMember = {
    ...members[1],
    displayName: '写作伙伴',
    botName: '写作伙伴',
    form: { ...members[1].form, botId: 'writer', model: explicit ? members[1].form.model : '' },
  };
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: [member], enableFirst: () => receipt.promise,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  const expectModelChoice = (row: HTMLElement) => {
    const content = within(row);
    expect(content.getByText('Windows 工作站')).toBeTruthy();
    expect(content.getByText(explicit ? 'Sonnet 4.6' : i18n.t('orca.teamChatCard.companionModel'))).toBeTruthy();
    const mark = content.queryByRole('img', { name: 'Claude Code' });
    expect(mark?.getAttribute('title') ?? null).toBe(explicit ? 'Claude Code' : null);
    expect(content.queryByText('Claude Code')).toBeNull();
  };
  const finishing = run.queue.start();
  try {
    render(<LeadTimeline sessionId={lead} />);
    expectModelChoice(screen.getByRole('listitem'));
  } finally {
    await act(async () => {
      receipt.resolve(created(lead, 1, false));
      await finishing;
    });
  }
  const summary = screen.getByRole('region', { name: '团队全部建好' });
  expectModelChoice(within(summary).getByRole('listitem'));
});

it('rebuilds the Lead timeline with the original card after eviction and leaves the run in the menu', async () => {
  const lead = 'evicted-lead';
  const clearSession = vi.fn(async (sessionId: string): Promise<AgentInputProjection> => ({
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null,
    errorRetryText: null, credentialSwitchWait: null,
  }));
  vi.stubGlobal('electronAPI', {
    maker: { send, input: { clearSession }, closeSession: async () => undefined, getPendingInteractions: async () => [] },
    localDb: {
      messages: { create: persist, list: async () => [] },
      sessions: { get: async () => ({ id: lead, agentKind: 'cc' }), update: async () => ({ id: lead }) },
    },
  });
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: members.slice(0, 1), enableFirst: async () => created(lead, 1, true),
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  await run.queue.start();
  const menu = renderHook(() => useOrcaTeamEnableRun(lead, viewId));
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));
  expect(menu.result.current).toMatchObject({ run, viewing: false });

  const initialSnapshot = makerChatStore.getSnapshot(lead);
  const [card] = initialSnapshot.messages;
  for (let index = 0; index < 24; index++) makerChatStore.getSnapshot(`other-session-${index}`);
  const restored = makerChatStore.getSnapshot(lead);
  expect(restored).not.toBe(initialSnapshot);
  expect(restored.messages).toEqual([]);

  const timeline = render(<LeadTimeline sessionId={lead} />);
  await act(async () => makerChatStore.ensureInitialMessages(lead));
  expect(screen.getAllByRole('region', { name: '团队全部建好' })).toHaveLength(1);
  expect(makerChatStore.getSnapshot(lead).messages).toEqual([card]);
  await act(async () => makerChatStore.clearSession(lead));
  expect(clearSession).toHaveBeenCalledExactlyOnceWith(lead, expect.any(String));
  expect(screen.queryByRole('region')).toBeNull();
  timeline.unmount();
  for (let index = 0; index < 24; index++) makerChatStore.getSnapshot(`other-session-${index}`);
  expect(makerChatStore.getSnapshot(lead).messages).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});

it('distinguishes a queued first task, an unconfirmed delivery, and a member with no task', async () => {
  const lead = 'task-delivery-lead';
  const queued = {
    ...created(lead, 1, false),
    dispatchOutcome: { kind: 'session-dispatch', source: 'create-worker', dispatched: true, wakeKind: 'queued' },
  } as const;
  const unconfirmed = {
    ...created(lead, 2, false),
    dispatchOutcome: {
      kind: 'host-send', source: 'create-worker', context: 'first task', accepted: false,
      code: 'DELIVERY_UNKNOWN', message: 'No receipt',
    },
  } as const;
  const enableFirst = vi.fn(async () => queued);
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead,
    members: [members[0], { ...members[1], form: { ...members[1].form, initialTask: 'Review the issue' } }, members[2]],
    enableFirst,
    append: vi.fn().mockResolvedValueOnce(unconfirmed).mockResolvedValueOnce(created(lead, 3, false)),
    readActiveTeamState: async () => enableFirst.mock.calls.length ? activeTeam : noTeam,
    readRoster: async () => activeTeam,
  }, draft, vi.fn(), { viewId })!;
  await run.queue.start();

  render(<LeadTimeline sessionId={lead} />);
  const [first, second, third] = screen.getAllByRole('listitem');
  expect(within(first).getByText('已就绪 · 首条任务已排队')).toBeTruthy();
  expect(within(second).getByText('暂时无法确认首条任务是否已发送')).toBeTruthy();
  expect(within(second).queryByText('已就绪 · 等待分配任务')).toBeNull();
  expect(within(third).getByText('已就绪 · 等待分配任务')).toBeTruthy();
});

it.each([
  { wakeKind: 'resumed', label: '已就绪 · 首条任务已发送', otherLabel: '已就绪 · 首条任务已排队' },
  { wakeKind: 'queued', label: '已就绪 · 首条任务已排队', otherLabel: '已就绪 · 首条任务已发送' },
])('shows the first deferred assignment as $wakeKind after the Host confirms it', async ({ wakeKind, label, otherLabel }) => {
  const lead = `first-assignment-chat-card-${wakeKind}`;
  const dispatch = vi.fn(async () => ({ ok: true, wakeKind }));
  vi.stubGlobal('electronAPI', { maker: { send, dispatchOrcaUiAssignment: dispatch }, localDb: { messages: { create: persist } } });
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: members.slice(0, 1), enableFirst: async () => created(lead, 1, false),
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), {})!;
  await run.queue.start();

  render(<LeadTimeline sessionId={lead} />);
  const first = within(screen.getByRole('listitem'));
  expect(first.getByText('暂时无法确认首条任务是否已发送')).toBeTruthy();
  expect(first.queryByText(label)).toBeNull();

  await act(async () => dispatchDeferredUiAssignment(lead, {
    workerSessionId: 'worker-session-1',
    initialTask: members[0].form.initialTask,
    snapshotBeforeMs: 1_000,
  }));

  expect(dispatch).toHaveBeenCalledExactlyOnceWith(lead, 'worker-session-1', members[0].form.initialTask, 1_000, true);
  expect(first.queryByText('暂时无法确认首条任务是否已发送')).toBeNull();
  expect(first.getByText(label)).toBeTruthy();
  expect(first.queryByText(otherLabel)).toBeNull();
});

it.each([false, true])('binds the card to the confirmed companion Lead and ignores an old owner receipt (switch=%s)', async switchOwner => {
  const source = `companion-source-${switchOwner}`;
  const lead = `new-lead-${switchOwner}`;
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const started = Promise.withResolvers<void>();
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: source, members: members.slice(0, 1),
    enableFirst: () => { started.resolve(); return receipt.promise; },
    append: vi.fn(), readActiveTeamState: async () => noTeam,
    readRoster: async () => noTeam,
  }, draft, vi.fn(), { viewId, createsCompanionLead: true })!;
  const finishing = run.queue.start();
  await started.promise;
  const timeline = render(<LeadTimeline sessionId={lead} />);
  expect(screen.queryByRole('heading')).toBeNull();
  expect(makerChatStore.getSnapshot(source).messages).toEqual([]);
  await act(async () => {
    if (switchOwner) setDataOwnerGeneration('another-owner');
    receipt.resolve(created(lead, 1, false));
    await finishing;
  });

  expect(makerChatStore.getSnapshot(source).messages).toEqual([]);
  if (switchOwner) {
    expect(makerChatStore.getSnapshot(lead).messages).toEqual([]);
    expect(screen.queryByRole('heading')).toBeNull();
  } else {
    const card = screen.getByRole('region', { name: '团队全部建好' });
    expect(within(card).getByText('已就绪 1 / 1 人')).toBeTruthy();
    act(() => setDataOwnerGeneration('another-owner'));
    expect(within(timeline.container).queryByRole('region')).toBeNull();
    expect(makerChatStore.getSnapshot(lead).messages).toEqual([]);
  }
});

it('shows each member provider with its route or remote badge in the creation card', async () => {
  const lead = 'provider-mark-lead';
  const sourced: TeamEnableMember[] = [
    { id: 'routed', displayName: '路由开发', modelLabel: 'Fast route', form: {
      role: 'developer', model: 'claude-sonnet-4-6', agent: 'claude-code', providerId: 'anthropic', modelGroup: 'fast', initialTask: '',
    } },
    { id: 'remote', displayName: '远端审查', form: {
      role: 'reviewer', model: 'gpt-6.2-sol', agent: 'codex', providerId: 'openai', initialTask: '',
      executionDeviceId: 'office', executionDeviceName: 'Windows 工作站',
    } },
  ];
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: sourced, enableFirst: () => new Promise(() => {}),
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  void run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  const [routedRow, remoteRow] = screen.getAllByRole('listitem');
  const routed = within(routedRow!).getByRole('img', { name: 'Claude Code' });
  expect(routed.querySelector('[data-route-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
  expect(routed.querySelector('[data-remote-source-mark]')).toBeNull();
  const remote = within(remoteRow!).getByRole('img', { name: 'Codex' });
  expect(remote.querySelector('[data-remote-source-mark] [data-model-icon="openai"]')).toBeTruthy();
});

it('opens the unified team editor from a settled card and falls back to progress when it cannot', async () => {
  const lead = 'settled-card-lead';
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: [members[2]!],
    enableFirst: async () => created(lead, 1, true),
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, undefined, {})!;
  await run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  const viewTeam = () => screen.getByRole('button', { name: '查看团队' });

  fireEvent.click(viewTeam());
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));

  const editTeam = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  let unregister = () => {};
  act(() => { unregister = registerLeadWorkerCreationDialog(lead, null, editTeam); });
  await act(async () => fireEvent.click(viewTeam()));
  expect(editTeam).toHaveBeenLastCalledWith('team', undefined, undefined, ['worker-1']);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();

  await act(async () => fireEvent.click(viewTeam()));
  expect(editTeam).toHaveBeenCalledTimes(2);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));

  act(() => unregister());
  fireEvent.click(viewTeam());
  expect(editTeam).toHaveBeenCalledTimes(2);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));
});

it.each([
  ['a failed member', { status: 'not-created', leadSessionId: 'unsettled-card-lead', error: { code: 'OTHER', cause: new Error('Prepare failed') } }],
  ['an unconfirmed first task', created('unsettled-card-lead', 1, false)],
] as const)('keeps the progress snapshot for %s even when the team editor is ready', async (_case, result) => {
  const lead = 'unsettled-card-lead';
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: [members[0]!],
    enableFirst: async () => result,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, undefined, {})!;
  await run.queue.start();
  const editTeam = vi.fn(async () => true);
  const unregister = registerLeadWorkerCreationDialog(lead, null, editTeam);
  render(<LeadTimeline sessionId={lead} />);

  fireEvent.click(screen.getByRole('button', { name: '查看团队' }));
  expect(editTeam).not.toHaveBeenCalled();
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  orcaTeamEnableRuns.background(viewId);
  unregister();
});

it('badges only the member created through the merged source route it followed from the Lead', () => {
  const lead = 'merged-route-mark-lead';
  const sourced: TeamEnableMember[] = [
    { id: 'merged', displayName: '合并路由开发', modelLabel: 'Anthropic', form: {
      role: 'developer', model: 'claude-opus-5-5', agent: 'claude-code', providerId: 'anthropic', modelGroup: 'src:merged-anthropic', initialTask: '',
    } },
    { id: 'single', displayName: '单来源审查', form: {
      role: 'reviewer', model: 'claude-opus-5-5', agent: 'claude-code', providerId: 'anthropic', initialTask: '',
    } },
  ];
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead, members: sourced, enableFirst: () => new Promise(() => {}),
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, vi.fn(), { viewId })!;
  void run.queue.start();
  render(<LeadTimeline sessionId={lead} />);
  const [mergedRow, singleRow] = screen.getAllByRole('listitem');
  const merged = within(mergedRow!).getByRole('img', { name: 'Claude Code' });
  expect(merged.querySelector('[data-route-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
  const single = within(singleRow!).getByRole('img', { name: 'Claude Code' });
  expect(single.querySelector('[data-model-icon="anthropic"]')).toBeTruthy();
  expect(single.querySelector('[data-route-source-mark]')).toBeNull();
});

it.each([
  {
    name: 'NO_PROVIDER_FOR_AGENT',
    cause: new Error('[NO_PROVIDER_FOR_AGENT] no provider'),
    formPatch: {},
    expected: '远程设备没有为该 Agent 连接可用的模型供应商。请在远程设备上完成连接后重试。',
    unexpected: '当前设备没有为该 Agent 连接可用的模型供应商',
  },
  {
    name: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
    cause: new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed'),
    formPatch: {},
    expected: '远程设备的版本过旧，暂不支持协同',
    unexpected: '开启协同失败',
  },
  {
    name: 'rejected remote directory',
    cause: new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable}`),
    formPatch: { workingDir: '/missing/project', projectPath: '/missing/project' },
    expected: '任务所在电脑 上找不到这个目录或不允许使用。Worker 没有创建。',
    unexpected: '所选模型或协同配置已不可用',
  },
])('shows remote guidance on the status card and progress panel when adding a single Worker fails on a remote Lead ($name)', async ({ name, cause, formPatch, expected, unexpected }) => {
  const lead = `remote-single-failure-${name}`;
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead,
    leadDeviceId: 'host-b',
    expectedTeamId: activeTeam.teamId,
    single: true,
    members: [{ ...members[0]!, form: { ...members[0]!.form, ...formPatch } }],
    append: async () => ({ status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause } }),
    readActiveTeamState: async () => activeTeam,
  }, draft, undefined, { appendTeam: { id: activeTeam.teamId, existingMembers: [] } })!;
  await run.queue.start();

  render(<LeadTimeline sessionId={lead} />);
  const row = within(screen.getByRole('listitem'));
  expect(row.getByText(text => text.includes(expected))).toBeTruthy();
  expect(row.queryByText(text => text.includes(unexpected))).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '查看团队' }));
  expect(orcaTeamEnableRuns.getSnapshot().viewing?.run).toBe(run);
  const { result } = renderHook(() => useOrcaTeamCanvasProgress(run, {
    appending: Boolean(run.appendTeam),
    onBackground: vi.fn(),
    onClose: vi.fn(),
    onEscape: vi.fn(),
    onDone: () => true,
    onSwitchToSingle: vi.fn(),
  }));
  const panel = render(<>{result.current?.details()}</>);
  expect(within(panel.container).getByText(expected)).toBeTruthy();
});

it('shows the remote Lead computer name when a rejected directory fails with a named canvas', async () => {
  const lead = 'remote-single-dir-named';
  const cause = new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable}`);
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead,
    leadDeviceId: 'host-b',
    expectedTeamId: activeTeam.teamId,
    members: [{ ...members[0]!, form: { ...members[0]!.form, workingDir: '/missing/project', projectPath: '/missing/project' } }],
    append: async () => ({ status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause } }),
    readActiveTeamState: async () => activeTeam,
  }, draft, undefined, {
    viewId,
    appendTeam: { id: activeTeam.teamId, existingMembers: [] },
    canvas: { lead: { name: lead, computer: { name: 'Mac Studio', platform: 'darwin', isCurrent: false } }, devices: [], members: {} },
  })!;
  await run.queue.start();

  render(<LeadTimeline sessionId={lead} />);
  expect(within(screen.getByRole('listitem')).getByText(text =>
    text.includes('Mac Studio 上找不到这个目录或不允许使用。Worker 没有创建。'))).toBeTruthy();
});

it('shows remote guidance in the progress panel when viewing a failed single Worker run on a remote Lead', async () => {
  const lead = 'remote-single-progress-failure';
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: lead,
    leadDeviceId: 'host-b',
    expectedTeamId: activeTeam.teamId,
    single: true,
    members: [members[0]!],
    append: async () => ({
      status: 'not-created',
      leadSessionId: lead,
      error: { code: 'OTHER', cause: new Error('[NO_PROVIDER_FOR_AGENT] no provider') },
    }),
    readActiveTeamState: async () => activeTeam,
  }, draft, undefined, { appendTeam: { id: activeTeam.teamId, existingMembers: [] } })!;
  await run.queue.start();

  const { result } = renderHook(() => useOrcaTeamCanvasProgress(run, {
    appending: true,
    onBackground: vi.fn(),
    onClose: vi.fn(),
    onEscape: vi.fn(),
    onDone: () => true,
    onSwitchToSingle: vi.fn(),
  }));
  render(<>{result.current?.details()}</>);
  expect(screen.getByText('远程设备没有为该 Agent 连接可用的模型供应商。请在远程设备上完成连接后重试。')).toBeTruthy();
});
