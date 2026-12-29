import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createTwoFilesPatch } from 'diff';
import { i18n } from '../i18n';

const ghostFixtures = vi.hoisted(() => ({ ghosts: [] as unknown[] }));
const openFileMenuAt = vi.hoisted(() => vi.fn());
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => ghostFixtures.ghosts,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.startsWith('chat.imageDelivery.')
        ? i18n.t(key, { lng: 'en' })
        : options && typeof options.count === 'number'
          ? `${key}:${String(options.count)}`
          : options && typeof options.size === 'string'
            ? `${key}:${options.size}`
            : key,
  }),
}));

vi.mock('@/components/chat/TextLightbox', () => ({
  formatBytes: (bytes: number) => `${bytes / 1024} KB`,
  TextLightbox: () => null,
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({
  ToolPayloadLightbox: ({ payload }: { payload: unknown }) => JSON.stringify(payload),
}));
vi.mock('@/components/chat/useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({
    menu: null,
    onContextMenu: () => {},
    onActivate: (_event: unknown, openDefault: () => void) => openDefault(),
    openAt: openFileMenuAt,
  }),
}));
vi.mock('@/lib/filePreview', () => ({ shouldOpenTextLightbox: async () => false }));
vi.mock('@/lib/localPathResolver', async (original) => ({
  ...(await original<typeof import('@/lib/localPathResolver')>()),
  toLocalFileUrl: (p: string) => `xdt-file://${p}`,
}));

import { AgentActionRow, humanizeDocumentToolResult } from '@/components/chat/AgentActionRow';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { AgentActionsBlock } from '@/components/chat/AgentActionsBlock';
import { FilePreviewLightboxProvider } from '@/components/chat/FilePreviewLightboxHost';
import { WorkGroupBlock } from '@/components/chat/WorkGroupBlock';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';

afterEach(cleanup);
beforeEach(() => {
  expandMemory.reset();
  ghostFixtures.ghosts = [];
  openFileMenuAt.mockClear();
});

const mkTool = (id: string, toolName: string, toolInput: unknown): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

describe('Claude Code file steps', () => {
  const edit = mkTool('edit', 'Edit', { file_path: '/repo/config.ts', old_string: 'old', new_string: 'proposed' });
  const write = mkTool('write', 'Write', { file_path: '/repo/notes.md', content: 'draft' });

  it.each([
    ['config.ts', 'Target string was not found', 'Directory is read-only'],
    ['notes.md', 'Directory is read-only', 'Target string was not found'],
  ])('expands only the matching failure for %s and collapses it again', async (file, expected, other) => {
    render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:failed-files',
      childItems: [{
        kind: 'tools', key: 'files', toolCalls: [edit, write],
        resultMap: new Map([['write', 'Directory is read-only'], ['edit', 'Target string was not found']]),
        resultIsErrorMap: new Map([['edit', true], ['write', true]]),
        settledIds: new Set<string>(),
      }],
    }));
    fireEvent.click(screen.getByRole('button'));
    const row = await screen.findByRole('button', { name: name => name.endsWith(file) });
    fireEvent.click(row);
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText(other)).toBeNull();
    expect(document.body.textContent).not.toMatch(/"kind":"diff"|proposed|draft/);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(row);
    expect(screen.queryByText(expected)).toBeNull();
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([edit, write])('keeps the $toolName diff for confirmed success and absent results', (message) => {
    for (const result of ['Error: example text saved', undefined]) {
      const mounted = render(createElement(WorkGroupBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, blockId: 'work:file-preview', isStreaming: true,
        childItems: [{
          kind: 'tools', key: 'files', toolCalls: [message],
          resultMap: new Map(result ? [[message.clientId, result]] : []),
          resultIsErrorMap: new Map(result ? [[message.clientId, false]] : []),
          settledIds: new Set([message.clientId]),
        }],
      }));
      fireEvent.click(screen.getByText(/config\.ts|notes\.md/));
      expect(document.body.textContent).toContain('"kind":"diff"');
      mounted.unmount();
    }
  });

  it('hydrates a compacted failure before expanding and follows the restored result', async () => {
    const sessionId = 'file-history';
    const compacted = vi.spyOn(makerChatStore, 'hasCompactedToolPayload').mockReturnValue(true);
    const hydrate = vi.spyOn(makerChatStore, 'hydrateCompactedMessage').mockResolvedValue({ toolUse: write });
    const view = (toolResult: string) => createElement(ChatSessionFileProvider, {
      value: { sessionId, workingDir: '/repo', origin: { kind: 'local' } },
      children: createElement(AgentActionRow, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, message: write, toolResult, timelineState: 'error',
      }),
    });
    try {
      const mounted = render(view('Directory'));
      await act(async () => { fireEvent.click(screen.getByRole('button')); });
      expect(hydrate).toHaveBeenCalledWith(sessionId, write.clientId, write.toolUseId);
      mounted.rerender(view('Directory is read-only'));
      expect(screen.getByText('Directory is read-only')).toBeTruthy();
      expect(document.body.textContent).not.toContain('draft');
    } finally {
      compacted.mockRestore();
      hydrate.mockRestore();
    }
  });
});

