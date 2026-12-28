// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { Tooltip } from '@/components/ui/tooltip';
import { makerChatStore, type PendingAskUser, type PendingPermission } from '@/lib/makerChatStore';
import type { BotGroupDetail, BotGroupMemberView, BotGroupMessageView } from '../../../../shared/botGroupChat';
import { BotGroupSpeakerInteraction, type BotGroupLiveSpeaker } from '../BotGroupLiveStatus';
import { ChatThreadPanel } from '../ChatThreadPanel';

type Light = ReturnType<typeof makerChatStore.getLightSnapshot>;

vi.mock('@/lib/sessionService', async (original) => ({
  ...(await original<typeof import('@/lib/sessionService')>()),
  get: () => new Promise(() => undefined),
}));
vi.mock('../BotGroupComposer', () => ({
  BotGroupComposer: () => <textarea aria-label="composer" />,
  focusBotGroupComposer: () => undefined,
}));
vi.mock('../BotGroupLivePreview', () => ({ BotGroupProcessNotes: () => null, BotGroupRemoteProcessNotes: () => null }));

const EMPTY = { ...makerChatStore.getLightSnapshot('unused') };
const lanes = new Map<string, Light>();
const listeners = new Map<string, Set<() => void>>();
const respond = vi.fn();
const answer = vi.fn();

function setLane(sessionId: string, patch: Partial<Light>) {
  lanes.set(sessionId, { ...EMPTY, ...patch });
  listeners.get(sessionId)?.forEach((notify) => notify());
}

const sessionRule = {
  type: 'addRules', behavior: 'allow', destination: 'session',
  rules: [{ toolName: 'Bash', ruleContent: 'pnpm:*' }],
};
const command = (requestId: string, text: string): PendingPermission => ({
  requestId, toolName: 'Bash', input: { command: text }, suggestions: [sessionRule],
});
const question = (requestId: string, multiSelect = false): PendingAskUser => ({
  requestId, questions: [{ question: `Pick for ${requestId}`, multiSelect, options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
});

function speaker(sessionId: string, name: string): BotGroupLiveSpeaker {
  return {
    member: { botId: sessionId, name, avatar: '', avatarColor: 'red', status: 'active' } as unknown as BotGroupMemberView,
    displayName: name, sessionId, activity: 'reply', isSelfRequested: true, executionId: `run-${sessionId}`,
    executionStatus: 'running', sourceMessageId: 'root', threadRootId: 'root',
  };
}

function Host({ children }: { children: ReactNode }) {
  return <Tooltip.Provider><MemoryRouter>{children}</MemoryRouter></Tooltip.Provider>;
}

function renderTimeline() {
  render(<Host>
    <article tabIndex={-1}>Earlier message</article>
    <section aria-label="Ann"><BotGroupSpeakerInteraction speaker={speaker('ann', 'Ann')} /></section>
    <section aria-label="Bo"><BotGroupSpeakerInteraction speaker={speaker('bo', 'Bo')} /></section>
  </Host>);
  screen.getByText('Earlier message').focus();
}

const rootMessage = {
  id: 'root', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: null, authorName: 'Rin', content: 'Earlier message',
  mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1_790_000_000_000,
} as unknown as BotGroupMessageView;

async function renderThread() {
  const group = {
    id: 'g1', name: 'Group', serverBacked: true, members: [speaker('ann', 'Ann').member, speaker('bo', 'Bo').member],
    messages: [rootMessage], round: { roundId: 'r', status: 'running', speakers: [] }, plans: [], threads: [], historyRevision: '1',
  } as unknown as BotGroupDetail;
  render(<Host><ChatThreadPanel group={group} rootId="root" speakers={[speaker('ann', 'Ann'), speaker('bo', 'Bo')]} onClose={vi.fn()} /></Host>);
  await act(async () => { await Promise.resolve(); });
}

function installElectronApi() {
  const subscribe = () => () => undefined;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    onSelectionContextMenuAddToChat: subscribe,
    voiceInput: { getDataSnapshot: () => ({ settings: { shortcut: '' }, history: [] }), onDataChanged: subscribe, onEvent: subscribe },
    maker: {
      onBotGroupChanged: subscribe, onBotGroupMaskChanged: subscribe, onBotGroupOutboxChanged: subscribe,
      getBotGroupMask: async () => ({ ok: true, active: false }),
      listBotGroupOutbox: async () => ({ ok: true, entries: [] }),
      chatServer: {
        thread: async () => ({ ok: true, root: rootMessage, replies: [], hasMore: false, following: true, historyRevision: '1' }),
        listMentionHistory: async () => ({ ok: true, unreadMentions: [], history: [] }),
        markMentionsRead: async () => ({ ok: true }),
      },
    },
  });
}

