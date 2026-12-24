import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/chat/AgentActionRow', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/chat/AgentActionRow')>(),
  AgentActionRow: (props: { toolResult?: string }) =>
    createElement('div', { 'data-testid': 'tool-result' }, props.toolResult),
}));
vi.mock('@/components/chat/WorkGroupBlock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/WorkGroupBlock')>();
  return { ...actual, WorkGroupBlock: vi.fn(actual.WorkGroupBlock) };
});
vi.mock('@/lib/agent-actions/workActivityProjection', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/agent-actions/workActivityProjection')>();
  return { ...actual, projectWorkActivities: vi.fn(actual.projectWorkActivities) };
});

import { HistoryViewController, mapHistoryViewMessages, projectHistoryView } from '@cindy/maker-shared/message-window';
import { buildMessageStreamRenderProjection, WorkGroupRenderItemView, snapRenderWindowStartIdx, RENDER_WINDOW_INITIAL_ITEMS } from '@/components/chat/MessageStream';
import { WorkGroupBlock } from '@/components/chat/WorkGroupBlock';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { projectWorkActivities } from '@/lib/agent-actions/workActivityProjection';
import { createWorkGroupProjection } from '@/components/chat/streamingMessageProjection';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import type { HistoryChatMessage } from '@/lib/makerChatStore';

type Group = Extract<RenderItem, { type: 'work_group' }>;
function ChatProviders({ children }: { children: ReactNode }) {
  return <MemoryRouter><ConfirmDialogProvider>{children}</ConfirmDialogProvider></MemoryRouter>;
}

