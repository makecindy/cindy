// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/lib/makerChatStore';
import type { TurnChangeSetSummary } from '../../../../../../shared/turnChangeSet';

const chat = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    ensureInitialMessages: vi.fn(),
    enterView: vi.fn(),
    mirrorPaused: false,
    historyLoaded: false,
    fetching: false,
    retryList: vi.fn(),
    status: 'ready',
    getTurnChangeSets: vi.fn(),
    readApi: vi.fn(),
    snapshot: { messages: [] as ChatMessage[] },
    changeSets: [] as TurnChangeSetSummary[],
    useTurnChangeSetsCalls: [] as Array<{ sessionId: string | undefined; remoteHostId: string | null | undefined }>,
  };
});

vi.mock('@/lib/gitReviewTransport', () => ({
  turnChangeReadApiFor: chat.readApi,
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => ({ ...chat.snapshot, historyLoaded: chat.historyLoaded }),
    ensureInitialMessages: chat.ensureInitialMessages,
    enterView: chat.enterView,
    isInitialHistoryLoading: () => chat.fetching,
    subscribe: (_sessionId: string, listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
  },
}));

vi.mock('@/components/chat/useTurnChangeSets', () => ({
  useTurnChangeSetList: (sessionId: string | undefined, remoteHostId: string | null | undefined) => {
    chat.useTurnChangeSetsCalls.push({ sessionId, remoteHostId });
    return { summaries: sessionId ? chat.changeSets : [], status: chat.status, retry: chat.retryList };
  },
}));

import { compactAcpToolInput } from '@cindy/maker-shared/tool-use-descriptor';
import { wasFileChangedInLastTurn } from '../../../lib/lastTurnChangedFiles';
import {
  absoluteToRepoRelative,
  collectLastTurnPaths,
  useLastTurnFilter,
} from '../useLastTurnFilter';

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    clientId: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    ...partial,
  } as ChatMessage;
}

const mkChangeSet = (
  id: string,
  anchorClientId: string,
  cwd: string,
  files: TurnChangeSetSummary['files'],
): TurnChangeSetSummary => ({
  id,
  sessionId: 'session-1',
  anchorClientId,
  provider: 'codex',
  providerTurnId: null,
  cwd,
  state: 'complete',
  workspaceState: 'applied',
  isReversible: true,
  incompleteReasons: [],
  createdAt: 1,
  completedAt: 2,
  files,
  fileCount: files.length,
  additions: 1,
  deletions: 1,
});

function truncatedSet(id = 'large', cwd = '/repo/pkg') {
  const files = Array.from({ length: 55 }, (_, i) => ({
    id: String(i), path: 'file-' + i, oldPath: i === 54 ? 'original' : null,
    status: i === 54 ? 'renamed' as const : 'modified' as const, additions: 1, deletions: 0,
  }));
  const full = mkChangeSet(id, 'u1', cwd, files);
  const summary = { ...full, files: files.slice(0, 50) };
  return { summary, detail: { ...summary, diffs: files } };
}

function publish(messages: ChatMessage[]): void {
  chat.snapshot = { messages };
  act(() => {
    for (const listener of chat.listeners) listener();
  });
}

beforeEach(() => {
  chat.listeners.clear();
  chat.historyLoaded = false;
  chat.fetching = false;
  chat.ensureInitialMessages.mockReset().mockImplementation(() => {
    chat.fetching = true;
    for (const listener of chat.listeners) listener();
  });
  chat.enterView.mockReset().mockImplementation(() => {
    chat.mirrorPaused = false;
    return vi.fn(() => {
      chat.mirrorPaused = true;
    });
  });
  chat.mirrorPaused = false;
  chat.retryList.mockReset();
  chat.status = 'ready';
  chat.getTurnChangeSets.mockReset();
  chat.readApi.mockReset().mockReturnValue({ getTurnChangeSets: chat.getTurnChangeSets });
  chat.snapshot = { messages: [] };
  chat.changeSets = [];
  chat.useTurnChangeSetsCalls = [];
});

afterEach(() => {
  cleanup();
});

