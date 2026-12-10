// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SystemCard } from '@/components/chat/SystemCard';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { makerChatStore } from '@/lib/makerChatStore';
import { OrcaTeamProgressViewContext } from '../OrcaTeamEnableChatCard';
import type { OrcaMemberCreationResult } from '../orcaMemberCreation';
import { orcaTeamEnableRuns, type TeamEnableMember } from '../orcaTeamEnableRun';
import type { WorkerTeamDraft } from '../workerTeamDraft';

vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/features/learn/LearnStatusCard', () => ({ LearnStatusCard: () => null }));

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

function created(lead: string, number: number, dispatched: boolean): OrcaMemberCreationResult {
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
  return <OrcaTeamProgressViewContext.Provider value={viewId}>
    {snapshot.messages.map(row => row.systemCardType && (
      <SystemCard key={row.clientId} cardType={row.systemCardType} data={row.systemCardData} sessionId={sessionId} />
    ))}
  </OrcaTeamProgressViewContext.Provider>;
}

beforeEach(async () => {
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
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
    leadSessionId: lead, members, enableFirst, append,
    readActiveTeamState: async () => enableFirst.mock.calls.length ? activeTeam : noTeam,
    readRoster: async () => activeTeam,
  }, draft, vi.fn(), { viewId })!;
  const finishing = run.queue.start();
  const localCard = makerChatStore.getSnapshot(lead).messages[0];
  expect(localCard).toMatchObject({ systemCardType: 'orca-team-enable', isLocalSystemCard: true, content: '', systemCardData: { runId: run.id } });

  render(<LeadTimeline sessionId={lead} />);
  expect(screen.getByRole('heading', { name: '正在创建团队' })).toBeTruthy();
  expect(screen.getByText('0 / 3 就绪')).toBeTruthy();
  expect(screen.getByText('开发 2')).toBeTruthy();
  expect(screen.queryByText('developer-2')).toBeNull();
  expect(screen.getByText('Windows 工作站 · Claude Code · Sonnet 4.6')).toBeTruthy();

  await act(async () => {
    orcaTeamEnableRuns.background(viewId);
    first.resolve(created(lead, 1, true));
    failure.resolve({ status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Prepare failed') } });
    lost.resolve({ status: 'uncertain', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Lost receipt') } });
    await finishing;
  });
  expect(screen.getByRole('heading', { name: '团队建好了一部分' })).toBeTruthy();
  expect(screen.getByText('1 / 3 就绪')).toBeTruthy();
  expect(screen.getByText('就绪 · 已开始干活')).toBeTruthy();
  expect(screen.getByText(/^待核实/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '查看进度' }));
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  await act(async () => orcaTeamEnableRuns.complete(run, viewId));
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '重试没建成的' }));
    await run.queue.start();
  });
  expect(append.mock.calls.slice(2)).toEqual([[expect.objectContaining({ leadSessionId: lead, label: 'developer-2' })]]);
  expect(screen.getByText('2 / 3 就绪')).toBeTruthy();
  expect(screen.getByText('就绪 · 待命')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重试没建成的' })).toBeNull();
  expect(makerChatStore.getSnapshot(lead).messages).toEqual([localCard]);
  expect(send).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});

it.each([false, true])('binds the card to the confirmed companion Lead and ignores an old owner receipt (switch=%s)', async switchOwner => {
  const source = `companion-source-${switchOwner}`;
  const lead = `new-lead-${switchOwner}`;
  const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
  const started = Promise.withResolvers<void>();
  const run = orcaTeamEnableRuns.start({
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
    expect(within(card).getByText('1 / 1 就绪')).toBeTruthy();
    act(() => setDataOwnerGeneration('another-owner'));
    expect(within(timeline.container).queryByRole('region')).toBeNull();
  }
});