it('keeps the opened Write snapshot when its chip leaves the running group', () => {
  const calls = Array.from({ length: 4 }, (_, index) =>
    mkTool(String(index), 'Write', { file_path: `/repo/file-${index}.ts`, content: `snapshot-${index}` }));
  const group = (count: number) => createElement(WorkGroupBlock, {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    blockId: 'work:preview', isStreaming: true,
    childItems: [{ kind: 'tools', key: 'tools', toolCalls: calls.slice(0, count),
      resultMap: new Map(), settledIds: new Set<string>() }],
  });
  const stream = (count: number, key = 'task') => createElement(FilePreviewLightboxProvider, { key }, group(count));
  const view = render(stream(3));
  const chip = screen.getByText('file-0.ts');
  fireEvent.click(chip);
  expect(document.body.textContent).toContain('snapshot-0');
  view.rerender(stream(4));
  expect(chip.isConnected).toBe(false);
  expect(document.body.textContent).toContain('snapshot-0');
  view.rerender(stream(4, 'next-task'));
  expect(document.body.textContent).not.toContain('snapshot-0');
});

it.each(['ContextMenu', 'F10'])('passes the focused tool row to its file menu (%s)', (key) => {
  render(createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    message: mkTool('read-file', 'Read', { file_path: '/repo/example.ts' }),
  }));
  const row = screen.getByRole('button');
  row.focus();
  fireEvent.keyDown(row, { key, shiftKey: key === 'F10' });
  expect(openFileMenuAt).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), row);
});

describe('AgentActionRow — ghost_call 插件名称', () => {
  const root = {
    manifest: { id: 'helper', name: 'Root Helper' },
    namespace: null,
    instanceKey: '_root__helper',
  };
  const organization = {
    manifest: { id: 'helper', name: 'Organization Helper' },
    namespace: 'acme',
    instanceKey: '_ns__acme__helper',
  };
  const renderCall = (ghostId: string, namespace?: string | null) => {
    const toolInput = namespace === undefined
      ? { ghost_id: ghostId, tool: 'echo' }
      : { ghost_id: ghostId, namespace, tool: 'echo' };
    render(createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      message: mkTool('ghost', 'mcp__cindy__ghost_call', toolInput),
    }));
  };

  it('新 root 实例：省略 namespace 与显式 null 都显示名称', () => {
    ghostFixtures.ghosts = [root];
    renderCall('helper');
    expect(screen.getByText(/「Root Helper」· echo/)).toBeTruthy();
    cleanup();
    renderCall('helper', null);
    expect(screen.getByText(/「Root Helper」· echo/)).toBeTruthy();
  });

  it('唯一企业实例：省略 namespace 与显式 slug 都显示名称', () => {
    ghostFixtures.ghosts = [organization];
    renderCall('helper');
    expect(screen.getByText(/「Organization Helper」· echo/)).toBeTruthy();
    cleanup();
    renderCall('helper', 'acme');
    expect(screen.getByText(/「Organization Helper」· echo/)).toBeTruthy();
  });

  it('旧 root 裸实例键仍显示名称', () => {
    ghostFixtures.ghosts = [{ ...root, instanceKey: 'helper' }];
    renderCall('helper');
    expect(screen.getByText(/「Root Helper」· echo/)).toBeTruthy();
  });

  it('同 ID 多实例不让旧 root 的物理键掩盖歧义', () => {
    ghostFixtures.ghosts = [{ ...root, instanceKey: 'helper' }, organization];
    renderCall('helper');
    expect(screen.getByText(/「helper」· echo/)).toBeTruthy();
    expect(screen.queryByText(/「Root Helper」· echo/)).toBeNull();
    cleanup();
    renderCall('helper', null);
    expect(screen.getByText(/「Root Helper」· echo/)).toBeTruthy();
    cleanup();
    renderCall('helper', 'acme');
    expect(screen.getByText(/「Organization Helper」· echo/)).toBeTruthy();
  });

  it('真实实例键精确查找，卸载后回退为 ID', () => {
    ghostFixtures.ghosts = [root, organization];
    renderCall('_ns__acme__helper');
    expect(screen.getByText(/「Organization Helper」· echo/)).toBeTruthy();
    cleanup();
    ghostFixtures.ghosts = [];
    renderCall('helper');
    expect(screen.getByText(/「helper」· echo/)).toBeTruthy();
  });
});