describe('useLastTurnFilter path collection', () => {
  it('converts absolute paths to repo-relative paths', () => {
    expect(absoluteToRepoRelative('/repo/src/app.ts', '/repo')).toBe('src/app.ts');
    expect(absoluteToRepoRelative('/other/app.ts', '/repo')).toBeNull();
  });

  it('collects Codex file_change paths from absolute and repo-relative change entries', () => {
    const paths = collectLastTurnPaths(
      [
        msg({ role: 'user', content: 'change files' }),
        msg({
          role: 'tool_use',
          toolName: 'file_change',
          toolInput: {
            changes: [
              { path: '/repo/src/absolute.ts', kind: { type: 'update' } },
              { path: 'src/relative.ts', kind: { type: 'add' } },
              { path: 'src/delete.ts', kind: { type: 'delete' } },
            ],
          },
        }),
      ],
      '/repo',
    );

    expect([...paths].sort()).toEqual(['src/absolute.ts', 'src/delete.ts', 'src/relative.ts']);
  });

  it('collects defensive move path fields from Codex update changes', () => {
    const paths = collectLastTurnPaths(
      [
        msg({ role: 'user', content: 'move files' }),
        msg({
          role: 'tool_use',
          toolName: 'file_change',
          toolInput: {
            changes: [
              { path: 'src/old.ts', kind: { type: 'update', move_path: 'src/new.ts' } },
              { path: 'docs/old.md', kind: { type: 'update', movePath: '/repo/docs/new.md' } },
            ],
          },
        }),
      ],
      '/repo',
    );

    expect([...paths].sort()).toEqual(['docs/new.md', 'docs/old.md', 'src/new.ts', 'src/old.ts']);
  });

  it.each([
    ['/repo', '../sibling/file.ts', '/repo/../sibling/file.ts', './src/../inside.ts', ''],
    ['C:\\repo', '..\\sibling\\file.ts', 'C:\\repo\\..\\sibling\\file.ts', '.\\src\\..\\inside.ts', 'win32'],
  ])('only counts normalized tool paths inside %s', (root, relativeOutside, absoluteOutside, inside, platform) => {
    const paths = collectLastTurnPaths([
      msg({
        role: 'tool_use',
        toolName: 'file_change',
        toolInput: { changes: [{ path: relativeOutside }, { path: absoluteOutside }, { path: inside }] },
      }),
    ], root, platform);
    expect([...paths]).toEqual(['inside.ts']);
  });

  it.each([
    String.raw`\\server\share\repo`,
    '//server/share/repo',
    String.raw`\\?\UNC\server\share\repo`,
  ])('keeps review paths relative to the UNC workspace %s', (root) => {
    const changes = [
      { path: './src/inside.ts' },
      { path: String.raw`\\SERVER\SHARE\repo\src\..\another.ts` },
      { path: '../sibling/outside.ts' },
      { path: '//server/other/repo/outside.ts' },
      { path: '/server/share/repo/outside.ts' },
    ];
    const paths = collectLastTurnPaths([
      msg({ role: 'tool_use', toolName: 'file_change', toolInput: { changes } }),
    ], root, 'win32');

    expect([...paths]).toEqual(['src/inside.ts', 'another.ts']);
  });

  it('keeps parent segments from crossing the UNC share root', () => {
    expect(absoluteToRepoRelative(
      String.raw`\\server\share\..\..\inside.ts`,
      '//server/share',
      'win32',
    )).toBe('inside.ts');
  });

  it('keeps ACP writes and edits in review and HTML reload after compaction', () => {
    const input = { file_path: '/repo/stale.html', content: 'x'.repeat(8192) };
    const acp = { kind: 'edit', path: '/repo/index.html' };
    for (const args of [input, compactAcpToolInput('Write', input, acp)]) {
      const write = msg({ role: 'tool_use', toolName: 'Write', toolInput: args, acp });
      const messages = [
        write, { ...write, toolName: 'Edit' },
        { ...write, toolName: 'Change file', acp: { kind: 'edit', path: 'src/relative.ts' } },
        { ...write, acp: { kind: 'read', path: 'read.html' } },
        { ...write, mcpToolName: 'mcp:server:lookup' },
      ];
      expect([...collectLastTurnPaths(messages, '/repo')]).toEqual(['index.html', 'src/relative.ts']);
      expect(wasFileChangedInLastTurn(messages, '/repo', '/repo/index.html')).toBe(true);
      expect(wasFileChangedInLastTurn(messages, '/repo', '/repo/stale.html')).toBe(false);
    }
  });

  it('only scans messages after the latest user turn', () => {
    const paths = collectLastTurnPaths(
      [
        msg({ role: 'user', content: 'first' }),
        msg({
          role: 'tool_use',
          toolName: 'file_change',
          toolInput: { changes: [{ path: 'old.ts' }] },
        }),
        msg({ role: 'user', content: 'second' }),
        msg({
          role: 'tool_use',
          toolName: 'file_change',
          toolInput: { changes: [{ path: 'new.ts' }] },
        }),
      ],
      '/repo',
    );

    expect([...paths]).toEqual(['new.ts']);
  });
});