const pressEverywhere = (target: Element) => {
  for (const init of [{ key: 'Enter' }, { key: 'Enter', metaKey: true }, { key: 'Enter', ctrlKey: true }, { key: 'Escape' }, { key: '1' }, { key: '2' }, { key: '3' }]) {
    fireEvent.keyDown(target, init);
  }
};

async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 40 && document.activeElement !== target; i += 1) await user.tab();
  expect(document.activeElement).toBe(target);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  installElectronApi();
  lanes.clear();
  listeners.clear();
  respond.mockReset();
  answer.mockReset();
  vi.spyOn(makerChatStore, 'getLightSnapshot').mockImplementation((id) => lanes.get(id) ?? EMPTY);
  vi.spyOn(makerChatStore, 'subscribeLight').mockImplementation((id, notify) => {
    const set = listeners.get(id) ?? new Set();
    listeners.set(id, set.add(notify));
    return () => { set.delete(notify); };
  });
  vi.spyOn(makerChatStore, 'ensureInitialMessages').mockImplementation(() => undefined);
  vi.spyOn(makerChatStore, 'respondToPermission').mockImplementation(respond);
  vi.spyOn(makerChatStore, 'answerUserQuestion').mockImplementation(answer);
  vi.spyOn(makerChatStore, 'setAskUserDraft').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('群聊里的授权卡只通过卡上的按钮操作', () => {
  it('焦点在旧消息或页面上时，回车和 Esc 不处理任何一张授权卡', () => {
    setLane('ann', { pendingPermission: command('a1', 'pnpm build') });
    setLane('bo', { pendingPermission: command('b1', 'pnpm test') });
    renderTimeline();
    pressEverywhere(screen.getByText('Earlier message'));
    act(() => setLane('ann', { pendingPermission: command('a1', 'pnpm build') }));
    pressEverywhere(document.body);
    expect(respond).not.toHaveBeenCalled();
  });

  it('两张卡同时在时，Tab 选中哪张卡的按钮，回车就只处理哪张', async () => {
    setLane('ann', { pendingPermission: command('a1', 'pnpm build') });
    setLane('bo', { pendingPermission: command('b1', 'pnpm test') });
    renderTimeline();
    const user = userEvent.setup();
    const bo = within(screen.getByRole('region', { name: 'Bo' }));
    await tabTo(user, bo.getByRole('button', { name: /^Allow once/ }));
    await user.keyboard('{Escape}');
    expect(respond).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(respond).toHaveBeenCalledExactlyOnceWith('bo', { behavior: 'allow' }, { requestId: 'b1' });
    fireEvent.click(within(screen.getByRole('region', { name: 'Ann' })).getByRole('button', { name: /^Deny/ }));
    expect(respond).toHaveBeenLastCalledWith('ann', expect.objectContaining({ behavior: 'deny' }), { requestId: 'a1' });
  });

  it('按住回车不放时，不会接着处理同一位置的下一个请求', () => {
    setLane('ann', { pendingPermission: command('a1', 'pnpm build') });
    renderTimeline();
    const allow = screen.getByRole('button', { name: /^Allow once/ });
    allow.focus();
    act(() => setLane('ann', { pendingPermission: command('a2', 'pnpm test') }));
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Enter' })).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  it('群聊卡片不显示快捷键提示，普通任务照常显示', () => {
    setLane('ann', { pendingPermission: command('a1', 'pnpm build') });
    setLane('bo', { pendingAskUser: question('q1') });
    renderTimeline();
    expect(document.querySelectorAll('kbd')).toHaveLength(0);
    const bo = within(screen.getByRole('region', { name: 'Bo' }));
    expect(bo.getByRole('button', { name: 'Alpha' })).toBeTruthy();
    expect(bo.queryByTestId('ask-user-custom-badge')).toBeNull();
    cleanup();
    render(<Host>
      <PermissionPrompt permission={command('a1', 'pnpm build')} keyboardShortcutsEnabled={false} onRespond={vi.fn()} />
      <AskUserQuestionPrompt pending={question('q1')} keyboardShortcutsEnabled={false} onAnswer={vi.fn()}
        viewerState="expanded" onViewerStateChange={vi.fn()} draft={null} onDraftChange={vi.fn()} />
    </Host>);
    expect([...document.querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['Esc', 'Ctrl', 'Enter', 'Enter']);
    expect(screen.getByRole('button', { name: 'Alpha 1' })).toBeTruthy();
    expect(screen.getByTestId('ask-user-custom-badge').textContent).toBe('3');
  });
});

describe('群聊里的提问卡只通过卡上的控件操作', () => {
  it.each([false, true])('焦点在旧消息上时，数字键和 Esc 不作答也不跳过（多选 %s）', (multiSelect) => {
    setLane('ann', { pendingAskUser: question('q1', multiSelect) });
    setLane('bo', { pendingAskUser: question('q2', multiSelect) });
    renderTimeline();
    pressEverywhere(screen.getByText('Earlier message'));
    expect(answer).not.toHaveBeenCalled();
    expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('Tab 选中选项后回车只回答那张卡，补充内容仍可用回车提交、Esc 收起', async () => {
    setLane('ann', { pendingAskUser: question('q1') });
    setLane('bo', { pendingAskUser: question('q2') });
    renderTimeline();
    const user = userEvent.setup();
    const bo = within(screen.getByRole('region', { name: 'Bo' }));
    await tabTo(user, bo.getByRole('button', { name: 'Beta' }));
    await user.keyboard('{Enter}');
    expect(answer.mock.calls.map((call) => call.slice(0, 3))).toEqual([['bo', 'q2', { 'Pick for q2': 'Beta' }]]);

    const ann = within(screen.getByRole('region', { name: 'Ann' }));
    await user.click(ann.getByText('Type something else…'));
    await user.type(ann.getByRole('textbox'), 'draft{Escape}');
    expect(ann.queryByRole('textbox')).toBeNull();
    await user.click(ann.getByText('Type something else…'));
    await user.type(ann.getByRole('textbox'), 'Use both{Enter}');
    expect(answer.mock.lastCall?.slice(0, 3)).toEqual(['ann', 'q1', { 'Pick for q1': 'Use both' }]);
  });
});

describe('话题面板里的授权卡和提问卡', () => {
  it('只响应卡上的按钮', async () => {
    setLane('ann', { pendingPermission: command('a1', 'pnpm build') });
    setLane('bo', { pendingAskUser: question('q1') });
    await renderThread();
    pressEverywhere(document.body);
    expect(respond).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(document.querySelectorAll('kbd')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(respond).toHaveBeenCalledExactlyOnceWith('ann', { behavior: 'allow' }, { requestId: 'a1' });
  });
});

describe('普通任务里的卡片快捷键', () => {
  it('授权卡照常响应回车、Ctrl 加回车和 Esc', () => {
    const onRespond = vi.fn();
    render(<Host><PermissionPrompt permission={command('a1', 'pnpm build')} onRespond={onRespond} /></Host>);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onRespond.mock.calls.map(([result]) => [result.behavior, result.decisionClassification])).toEqual([
      ['allow', undefined], ['allow', 'user_permanent'], ['deny', 'user_reject'],
    ]);
  });

  it.each([['1', { 'Pick for q1': 'Alpha' }], ['Escape', { 'Pick for q1': '' }]])('提问卡照常响应 %s', (key, expected) => {
    const onAnswer = vi.fn();
    render(<Host><AskUserQuestionPrompt pending={question('q1')} onAnswer={onAnswer}
      viewerState="expanded" onViewerStateChange={vi.fn()} draft={null} onDraftChange={vi.fn()} /></Host>);
    fireEvent.keyDown(document.body, { key });
    expect(onAnswer.mock.calls[0]?.slice(0, 2)).toEqual(['q1', expected]);
  });
});