describe('document tool result presentation', () => {
  it('shows a human hint instead of the raw JSON error payload', () => {
    expect(
      humanizeDocumentToolResult(
        'mcp__cindy_docs__make_docx',
        JSON.stringify({
          ok: false,
          errorCode: 'FILE_EXISTS',
          data: { hint: '目标文件已存在，请换一个文件名。' },
        }),
      ),
    ).toBe('目标文件已存在，请换一个文件名。');
  });

  it('shows a human hint for read-only document tool failures too', () => {
    const error = JSON.stringify({
      ok: false,
      errorCode: 'FILE_TOO_LARGE',
      data: { hint: '文件超过检查上限，请先压缩或拆分。' },
    });
    expect(humanizeDocumentToolResult('mcp__cindy_docs__read_sheet', error)).toBe(
      '文件超过检查上限，请先压缩或拆分。',
    );
    expect(humanizeDocumentToolResult('mcp:cindy_docs:inspect_pdf', error)).toBe(
      '文件超过检查上限，请先压缩或拆分。',
    );
  });

  it('does not rewrite non-document tool results', () => {
    expect(humanizeDocumentToolResult('Bash', '{"ok":false}')).toBeNull();
  });
});

describe('ACP edit result preview', () => {
  const sessionId = 'local-edit';
  const message: ChatMessage = { ...mkTool('edit', 'Edit main.ts', { path: 'main.ts' }), acp: { kind: 'edit' } };
  const patch = (path: string) => createTwoFilesPatch(path, path, 'before\n', 'after\n');
  const rawDiff = patch('main.ts');
  const result: ChatMessage = {
    clientId: 'result', role: 'tool_result', toolUseId: message.toolUseId, content: rawDiff,
  };

  function openEdit(
    messages: ChatMessage[],
    toolResult = rawDiff,
    timelineState: 'completed' | 'error' | 'running' = 'completed',
    localConfirmed = true,
  ) {
    const snapshot = makerChatStore.getSnapshot(sessionId);
    const spy = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue({ ...snapshot, messages });
    try {
      render(createElement(ChatSessionFileProvider, {
        value: { sessionId, workingDir: '/repo', origin: { kind: 'local' }, localConfirmed },
        children: createElement(AgentActionRow, {
          pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, message, toolResult, timelineState,
        }),
      }));
      fireEvent.click(screen.getByRole('button'));
      return document.body.textContent;
    } finally {
      spy.mockRestore();
    }
  }

  it('opens only the completed edit for this file and tool call', () => {
    const text = openEdit([message, result]);
    expect(text).toContain('"kind":"diff"');
    expect(text).toContain('"filePath":"main.ts"');
    expect(text).toContain(JSON.stringify(rawDiff));
  });

  it('preserves missing newline markers in the preview', () => {
    const content = createTwoFilesPatch('main.ts', 'main.ts', 'before', 'after');
    expect(openEdit([message, { ...result, content }], content)).toContain(JSON.stringify(content));
  });

  it.each([
    ['different file', patch('other.ts')],
    ['invalid marker', createTwoFilesPatch('main.ts', 'main.ts', 'a', 'b').replace('No newline at end of file', 'other')],
    ['many short lines', createTwoFilesPatch('main.ts', 'main.ts', '', 'x\n'.repeat(601))],
    ['truncation', rawDiff.slice(0, rawDiff.indexOf('+after'))],
    ['multiple patches', rawDiff + patch('other.ts')],
    ['trailing text', rawDiff + 'done\n'],
    ['no change', createTwoFilesPatch('main.ts', 'main.ts', 'same', 'same')],
    ['large result', createTwoFilesPatch('main.ts', 'main.ts', '', 'x'.repeat(40_000))],
  ])('keeps the original inline result for %s', (_, content) => {
    const text = openEdit([message, { ...result, content }], content);
    expect(text).not.toContain('"kind":"diff"');
    expect(text).toContain(content.split('\n')[0]);
  });

  it.each([
    [message, { ...result, toolUseId: 'other' }],
    [message, { ...message, clientId: 'another' }, result],
    [message, result, { ...result, clientId: 'duplicate' }],
    [message, { ...result, content: 'different result' }],
    [message, { ...result, errorReason: 'failed' }],
    [message, { ...result, payloadCompacted: true as const }],
    [message, { ...result, remoteContentTruncated: true }],
  ])('does not attribute unrelated or ambiguous results to the edit (%#)', (...rows) => {
    expect(openEdit(rows)).not.toContain('"kind":"diff"');
  });

  it.each(['error', 'running'] as const)('keeps the details of a %s step inline', (state) => {
    expect(openEdit([message, result], rawDiff, state)).not.toContain('"kind":"diff"');
  });

  it('waits for a confirmed local session', () => {
    expect(openEdit([message, result], rawDiff, 'completed', false)).not.toContain('"kind":"diff"');
  });
});