describe('detached last-turn history', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it.each(['sidebarWindow', 'sidebarTabWindow'])('loads the latest anchor for %s', (mode) => {
    window.history.replaceState(null, '', '/?' + mode + '=1');
    const file = { id: '1', path: 'current.ts', oldPath: null, status: 'modified' as const, additions: 1, deletions: 0 };
    chat.changeSets = [
      mkChangeSet('old', 'old-user', '/repo', [{ ...file, path: 'old.ts' }]),
      mkChangeSet('current', 'user', '/repo', [file]),
    ];
    const { result } = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect(chat.ensureInitialMessages).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(result.current).toMatchObject({ loading: true, partial: false });
    chat.fetching = false;
    chat.historyLoaded = true;
    publish([msg({ role: 'user', clientId: 'old-user' }), msg({ role: 'user', clientId: 'user' })]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
    expect([...result.current.paths]).toEqual(['current.ts']);
    publish([msg({ role: 'user', clientId: 'no-edits' })]);
    expect(result.current.paths.size).toBe(0);
    expect(result.current.partial).toBe(false);
  });

  it('distinguishes a failed history read from an empty turn and retries on refresh', () => {
    window.history.replaceState(null, '', '/?sidebarTabWindow=1');
    const { result } = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    chat.fetching = false;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: true });
    act(() => result.current.refresh());
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    chat.fetching = false;
    chat.historyLoaded = true;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
    expect(result.current.paths.size).toBe(0);
  });

  it('re-reads history invalidated after a successful load without reporting a failed read', () => {
    window.history.replaceState(null, '', '/?sidebarTabWindow=1');
    const file = { id: '1', path: 'current.ts', oldPath: null, status: 'modified' as const, additions: 1, deletions: 0 };
    chat.changeSets = [
      mkChangeSet('old', 'old-user', '/repo', [{ ...file, path: 'old.ts' }]),
      mkChangeSet('current', 'user', '/repo', [file]),
    ];
    const firstTurn = [msg({ role: 'user', clientId: 'old-user' }), msg({ role: 'user', clientId: 'user' })];
    const { result } = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    chat.fetching = false;
    chat.historyLoaded = true;
    publish(firstTurn);
    expect(result.current).toMatchObject({ loading: false, partial: false });
    expect([...result.current.paths]).toEqual(['current.ts']);
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(1);

    chat.historyLoaded = false;
    publish([...firstTurn, msg({ role: 'error', content: 'rate limited' })]);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);

    chat.fetching = false;
    chat.historyLoaded = true;
    publish([
      ...firstTurn,
      msg({ role: 'user', clientId: 'next-user' }),
      msg({ role: 'error', content: 'rate limited' }),
    ]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
    expect(result.current.paths.size).toBe(0);
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);

    chat.historyLoaded = false;
    publish([]);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(3);
  });

  it('allows retry when a shared history read fails after review becomes visible again', () => {
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    chat.historyLoaded = true;
    const { result, rerender } = renderHook(
      (enabled) => useLastTurnFilter('session-1', '/repo', null, enabled),
      { initialProps: true },
    );
    rerender(false);
    chat.historyLoaded = false;
    chat.fetching = true;
    rerender(true);
    expect(result.current).toMatchObject({ loading: true, partial: false });

    chat.fetching = false;
    publish(chat.snapshot.messages);
    expect(result.current).toMatchObject({ loading: false, partial: true });
    publish(chat.snapshot.messages);
    expect(chat.ensureInitialMessages).not.toHaveBeenCalled();

    act(() => result.current.refresh());
    expect(chat.ensureInitialMessages).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(result.current).toMatchObject({ loading: true, partial: false });
    chat.fetching = false;
    chat.historyLoaded = true;
    publish(chat.snapshot.messages);
    expect(result.current).toMatchObject({ loading: false, partial: false });
  });

  it('refills history after leaving a shared view paused mirroring and invalidated history', async () => {
    window.history.replaceState(null, '', '/?sidebarTabWindow=1');
    chat.historyLoaded = true;
    const { result, rerender } = renderHook(
      (enabled) => useLastTurnFilter('session-1', '/repo', null, enabled),
      { initialProps: true },
    );
    rerender(false);
    chat.historyLoaded = false;
    chat.mirrorPaused = true;
    chat.ensureInitialMessages.mockImplementation(() => {
      chat.fetching = true;
      for (const listener of chat.listeners) listener();
      queueMicrotask(() => {
        chat.fetching = false;
        if (!chat.mirrorPaused) chat.historyLoaded = true;
        for (const listener of chat.listeners) listener();
      });
    });

    rerender(true);
    expect(chat.mirrorPaused).toBe(false);
    expect(result.current).toMatchObject({ loading: true, partial: false });

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toMatchObject({ loading: false, partial: false });
  });

  it('enters the session view while visible and leaves it when hidden or unmounted', () => {
    window.history.replaceState(null, '', '/?sidebarTabWindow=1');
    chat.historyLoaded = true;
    const { rerender, unmount } = renderHook(
      (enabled) => useLastTurnFilter('session-1', '/repo', null, enabled),
      { initialProps: true },
    );
    expect(chat.enterView).toHaveBeenCalledExactlyOnceWith('session-1');
    const leave = chat.enterView.mock.results[0]!.value as ReturnType<typeof vi.fn>;
    rerender(false);
    expect(leave).toHaveBeenCalledTimes(1);
    rerender(true);
    expect(chat.enterView).toHaveBeenCalledTimes(2);
    const leaveAgain = chat.enterView.mock.results[1]!.value as ReturnType<typeof vi.fn>;
    unmount();
    expect(leaveAgain).toHaveBeenCalledTimes(1);
  });

  it('does not enter a view outside detached local sessions', () => {
    renderHook(() => useLastTurnFilter('main', '/repo'));
    window.history.replaceState(null, '', '/?sidebarTabWindow=1');
    renderHook(() => useLastTurnFilter('inactive', '/repo', null, false));
    renderHook(() => useLastTurnFilter('ssh', '/repo', 'host'));
    renderHook(() => useLastTurnFilter('remote', '/repo', null, true, 'device'));
    expect(chat.enterView).not.toHaveBeenCalled();
  });

  it('reports outsideWorkspace only when the active last turn includes an outside-workspace change set', () => {
    chat.snapshot = {
      messages: [
        msg({ clientId: 'u-old', role: 'user', content: 'older' }),
        msg({ clientId: 'a-old', role: 'assistant', content: 'done' }),
        msg({ clientId: 'u-last', role: 'user', content: 'latest' }),
        msg({
          role: 'tool_use',
          toolName: 'file_change',
          toolInput: { changes: [{ path: '../sibling/file.ts' }] },
        }),
      ],
    };
    chat.changeSets = [
      { ...mkChangeSet('old', 'u-old', '/repo', []), state: 'partial', incompleteReasons: ['outside-workspace'] },
    ];
    const { result, rerender } = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect(result.current.outsideWorkspace).toBe(false);

    chat.changeSets = [
      { ...mkChangeSet('latest', 'u-last', '/repo', []), state: 'partial', incompleteReasons: ['outside-workspace'] },
    ];
    rerender();
    expect(result.current.outsideWorkspace).toBe(true);
    expect([...result.current.paths]).toEqual([]);
  });

  it('starts a separate read after switching away from a shared read', () => {
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    chat.historyLoaded = true;
    const { result, rerender } = renderHook(
      (sessionId) => useLastTurnFilter(sessionId, '/repo'),
      { initialProps: 'session-1' },
    );
    chat.historyLoaded = false;
    chat.fetching = true;
    publish([]);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    expect(chat.ensureInitialMessages).not.toHaveBeenCalled();

    chat.fetching = false;
    rerender('session-2');
    expect(chat.ensureInitialMessages).toHaveBeenCalledExactlyOnceWith('session-2');
    chat.fetching = false;
    chat.historyLoaded = true;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
  });

  it('keeps a failed automatic re-read retryable on refresh without looping', () => {
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    const { result } = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    chat.fetching = false;
    chat.historyLoaded = true;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(1);

    chat.historyLoaded = false;
    publish([]);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);

    chat.fetching = false;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: true });
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);

    publish([]);
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(2);

    act(() => result.current.refresh());
    expect(chat.ensureInitialMessages).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ loading: true, partial: false });
    chat.fetching = false;
    chat.historyLoaded = true;
    publish([]);
    expect(result.current).toMatchObject({ loading: false, partial: false });
  });

  it('leaves main, inactive, remote and already loaded sessions alone', () => {
    renderHook(() => useLastTurnFilter('main', '/repo'));
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    renderHook(() => useLastTurnFilter('inactive', '/repo', null, false));
    renderHook(() => useLastTurnFilter('ssh', '/repo', 'host'));
    renderHook(() => useLastTurnFilter('remote', '/repo', null, true, 'device'));
    chat.historyLoaded = true;
    renderHook(() => useLastTurnFilter('loaded', '/repo'));
    expect(chat.ensureInitialMessages).not.toHaveBeenCalled();
  });
});