const context: ComponentProps<typeof WorkGroupRenderItemView>['context'] = {
  pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
  workingDir: '/project',
  isSessionStreaming: true,
  firstUserMessageClientId: 'u1',
  lastUserMessageClientId: 'u2',
  lastUserInputClientId: 'u2',
  continuationTurnClientId: null,
  continuationInFlightProjectionCapability: 'supported',
  localFileRefs: [],
  singleResultMap: new Map(),
  assistantsWithFollowingUserBoundary: new Set(),
  turnFinalAssistantClientIds: new Set(),
  subagentModelByToolUseId: new Map(),
  userTurnUsageDetailsByAssistantId: new Map(),
};
function fixture(): Group {
  return {
    type: 'work_group',
    key: 'work-tool',
    isStreaming: false,
    durationMs: 1000,
    children: [
      {
        type: 'tool_segment',
        key: 'tools',
        toolCalls: [
          {
            clientId: 'tool',
            role: 'tool_use',
            content: '',
            toolUseId: 'call_read',
            toolName: 'Read',
            toolInput: { file_path: '/project/a.ts' },
          },
        ],
        resultMap: new Map([['tool', 'original result']]),
        resultTsMap: new Map(),
        settledIds: new Set(['tool']),
      },
    ],
  };
}
beforeEach(() => {
  expandMemory.reset();
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('completed work-group rendering during a text stream', () => {
  it.each([false, true])(
    'runs the real block and summary only when required (reuse=%s)',
    (reuse) => {
      const project = createWorkGroupProjection();
      const group = fixture();
      const element = () => {
        const fresh = { ...group, children: [...group.children] };
        const item = (reuse ? project([fresh])[0] : fresh) as Group;
        return <WorkGroupRenderItemView item={item} context={context} compact={false} />;
      };
      const view = render(element());
      for (let frame = 0; frame < 40; frame++) view.rerender(element());
      expect(WorkGroupBlock).toHaveBeenCalledTimes(reuse ? 1 : 41);
      expect(projectWorkActivities).toHaveBeenCalledTimes(reuse ? 1 : 41);
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByTestId('tool-result').textContent).toBe('original result');
    },
  );

  it('updates an expanded result and refreshes context instead of retaining stale closures', () => {
    const project = createWorkGroupProjection();
    const group = fixture();
    const element = (item: Group, ctx = context) => (
      <WorkGroupRenderItemView item={project([item])[0] as Group} context={ctx} compact={false} />
    );
    const view = render(element(group));
    fireEvent.click(screen.getByRole('button'));
    const tool = group.children[0];
    if (tool.type !== 'tool_segment') throw new Error('Expected tool fixture');
    view.rerender(
      element({
        ...group,
        children: [{ ...tool, resultMap: new Map([['tool', 'late correction']]) }],
      }),
    );
    expect(screen.getByTestId('tool-result').textContent).toBe('late correction');
    const previousRenders = vi.mocked(WorkGroupBlock).mock.calls.length;
    view.rerender(element(group, { ...context, workingDir: '/other' }));
    expect(vi.mocked(WorkGroupBlock).mock.calls.length).toBe(previousRenders + 1);
  });
});

describe('remote running work preview', () => {
  it('keeps a partially read running range stable across the render-window boundary', async () => {
    const row = (id: number, role: HistoryChatMessage['role'], content: string): HistoryChatMessage => ({
      id: String(id), clientId: `window-${id}`, role, content,
      createdAt: new Date(Date.UTC(2026, 9, 30) + id * 1000).toISOString(),
    });
    const steps = Array.from({ length: 60 }, (_, i) => row(i * 2 + 2, 'thinking', `step ${i}`));
    const body = steps.flatMap((step, i) => [step, row(i * 2 + 3, 'assistant', `Progress ${i}`)]);
    const items = projectHistoryView([row(1, 'user', 'Work'), ...steps], true);
    const work = items.at(-1);
    if (work?.type !== 'work') throw new Error('Expected work');
    let finish!: () => void;
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: (ref, cursor) => cursor ? new Promise(resolve => {
        finish = () => resolve({ version: 1, hasMore: false, nextCursor: null, messages: [] });
      }) : Promise.resolve({
        version: 1, hasMore: ref.key === work.key, nextCursor: ref.key === work.key ? 'next' : null,
        messages: ref.key === work.key ? body : steps.slice(-5),
      }),
      expanded: async () => undefined,
    });
    await view.refresh();
    function WindowedStream() {
      const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
      const projection = buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: snapshot, historyLiveMessages: [], isSessionStreaming: true,
        generatedFilesItemCache: new Map(), buildRaw: () => ({ items: [], singleResultMap: new Map() }),
      });
      const start = snapRenderWindowStartIdx(projection.items, Math.max(0, projection.items.length - RENDER_WINDOW_INITIAL_ITEMS));
      return projection.items.slice(start).map(item => item.type === 'work_group'
        ? <WorkGroupRenderItemView key={item.key} item={item} context={context} compact={false} />
        : <div key={item.key}>{item.type === 'message' ? String(item.message.content) : null}</div>);
    }
    const mounted = render(<WindowedStream />, { wrapper: ChatProviders });
    try {
      await waitFor(() => expect(view.getSnapshot().expanded.size).toBe(1));
      fireEvent.click(mounted.container.querySelector('[data-scroll-disclosure-header]')!);
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(screen.queryByText('Progress 58')).toBeNull();
      await act(async () => { finish(); });
      await waitFor(() => expect(screen.getByText('Progress 58')).toBeTruthy());
    } finally {
      mounted.unmount();
      view.setActive(false);
    }
  });
  it('releases teammate history details when collapsed or unmounted', async () => {
    const row = (id: number, role: HistoryChatMessage['role'], content: string): HistoryChatMessage => ({
      id: String(id), clientId: `c${id}`, role, content,
      createdAt: new Date(Date.UTC(2026, 9, 30) + id * 1000).toISOString(),
    });
    const rows = [row(1, 'user', 'Work'), row(2, 'thinking', 'Working'), row(3, 'assistant', 'Answer')];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, hasMore: false, nextCursor: null, messages: [rows[1]!] }),
      expanded: async () => undefined,
    });
    await view.refresh();
    function RemoteJournal() {
      const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
      const projection = buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: snapshot, historyLiveMessages: [], isSessionStreaming: false,
        generatedFilesItemCache: new Map(), buildRaw: () => ({ items: [], singleResultMap: new Map() }),
      });
      return projection.items.map((item) => item.type === 'work_group'
        ? <WorkGroupRenderItemView key={item.key} item={{ ...item, teammateJournal: true }} context={context} compact={false} />
        : null);
    }
    const mounted = render(<RemoteJournal />);
    const header = () => mounted.container.querySelector('[data-teammate-process] > button') as HTMLButtonElement;
    try {
      expect(header().getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(header());
      await waitFor(() => expect(view.getSnapshot().expanded.size).toBe(1));
      fireEvent.click(header());
      await waitFor(() => expect(view.getSnapshot().expanded.size).toBe(0));
      fireEvent.click(header());
      await waitFor(() => expect(view.getSnapshot().expanded.size).toBe(1));
      mounted.unmount();
      expect(view.getSnapshot().expanded.size).toBe(0);
    } finally {
      mounted.unmount();
      view.setActive(false);
    }
  });

  it('keeps the tail open when the read rows regroup the running block', async () => {
    const row = (id: number, role: HistoryChatMessage['role'], content: string): HistoryChatMessage => ({
      id: String(id), clientId: `c${id}`, role, content,
      createdAt: new Date(Date.UTC(2026, 9, 30) + id * 1000).toISOString(),
    });
    const rows = [row(1, 'user', 'Work'), ...[2, 3, 4, 5, 6, 7].map((id) => row(id, 'thinking', `step ${id}`))];
    const prose = row(8, 'assistant', 'Checking the build');
    const items = projectHistoryView(rows, true);
    const work = items.at(-1);
    if (work?.type !== 'work') throw new Error('Expected a running work summary');
    work.summary.preview = { ...work.summary, key: 'preview', firstMessageId: '5', lastMessageId: '8' };
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async (ref) => ({ version: 1, hasMore: false, nextCursor: null,
        messages: ref.key === 'preview' ? [...rows.slice(4), prose] : [...rows.slice(1), prose] }),
      expanded: async () => undefined,
    });
    await view.refresh();
    function RemoteStream() {
      const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
      const projection = buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: snapshot, historyLiveMessages: [], isSessionStreaming: true,
        generatedFilesItemCache: new Map(), buildRaw: () => ({ items: [], singleResultMap: new Map() }),
      });
      return projection.items.map((item) => item.type === 'work_group'
        ? <WorkGroupRenderItemView key={item.key} item={item} context={context} compact={false} />
        : <div key={item.key}>{item.type === 'message' ? String(item.message.content) : null}</div>);
    }
    try {
      render(<RemoteStream />);
      await waitFor(() => expect(screen.getByText('Checking the build')).toBeTruthy());
      expect([...view.getSnapshot().expanded]).toEqual(['preview']);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps an expanded running range when its split tail requests the preview', async () => {
    const row = (id: number, role: HistoryChatMessage['role'], content: string): HistoryChatMessage => ({
      id: String(id), clientId: `c${id}`, role, content,
      createdAt: new Date(Date.UTC(2026, 9, 30) + id * 1000).toISOString(),
    });
    const steps = [2, 3, 4, 6, 7, 8].map((id) => row(id, 'thinking', `step ${id}`));
    const items = projectHistoryView([row(1, 'user', 'Work'), ...steps], true);
    const work = items.at(-1);
    if (work?.type !== 'work') throw new Error('Expected a running work summary');
    work.summary.preview = { ...work.summary, key: 'preview', firstMessageId: '6', lastMessageId: '8' };
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async (ref) => ({ version: 1, hasMore: false, nextCursor: null,
        messages: ref.key === 'preview' ? steps.slice(3)
          : [...steps.slice(0, 3), row(5, 'assistant', 'Checking the build'), ...steps.slice(3)] }),
      expanded: async () => undefined,
    });
    await view.refresh();
    function RemoteStream() {
      const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
      const projection = buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: snapshot, historyLiveMessages: [], isSessionStreaming: true,
        generatedFilesItemCache: new Map(), buildRaw: () => ({ items: [], singleResultMap: new Map() }),
      });
      return projection.items.map((item) => item.type === 'work_group'
        ? <WorkGroupRenderItemView key={item.key} item={item} context={context} compact={false} />
        : <div key={item.key}>{item.type === 'message' ? String(item.message.content) : null}</div>);
    }
    const mounted = render(<RemoteStream />, { wrapper: ChatProviders });
    const { container } = mounted;
    try {
      await waitFor(() => expect([...view.getSnapshot().expanded]).toEqual(['preview']));
      const findSummary = () => container.querySelector('[data-render-item-key="work-summary-c2"]');
      fireEvent.click(container.querySelector('[data-scroll-disclosure-header]')!);
      await waitFor(() => expect(findSummary()?.querySelector('[data-scroll-disclosure-header]')).toBeTruthy());
      expect(container.querySelector('[data-live-work-preview]')).toBeNull();
      fireEvent.click(findSummary()!.querySelector('[data-scroll-disclosure-header]')!);
      await waitFor(() => expect(screen.getByText('Checking the build')).toBeTruthy());
      expect(findSummary()?.querySelector('[data-work-fold-tail]')?.textContent).toContain('step 8');
    } finally {
      mounted.unmount();
      view.setActive(false);
    }
  });
});