describe('AgentActionRow — 行主文案', () => {
  it('Bash 有 description:显示描述、隐藏动词、hover title 为命令原文', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'git status', description: '查看工作区状态' }),
      }),
    );
    const desc = screen.getByText('查看工作区状态');
    expect(desc.getAttribute('title')).toBe('git status');
    expect(screen.queryByText('chat.agentActionRow.verb.ran')).toBeNull();
  });

  it('ACP 把整条命令当工具名时:标签单行截断但保留完整原文供悬停', () => {
    const command = "python3 - <<'PY'\nprint('sample')\nPY";
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', command, {}),
      }),
    );
    const label = screen.getByText(/python3 - <<'PY'/);
    expect(label.textContent).toBe(command);
    expect(label.className).toContain('truncate');
    expect(label.getAttribute('title')).toBe(command);
  });

  it('工作动作模式:Bash 首行保留 description，命令原文收进点击详情', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'git status', description: '查看工作区状态' }),
        showRawCommand: true,
      }),
    );
    expect(screen.getByText('查看工作区状态')).toBeTruthy();
    expect(document.querySelector('[data-agent-action-raw-command="true"]')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('git status')).toBeTruthy();
  });

  it('exec 无法分类时回退为动词 + 命令文本', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'exec', { command: 'docker ps' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.ran')).toBeTruthy();
    expect(screen.getByText('docker ps')).toBeTruthy();
  });

  it('工作动作模式:历史 Codex wrapper 无 displayCommand 也会友好化并在详情解包', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'exec', {
          command: "/bin/zsh -lc 'git status --short'",
        }),
        showRawCommand: true,
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.gitStatus')).toBeTruthy();
    expect(document.querySelector('[data-agent-action-raw-command="true"]')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('git status --short')).toBeTruthy();
    expect(screen.queryByText("/bin/zsh -lc 'git status --short'")).toBeNull();
  });

  it('工作动作模式:无法识别的命令仍用第二行原文兜底', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'exec', { command: 'docker ps' }),
        showRawCommand: true,
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.ranCommand')).toBeTruthy();
    expect(document.querySelector('[data-agent-action-raw-command="true"]')?.textContent).toBe(
      'docker ps',
    );
    fireEvent.click(screen.getByRole('button'));
    expect(document.querySelector('[data-agent-action-raw-command="true"]')).toBeNull();
    expect(screen.getByText('docker ps')).toBeTruthy();
  });

  it('exec 带 codex commandActions:意图动词 + 目标,hover 保留命令原文', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'exec', {
          command: 'rg -n useMemo src/renderer | head -40',
          commandActions: [
            {
              type: 'search',
              command: 'rg -n useMemo src/renderer',
              query: 'useMemo',
              path: 'src/renderer',
            },
          ],
        }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.searched')).toBeTruthy();
    const target = screen.getByText('useMemo');
    expect(target.getAttribute('title')).toContain('rg -n useMemo src/renderer | head -40');
    expect(target.getAttribute('title')).toContain('src/renderer');
  });

  it('exec 无 commandActions 时本地规则解析意图:pnpm test → 运行测试动词', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'exec', { command: 'pnpm --filter desktop test' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.ranTests')).toBeTruthy();
    expect(screen.queryByText('pnpm --filter desktop test')).toBeNull();
  });

  it('MCP 行:显示 server · tool 人话标签,title 保留原始 toolName', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'mcp__feishu__read_by_url', { url: 'https://f.cn/doc' }),
      }),
    );
    const label = screen.getByText('feishu · read by url');
    expect(label.getAttribute('title')).toContain('mcp__feishu__read_by_url');
    expect(screen.getByText('chat.agentActionRow.verb.used')).toBeTruthy();
  });

  it('file_change:主行显示文件数与总 diff，点击后直接进入共享 diff lightbox', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'file_change', {
          changes: [
            {
              path: '/repo/src/app.ts',
              kind: { type: 'update' },
              diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new',
            },
            {
              path: '/repo/src/new.ts',
              kind: { type: 'add' },
              diff: '+++ b/src/new.ts\n+one\n+two',
            },
          ],
        }),
        toolResult: 'update /repo/src/app.ts\nadd /repo/src/new.ts',
      }),
    );

    expect(screen.getByText('chat.agentActionRow.verb.updated')).toBeTruthy();
    expect(screen.getByText('chat.agentActionRow.fileChange.files:2')).toBeTruthy();
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).toContain('"kind":"diff"');
    expect(document.body.textContent).toContain('"filePath":"/repo/src/app.ts"');
    expect(document.body.textContent).toContain('"rawDiff":"--- a/src/app.ts');
    expect(document.body.textContent).not.toContain('chat.agentActionRow.fileChange.rawData');
    expect(document.querySelector('[data-agent-file-change-details="true"]')).toBeNull();
  });

  it('file_change:单文件重命名直接显示源文件和目标文件', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'file_change', {
          changes: [
            {
              path: '/repo/src/old.ts',
              kind: { type: 'update', move_path: '/repo/src/new.ts' },
              diff: '',
            },
          ],
        }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.fileChange.renamed')).toBeTruthy();
    expect(screen.getByText('old.ts → new.ts')).toBeTruthy();
    expect(document.querySelector('[data-agent-action-file-chip="true"]')).toBeTruthy();
  });

  it('pi bash:小写工具名照样解析出意图动词,不再是「调用 bash」', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'bash', { command: 'git status' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.gitStatus')).toBeTruthy();
    expect(screen.queryByText('chat.agentActionRow.verb.used')).toBeNull();
    expect(screen.queryByText('bash')).toBeNull();
  });

  it('pi bash:无法分类的命令回退为运行动词 + 命令原文', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'bash', { command: 'docker ps' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.ran')).toBeTruthy();
    expect(screen.getByText('docker ps')).toBeTruthy();
  });

  it('pi read:path 字段渲染成文件 chip 与读取动词', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'read', { path: '/repo/src/app.ts' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.read')).toBeTruthy();
    expect(screen.getByText('app.ts')).toBeTruthy();
    expect(document.querySelector('[data-agent-action-file-chip="true"]')).toBeTruthy();
  });

  it('pi grep / find:搜索动词 + 搜索目标', () => {
    const { rerender } = render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'grep', { pattern: 'TODO', path: 'src/' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.searched')).toBeTruthy();
    expect(screen.getByText('TODO')).toBeTruthy();
    rerender(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'find', { pattern: '**/*.spec.ts' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.searched')).toBeTruthy();
    expect(screen.getByText('**/*.spec.ts')).toBeTruthy();
  });

  it('pi write:创建动词 + 行内 +N 统计,点击进共享 diff lightbox', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'write', { path: '/repo/src/new.ts', content: 'a\nb' }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.created')).toBeTruthy();
    expect(screen.getByText('new.ts')).toBeTruthy();
    expect(screen.getByText('+2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).toContain('"kind":"diff"');
    expect(document.body.textContent).toContain('"filePath":"/repo/src/new.ts"');
  });

  it('pi edit:edits[].oldText/newText 汇成编辑动词与 diff lightbox', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'edit', {
          path: '/repo/src/app.ts',
          edits: [{ oldText: 'old', newText: 'new' }],
        }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.edited')).toBeTruthy();
    expect(screen.getByText('app.ts')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).toContain('"oldString":"old"');
    expect(document.body.textContent).toContain('"newString":"new"');
  });

  it('pi edit:legacy 顶层 oldText/newText 也给出真实统计与非空 diff', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'edit', {
          path: '/repo/src/app.ts',
          oldText: 'old A\nold B',
          newText: 'new A',
        }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.verb.edited')).toBeTruthy();
    expect(screen.getByText('app.ts')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('-2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).toContain('"oldString":"old A\\nold B"');
    expect(document.body.textContent).toContain('"newString":"new A"');
    expect(document.body.textContent).not.toContain('"diffs":[]');
  });

  it('状态图标:running / done 经 aria-label 可达,缺省为 done', () => {
    const { rerender } = render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'ls' }),
        status: 'running',
      }),
    );
    expect(screen.getByLabelText('chat.agentActionRow.status.running')).toBeTruthy();
    rerender(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'ls' }),
      }),
    );
    expect(screen.getByLabelText('chat.agentActionRow.status.done')).toBeTruthy();
  });

  it('shows the unknown Pi result in the row and displays a matching result as complete', () => {
    const props = {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      message: { ...mkTool('pi-1', 'bash', { command: 'printf fixture' }), piToolResultUnconfirmed: true as const },
    };
    const { rerender } = render(createElement(AgentActionRow, props));
    expect(screen.getByRole('img', { name: 'chat.agentActionRow.status.resultUnknown' })).toBeTruthy();
    expect(screen.getByText('chat.agentActionRow.status.resultUnknown')).toBeTruthy();

    rerender(createElement(AgentActionRow, { ...props, toolResult: 'fixture result' }));
    expect(screen.getByRole('img', { name: 'chat.agentActionRow.status.done' })).toBeTruthy();
    expect(screen.queryByText('chat.agentActionRow.status.resultUnknown')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('fixture result')).toBeTruthy();
  });

  it('shows the unknown Pi result in the timeline until even an empty result arrives', () => {
    const props = {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      message: { ...mkTool('pi-1', 'bash', {}), piToolResultUnconfirmed: true as const },
      timelineState: 'empty' as const,
    };
    const { rerender } = render(createElement(AgentActionRow, props));
    const row = screen.getByRole('button');
    expect(screen.queryByRole('img')).toBeNull();
    expect(row.getAttribute('aria-description')).toBe('chat.agentActionRow.status.resultUnknown');
    expect(screen.getAllByText('chat.agentActionRow.status.resultUnknown')).toHaveLength(1);
    fireEvent.click(row);
    expect(screen.getAllByText('chat.agentActionRow.status.resultUnknown')).toHaveLength(2);
    expect(screen.queryByText('chat.agentActionRow.noContent')).toBeNull();

    rerender(createElement(AgentActionRow, { ...props, toolResult: '' }));
    expect(screen.queryByText('chat.agentActionRow.status.resultUnknown')).toBeNull();
    expect(row.getAttribute('aria-description')).toBe('chat.agentActionRow.noContent');
    expect(screen.getByText('chat.agentActionRow.noContent')).toBeTruthy();
  });

  it('就地展开区:命令原文保留,不再出现 # description 重复行', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'git status', description: '查看工作区状态' }),
        toolResult: 'clean',
      }),
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('git status')).toBeTruthy();
    expect(screen.getAllByText('查看工作区状态')).toHaveLength(1);
    expect(screen.queryByText(/^# /)).toBeNull();
  });

  it('已精简的工具结果显示释放提示与原始大小', () => {
    render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'git status' }),
        toolResult: JSON.stringify({
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: 128 * 1024,
          compactedAt: 500,
        }),
      }),
    );

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('chat.toolResultCompacted:128 KB')).toBeTruthy();
    expect(document.body.textContent).not.toContain('tool_result_compacted');
  });

  it('exposes the tool clientId as a viewport child anchor', () => {
    const { container } = render(
      createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('t1', 'Bash', { command: 'ls' }),
      }),
    );
    expect(container.querySelector('[data-message-client-id="t1"]')).toBeTruthy();
  });
});