describe('useLastTurnFilter subscriptions', () => {
  it('does not render again when streaming text changes but the last-turn paths stay the same', () => {
    const messages = [
      msg({ role: 'user', content: 'change a file' }),
      msg({
        role: 'tool_use',
        toolName: 'Write',
        toolInput: { file_path: '/repo/src/app.ts' },
      }),
      msg({ role: 'assistant', content: 'Starting' }),
    ];
    chat.snapshot = { messages };
    let renders = 0;
    const view = renderHook(() => {
      renders += 1;
      return useLastTurnFilter('session-1', '/repo');
    });
    const initialResult = view.result.current.paths;

    publish([
      ...messages.slice(0, -1),
      { ...messages.at(-1)!, content: 'Starting and still working' },
    ]);

    expect(renders).toBe(1);
    expect(view.result.current.paths).toBe(initialResult);
    expect([...view.result.current.paths]).toEqual(['src/app.ts']);
  });

  it('renders again when the last-turn path set changes', () => {
    const messages = [
      msg({ role: 'user', content: 'change files' }),
      msg({
        role: 'tool_use',
        toolName: 'Write',
        toolInput: { file_path: '/repo/src/app.ts' },
      }),
    ];
    chat.snapshot = { messages };
    let renders = 0;
    const view = renderHook(() => {
      renders += 1;
      return useLastTurnFilter('session-1', '/repo');
    });
    const initialResult = view.result.current.paths;

    publish([
      ...messages,
      msg({
        role: 'tool_use',
        toolName: 'Write',
        toolInput: { file_path: '/repo/src/new.ts' },
      }),
    ]);

    expect(renders).toBe(2);
    expect(view.result.current.paths).not.toBe(initialResult);
    expect([...view.result.current.paths].sort()).toEqual(['src/app.ts', 'src/new.ts']);
  });

  it('merges captured turn change-set paths for the latest real user anchor including renames and subdirs', () => {
    const firstUser = msg({ clientId: 'u1', role: 'user', content: 'old turn' });
    const realUser = msg({ clientId: 'u2', role: 'user', content: 'run script' });
    const steerUser = msg({ clientId: 'u3', role: 'user', content: 'steer', delivery: 'steer' });
    const continuation = msg({ clientId: 'u4', role: 'user', isSyntheticTrigger: true, isContinuationTrigger: true });
    const edit = msg({
      role: 'tool_use',
      toolName: 'Write',
      toolInput: { file_path: '/repo/tool-only.ts' },
    });
    chat.snapshot = { messages: [firstUser, realUser, edit, steerUser, continuation] };
    chat.changeSets = [
      mkChangeSet('cs-old', 'u1', '/repo', [
        { id: 'f0', path: 'ignored-old.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 },
      ]),
      mkChangeSet('cs-continued', 'u4', '/repo', [
        { id: 'f2', path: 'continued.ts', oldPath: null, status: 'added', additions: 1, deletions: 0 },
      ]),
      mkChangeSet('cs-current', 'u2', '/repo/packages/app', [
        { id: 'f1', path: 'src/renamed.ts', oldPath: 'src/original.ts', status: 'renamed', additions: 1, deletions: 1 },
      ]),
    ];

    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));

    expect(chat.getTurnChangeSets).not.toHaveBeenCalled();
    expect([...view.result.current.paths].sort()).toEqual([
      'continued.ts',
      'packages/app/src/original.ts',
      'packages/app/src/renamed.ts',
      'tool-only.ts',
    ]);
  });

  const edit = (path: string) => msg({ role: 'tool_use', toolName: 'Write', toolInput: { file_path: path } });
  const captured = (id: string) => mkChangeSet(id, id, '/repo', [
    { id, path: id + '.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 },
  ]);

  it('starts each routine with its own edits and captures while keeping its continuations', () => {
    const routine = (clientId: string) => msg({
      role: 'user', clientId, isSyntheticTrigger: true, isContinuationTrigger: false,
    });
    const messages = [
      msg({ role: 'user', clientId: 'manual' }), edit('manual-tool.ts'),
      routine('first'), edit('first-tool.ts'),
      routine('second'), edit('second-tool.ts'),
      msg({ role: 'user', clientId: 'resume', systemCardType: 'auto-resume', isSyntheticTrigger: true }),
    ];
    chat.changeSets = ['manual', 'first', 'second', 'resume'].map(captured);
    chat.snapshot = { messages };
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect([...view.result.current.paths].sort()).toEqual(['resume.ts', 'second-tool.ts', 'second.ts']);
    expect(wasFileChangedInLastTurn(messages, '/repo', '/repo/first-tool.ts')).toBe(false);
    publish([...messages, routine('third')]);
    expect(view.result.current.paths.size).toBe(0);
  });

  it.each([true, false])('keeps queued batch paths with the head loaded: %s', (headLoaded) => {
    const row = (clientId: string) => msg({
      role: 'user', delivery: 'turn', clientId, queuedBatchHeadClientId: 'head',
    });
    chat.changeSets = [captured('old'), captured('head'), captured('resume')];
    const messages = [
      msg({ role: 'user', clientId: 'old' }), edit('old-tool.ts'),
      ...(headLoaded ? [row('head')] : []),
      row('second'), edit('batch-tool.ts'), row('third'),
      msg({ role: 'user', isSyntheticTrigger: true, isContinuationTrigger: true, clientId: 'resume' }),
    ];
    chat.snapshot = { messages };
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect([...view.result.current.paths].sort()).toEqual(['batch-tool.ts', 'head.ts', 'resume.ts']);
    publish([...messages, msg({ role: 'user', clientId: 'next' })]);
    expect(view.result.current.paths.size).toBe(0);
  });

  it('includes paths beyond the summary limit without reloading on streaming updates', async () => {
    const { summary, detail } = truncatedSet();
    const user = msg({ clientId: 'u1', role: 'user' });
    chat.snapshot = { messages: [user] };
    chat.changeSets = [summary, { ...summary, id: 'older', anchorClientId: 'old' }];
    chat.getTurnChangeSets.mockResolvedValue([detail]);
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));

    await waitFor(() => expect(view.result.current.paths.has('pkg/file-54')).toBe(true));
    expect(view.result.current.paths.has('pkg/original')).toBe(true);
    publish([user, msg({ content: 'streaming' })]);
    expect(chat.getTurnChangeSets).toHaveBeenCalledExactlyOnceWith('session-1', ['large']);
  });

  it('retains tool paths and retries an unavailable list even without any captured IDs', () => {
    chat.status = 'failed';
    chat.snapshot = { messages: [
      msg({ clientId: 'u1', role: 'user' }),
      msg({ role: 'tool_use', toolName: 'Write', toolInput: { file_path: '/repo/tool.ts' } }),
    ] };
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect(view.result.current.partial).toBe(true);
    expect([...view.result.current.paths]).toEqual(['tool.ts']);
    act(() => view.result.current.refresh());
    expect(chat.retryList).toHaveBeenCalledTimes(1);
    chat.status = 'loading';
    view.rerender();
    expect(view.result.current.loading).toBe(true);
    chat.status = 'ready';
    chat.changeSets = [mkChangeSet('cs', 'u1', '/repo', [
      { id: 'f', path: 'captured.ts', oldPath: null, status: 'added', additions: 1, deletions: 0 },
    ])];
    view.rerender();
    expect(view.result.current.partial).toBe(false);
    expect(view.result.current.paths.has('captured.ts')).toBe(true);
    expect(chat.getTurnChangeSets).not.toHaveBeenCalled();
  });

  it('keeps known paths on a failed device read and supports retry', async () => {
    const { summary, detail } = truncatedSet();
    chat.snapshot = { messages: [msg({ clientId: 'u1', role: 'user' })] };
    chat.changeSets = [summary];
    chat.getTurnChangeSets.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([detail]);
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo', null, true, 'device'));

    await waitFor(() => expect(view.result.current.partial).toBe(true));
    expect(view.result.current.paths.size).toBe(50);
    expect(chat.readApi).toHaveBeenCalledExactlyOnceWith('device');
    act(() => view.result.current.refresh());
    await waitFor(() => expect(view.result.current.paths.has('pkg/file-54')).toBe(true));
    expect(view.result.current.partial).toBe(false);
    expect(chat.retryList).not.toHaveBeenCalled();
  });

  it('retains resolved paths while retrying only the missing set in the same turn', async () => {
    const first = truncatedSet();
    const second = truncatedSet('second', '/repo/other');
    chat.snapshot = { messages: [msg({ role: 'user', clientId: 'u1' })] };
    chat.changeSets = [first.summary, second.summary];
    let finish!: (details: unknown) => void;
    chat.getTurnChangeSets
      .mockResolvedValueOnce([first.detail])
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    await waitFor(() => expect(view.result.current.partial).toBe(true));
    expect(view.result.current.paths.has('pkg/file-54')).toBe(true);

    act(() => view.result.current.refresh());
    expect(view.result.current.loading).toBe(true);
    expect(view.result.current.paths.has('pkg/file-54')).toBe(true);
    expect(view.result.current.paths.has('pkg/original')).toBe(true);
    await act(async () => finish([second.detail]));
    expect(view.result.current.partial).toBe(false);
    expect(view.result.current.paths.has('other/file-54')).toBe(true);
    expect(view.result.current.paths.has('pkg/file-54')).toBe(true);
    expect(chat.getTurnChangeSets.mock.calls.map(([, ids]) => ids)).toEqual([['large'], ['second'], ['second']]);
  });

  it('drops late details after a new turn and stops reading remaining summaries', async () => {
    const { summary, detail } = truncatedSet();
    const user = msg({ clientId: 'u1', role: 'user' });
    chat.snapshot = { messages: [user] };
    chat.changeSets = [summary, { ...summary, id: 'next' }];
    let finish!: (value: unknown) => void;
    chat.getTurnChangeSets.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));
    expect(view.result.current.loading).toBe(true);

    publish([user, msg({ role: 'user', clientId: 'u2' })]);
    await act(async () => finish([detail]));
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.paths.size).toBe(0);
    expect(chat.getTurnChangeSets).toHaveBeenCalledTimes(1);
  });

  it('skips subscribing to turn change sets when disabled', () => {
    chat.snapshot = { messages: [msg({ clientId: 'u1', role: 'user', content: 'check' })] };

    renderHook(() => useLastTurnFilter('session-1', '/repo', 'ssh-host', false));

    expect(chat.useTurnChangeSetsCalls).toEqual([{ sessionId: undefined, remoteHostId: 'ssh-host' }]);
  });
});