describe('completed lazy work history', () => {
  it.each([
    { idleGap: false, withoutReply: false },
    { idleGap: true, withoutReply: false },
    { idleGap: false, withoutReply: true },
  ])('keeps completed work stable during paging ($idleGap, $withoutReply)', async ({ idleGap, withoutReply }) => {
    const row = (index: number, role: HistoryChatMessage['role'], content: string): HistoryChatMessage => ({
      id: `id-${index}`, clientId: `history-${index}`, role, content,
      createdAt: new Date(Date.UTC(2026, 9, 30) + (index * 3 + (idleGap && index >= 20 ? 40 : 0)) * 60_000).toISOString(),
    });
    const call = (index: number, toolName: string, toolInput: Record<string, unknown>): HistoryChatMessage => ({
      ...row(index, 'tool_use', JSON.stringify({ toolName, toolUseId: `tool-${index}`, input: toolInput })),
      toolUseId: `tool-${index}`, toolName, toolInput,
    });
    const start = row(1, 'thinking', 'Planning');
    const pages = [[start], ...Array.from({ length: 6 }, (_, index) => {
      const step = index * 3 + 2;
      return [call(step, 'Read', { file_path: '/project/sample' }),
        { ...row(step + 1, 'tool_result', 'a'.repeat(220_000)), toolUseId: `tool-${step}` },
        row(step + 2, 'thinking', `Thought ${step}`)];
    })];
    const helper = call(20, 'mcp__cindy_helper__call_tool', { name: 'send_to_session' });
    const redacted = (index: number) => ({ ...row(index, 'thinking', ''), thinkingRedacted: true });
    const rows = [row(0, 'user', 'Check the build'), ...pages.flat(), ...(withoutReply ? [] : [helper, redacted(21),
      { ...row(22, 'tool_result', JSON.stringify({ ok: true, target_session_id: 'fixture', wake_kind: 'queued' })), toolUseId: helper.toolUseId },
      { ...row(23, 'assistant', 'Build checked.'), turnCompleted: true }, redacted(24)])];
    const byId = new Map(rows.map(message => [message.id, message]));
    const items = mapHistoryViewMessages(projectHistoryView(rows.map(message => ({ ...message,
      agentMeta: { turnCompleted: message.turnCompleted },
      content: message.role === 'tool_use'
        ? { toolName: message.toolName, toolUseId: message.toolUseId, input: message.toolInput }
        : message.thinkingRedacted ? { isRedacted: true } : message.content,
    })), false, true), source => source.map(message => byId.get(message.id)!));
    const requests: { key: string; after?: string; finish: () => void }[] = [];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: (ref, after) => new Promise(resolve => {
        const index = after ? pages.findIndex(page => page.at(-1)?.id === after) + 1 : 0;
        const messages = ref.firstMessageId === start.id ? pages[index] : [];
        const hasMore = messages.length > 0 && index < pages.length - 1;
        requests.push({ key: ref.key, after, finish: () => resolve({
          version: 1, messages, hasMore, nextCursor: hasMore ? messages.at(-1)!.id : null,
        }) });
      }),
      expanded: async () => undefined,
    });
    const project = (snapshot = view.getSnapshot()) => buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: snapshot, historyLiveMessages: [], isSessionStreaming: false,
      generatedFilesItemCache: new Map(), buildRaw: () => ({ items: [], singleResultMap: new Map() }),
    });
    function Replay() {
      const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
      return project(snapshot).items.map(item => item.type === 'work_group'
        ? <WorkGroupRenderItemView key={item.key} item={item} context={context} compact={false} />
        : <div key={item.key}>{item.type === 'message' ? item.message.content : null}</div>);
    }
    await view.refresh();
    const workKey = `work-${start.clientId}`;
    const workGroups = (projection = project()) => projection.items.flatMap(item => item.type === 'work_group' ? [item] : []);
    const groups = () => workGroups().map(item => item.key);
    const initialGroups = idleGap ? [workKey, `work-${helper.clientId}`] : [workKey];
    const initialDuration = workGroups()[0]?.durationMs;
    const mounted = render(<Replay />, { wrapper: ChatProviders });
    try {
      expect(groups()).toEqual(initialGroups);
      if (!idleGap && !withoutReply) {
        const staleSnapshot = { ...view.getSnapshot(), details: new Map([[workKey, {
          revision: 'older-revision', lastMessageId: start.id, messages: [start],
          loading: false, complete: true, error: null,
        }]]) };
        expect(workGroups(project(staleSnapshot)).map(item => item.key)).toEqual(initialGroups);
      }
      if (withoutReply) expect(initialDuration).toBe(57 * 60_000);
      fireEvent.click(mounted.container.querySelector('[data-scroll-disclosure-header]')!);
      const observedGroups = [];
      for (let index = 0; index < pages.length + 2 && index < requests.length; index++) {
        await act(async () => { requests[index].finish(); });
        observedGroups.push(groups());
        if (withoutReply) expect(workGroups()[0]?.durationMs).toBe(initialDuration);
      }
      expect(requests.filter(request => request.key === workKey).map(request => request.after)).toEqual([
        undefined, ...pages.slice(0, -1).map(page => page.at(-1)!.id),
      ]);
      expect(observedGroups).toEqual(Array.from({ length: requests.length }, () => initialGroups));
      expect(view.getSnapshot().details.get(workKey)?.complete).toBe(true);
      if (!withoutReply) expect(screen.getByText('Build checked.')).toBeTruthy();
      mounted.unmount();
      expect(view.getSnapshot().expanded.size).toBe(0);
      expect(view.getSnapshot().details.has(workKey)).toBe(false);
    } finally {
      mounted.unmount();
      view.setActive(false);
    }
  });
});