describe('AgentActionsBlock — 状态判定与块头', () => {
  const expandBlock = () => {
    fireEvent.click(screen.getAllByRole('button')[0]);
  };

  it('streaming 中无 result 的行 running,有 result 的行 done;块头出现 spinner', () => {
    const { container } = render(
      createElement(AgentActionsBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        toolCalls: [
          mkTool('t1', 'Bash', { command: 'ls' }),
          mkTool('t2', 'Bash', { command: 'pwd' }),
        ],
        resultMap: new Map([['t1', 'ok']]),
        settledIds: new Set<string>(),
        isSessionStreaming: true,
      }),
    );
    expect(container.querySelector('.animate-spinner')).toBeTruthy();
    expandBlock();
    expect(screen.getAllByLabelText('chat.agentActionRow.status.done')).toHaveLength(1);
    expect(screen.getAllByLabelText('chat.agentActionRow.status.running')).toHaveLength(1);
  });

  it('settledIds(被隐藏的 orca 空结果)按 done 渲染,不出现永久 spinner', () => {
    const { container } = render(
      createElement(AgentActionsBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        toolCalls: [mkTool('t1', 'mcp__orca_worker_bridge__send_to_lead', { message: 'hi' })],
        resultMap: new Map(),
        settledIds: new Set(['t1']),
        isSessionStreaming: true,
      }),
    );
    expect(container.querySelector('.animate-spinner')).toBeNull();
    expandBlock();
    expect(screen.getByLabelText('chat.agentActionRow.status.done')).toBeTruthy();
  });

  it('非 streaming(历史 / 中断会话)一律 done,即便没有 result', () => {
    const { container } = render(
      createElement(AgentActionsBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        toolCalls: [mkTool('t1', 'Bash', { command: 'ls' })],
        resultMap: new Map(),
      }),
    );
    expect(container.querySelector('.animate-spinner')).toBeNull();
    expandBlock();
    expect(screen.getByLabelText('chat.agentActionRow.status.done')).toBeTruthy();
  });

  it('formats collab:* control calls without exposing raw JSON or thread UUIDs and collapses consecutive collab:wait rows', () => {
    const uuid1 = '019d8f44-1111-7222-8333-444444444444';
    const uuid2 = '019d8f44-2222-7222-8333-444444444444';

    render(
      createElement(AgentActionRow, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('w1', 'collab:wait', {
          senderThreadId: uuid1,
          receiverThreadIds: [],
          targets: ['scout', 'reviewer'],
          targetCount: 2,
        }),
        toolResult: 'completed',
      }),
    );
    expect(screen.getByText('chat.agentActionRow.collab.wait')).toBeTruthy();
    expect(screen.getByText('scout, reviewer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).not.toContain('senderThreadId');
    expect(document.body.textContent).not.toContain(uuid1);
    expect(screen.getByText('chat.agentActionRow.collab.targets')).toBeTruthy();
    expect(screen.getByText('chat.agentActionRow.status.done')).toBeTruthy();
    cleanup();

    render(
      createElement(AgentActionRow, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('w-legacy', 'collab:wait', {
          senderThreadId: uuid1,
          receiverThreadIds: [uuid1, uuid2],
        }),
        toolResult: `${uuid1}: done`,
      }),
    );
    expect(screen.getByText('chat.agentActionRow.collab.waitCount:2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).not.toContain(uuid1);
    expect(document.body.textContent).not.toContain(uuid2);
    expect(screen.getByText('chat.agentActionRow.collab.targetCount:2')).toBeTruthy();
    cleanup();

    render(
      createElement(AgentActionRow, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        message: mkTool('send-1', 'collab:sendInput', {
          senderThreadId: uuid1,
          receiverThreadIds: [uuid2],
          targets: ['scout'],
          prompt: 'Check the failing test',
        }),
      }),
    );
    expect(screen.getByText('chat.agentActionRow.collab.sendInput')).toBeTruthy();
    expect(screen.getByText('scout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).not.toContain('senderThreadId');
    expect(document.body.textContent).not.toContain(uuid2);
    expect(screen.getByText(/chat\.agentActionRow\.collab\.prompt/)).toBeTruthy();
    cleanup();

    const { container } = render(
      createElement(AgentActionsBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        toolCalls: [
          mkTool('wait-1', 'collab:wait', { targets: ['scout'], targetCount: 1 }),
          mkTool('wait-2', 'collab:wait', { targets: ['scout'], targetCount: 1 }),
          mkTool('wait-3', 'collab:wait', { targets: ['scout'], targetCount: 1 }),
        ],
        resultMap: new Map([
          ['wait-1', ''],
          ['wait-2', ''],
        ]),
        settledIds: new Set(['wait-1', 'wait-2']),
        isSessionStreaming: true,
      }),
    );
    expandBlock();
    expect(screen.getAllByText('chat.agentActionRow.collab.wait')).toHaveLength(1);
    expect(container.querySelector('[data-agent-action-repeat-count="3"]')?.textContent).toBe('×3');
    expect(screen.getByLabelText('chat.agentActionRow.status.running')).toBeTruthy();
    cleanup();

    const distinct = render(
      createElement(AgentActionsBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        toolCalls: [
          mkTool('wait-scout', 'collab:wait', { targets: ['scout'], targetCount: 1 }),
          mkTool('wait-reviewer', 'collab:wait', { targets: ['reviewer'], targetCount: 1 }),
        ],
        resultMap: new Map([
          ['wait-scout', 'scout: completed'],
          ['wait-reviewer', 'reviewer: completed'],
        ]),
        isSessionStreaming: false,
      }),
    );
    expandBlock();
    expect(screen.getAllByText('chat.agentActionRow.collab.wait')).toHaveLength(2);
    expect(screen.getByText('scout')).toBeTruthy();
    expect(screen.getByText('reviewer')).toBeTruthy();
    expect(distinct.container.querySelector('[data-agent-action-repeat-count]')).toBeNull();
  });
});

