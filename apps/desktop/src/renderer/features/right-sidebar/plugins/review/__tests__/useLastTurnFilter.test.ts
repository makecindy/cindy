// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/lib/makerChatStore';
import type { TurnChangeSetSummary } from '../../../../../../shared/turnChangeSet';

const chat = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    snapshot: { messages: [] as ChatMessage[] },
    changeSets: [] as TurnChangeSetSummary[],
    useTurnChangeSetsCalls: [] as Array<{ sessionId: string | undefined; remoteHostId: string | null | undefined }>,
  };
});

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => chat.snapshot,
    subscribe: (_sessionId: string, listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
  },
}));

vi.mock('@/components/chat/useTurnChangeSets', () => ({
  useTurnChangeSets: (sessionId: string | undefined, remoteHostId: string | null | undefined) => {
    chat.useTurnChangeSetsCalls.push({ sessionId, remoteHostId });
    return sessionId ? chat.changeSets : [];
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

function publish(messages: ChatMessage[]): void {
  chat.snapshot = { messages };
  act(() => {
    for (const listener of chat.listeners) listener();
  });
}

beforeEach(() => {
  chat.listeners.clear();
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
    const initialResult = view.result.current;

    publish([
      ...messages.slice(0, -1),
      { ...messages.at(-1)!, content: 'Starting and still working' },
    ]);

    expect(renders).toBe(1);
    expect(view.result.current).toBe(initialResult);
    expect([...view.result.current]).toEqual(['src/app.ts']);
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
    const initialResult = view.result.current;

    publish([
      ...messages,
      msg({
        role: 'tool_use',
        toolName: 'Write',
        toolInput: { file_path: '/repo/src/new.ts' },
      }),
    ]);

    expect(renders).toBe(2);
    expect(view.result.current).not.toBe(initialResult);
    expect([...view.result.current].sort()).toEqual(['src/app.ts', 'src/new.ts']);
  });

  it('merges captured turn change-set paths for the latest real user anchor including renames and subdirs', () => {
    const firstUser = msg({ clientId: 'u1', role: 'user', content: 'old turn' });
    const realUser = msg({ clientId: 'u2', role: 'user', content: 'run script' });
    const steerUser = msg({ clientId: 'u3', role: 'user', content: 'steer', delivery: 'steer' });
    const syntheticUser = msg({ clientId: 'u4', role: 'user', content: 'synthetic', isSyntheticTrigger: true });
    const edit = msg({
      role: 'tool_use',
      toolName: 'Write',
      toolInput: { file_path: '/repo/tool-only.ts' },
    });
    chat.snapshot = { messages: [firstUser, realUser, edit, steerUser, syntheticUser] };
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
    chat.changeSets = [
      mkChangeSet('cs-old', 'u1', '/repo', [
        { id: 'f0', path: 'ignored-old.ts', oldPath: null, status: 'modified', additions: 1, deletions: 0 },
      ]),
      mkChangeSet('cs-current', 'u2', '/repo/packages/app', [
        { id: 'f1', path: 'src/renamed.ts', oldPath: 'src/original.ts', status: 'renamed', additions: 1, deletions: 1 },
      ]),
    ];

    const view = renderHook(() => useLastTurnFilter('session-1', '/repo'));

    expect([...view.result.current].sort()).toEqual([
      'packages/app/src/original.ts',
      'packages/app/src/renamed.ts',
      'tool-only.ts',
    ]);
  });

  it('skips subscribing to turn change sets when disabled', () => {
    chat.snapshot = { messages: [msg({ clientId: 'u1', role: 'user', content: 'check' })] };

    renderHook(() => useLastTurnFilter('session-1', '/repo', 'ssh-host', false));

    expect(chat.useTurnChangeSetsCalls).toEqual([{ sessionId: undefined, remoteHostId: 'ssh-host' }]);
  });
});