it.each(['local', 'device'] as const)('retries image delivery through the %s task route without sending a model message', async (kind) => {
  const retry = vi.fn(async () => {});
  const invoke = vi.fn(async () => {});
  const previous = window.electronAPI;
  window.electronAPI = { maker: { input: { retryImageDelivery: retry } }, deviceLink: { invoke } } as never;
  try {
    render(createElement(ChatSessionFileProvider, { value: {
      sessionId: 'task', workingDir: '/task', origin: kind === 'device' ? { kind, deviceId: 'task-host' } : { kind },
    }, children: createElement(AgentActionRow, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      message: mkTool('image', 'imagegen', {}),
      toolResult: JSON.stringify({ kind: 'generation', native_image_delivery: { id: 'a'.repeat(64), state: 'failed' } }),
    }) }));
    expect(screen.getByRole('status').textContent).toBe('Image delivery failed. Retry transferring the existing image.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry delivery' })); });
    if (kind === 'device') {
      expect(invoke).toHaveBeenCalledWith('task-host', 'maker:images:retry', ['task', 'a'.repeat(64)]);
      expect(retry).not.toHaveBeenCalled();
    } else {
      expect(retry).toHaveBeenCalledWith('task', 'a'.repeat(64));
      expect(invoke).not.toHaveBeenCalled();
    }
  } finally { window.electronAPI = previous; }
});
