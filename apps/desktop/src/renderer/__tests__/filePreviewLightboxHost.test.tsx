// @vitest-environment jsdom
/**
 * issue #12851 — 文件预览浮层在工具行被重建后仍然留着,并且在 Agent 改动正在看的
 * 文件时给出「文件已变更」提示。
 *
 * 四类用户可观察的行为:
 *   1. 打开文稿预览的那一行工具被卸载(运行中实时预览区收起 / 「最近 5 条」把旧行挤出 /
 *      work group 换 key 重挂)后,文稿预览浮层仍在 —— 修复前预览挂在那一行的局部
 *      state 上,行没了浮层跟着没了,用户并没有点关闭。
 *   2. 同理,打开文件改动 diff 的那一行被卸载后,diff 浮层仍在。
 *   3. 预览期间 Agent 改完了正在看的文件 → 浮层右上角出现「文件已变更」,
 *      点一下才重新读内容(不自动替换用户正在读的内容)。
 *   4. 远程会话里点「文件已变更」但只取回历史副本(stale)时,提示不能被这次刷新
 *      吃掉 —— 用户还得能再点一次。
 *   5. 刷新在途时又来一次编辑 → 这次刷新取回的是上一个版本,提示不能被清掉。
 *
 * 走的都是生产入口:真实的 AgentActionRow(点文件 chip)、真实的 FilePreviewLightboxHost、
 * 真实的 TextLightbox / ToolPayloadLightbox。CodeMirror / Markdown 渲染引擎是 jsdom 里
 * 跑不动的外部依赖,按仓库既有做法替换成只渲染内容的桩。
 *
 * 测试价值
 * - 生产入口与可观察结果:真实 AgentActionRow 的文件 chip 点击 → 真实
 *   FilePreviewLightboxHost → 真实 TextLightbox / ToolPayloadLightbox。用户可观察到的是:
 *   打开预览的那一行被卸载后浮层是否还在、浮层右上角有没有「文件已变更」、点一下内容
 *   是否换成最新的、刷新没拿到最新内容时提示还在不在。
 * - Bug／规则依据:issue #12851(工具行被重建时,用户没点关闭,预览浮层凭空消失);
 *   PR review 的四条意见(编辑还没执行完就提示「文件已变更」、远程文件刷新后仍是旧副本、
 *   刷新只拿到历史副本或直接失败时提示被清掉、刷新在途时又来一次编辑却被清掉)。
 * - 现有覆盖缺口:agentActionRowRendering.test.ts 把 TextLightbox 整个 mock 成 null、
 *   并把 shouldOpenTextLightbox 短路成 false,永远打不开预览;workGroupBlockLivePreview
 *   只断言实时预览区的行数裁剪,没有跨行卸载后浮层存活的断言;没有用例覆盖远程预览
 *   刷新失败 / 只拿到历史副本时的提示去留,也没有用例覆盖刷新在途时又来一次编辑。
 * - 最小失败输入:一个已打开文稿预览(或 diff 预览)的工具行被卸载(实时预览区收起 /
 *   「最近 5 条」把旧行挤出 / work group 换 key);预览期间新增一条 Edit 该文件的
 *   tool_use 消息(编辑进行中)与它的 tool_result(编辑完成);远程会话里点一次
 *   「文件已变更」而取回只返回历史副本;远程会话里点一次「文件已变更」、副本读取挂在
 *   半路时又来一次 Edit 完成。
 * - tier:unit(jsdom + testing-library,走真实组件入口;CodeMirror / Markdown 渲染引擎
 *   按仓库既有做法换成桩)。另开一个文件而不是并入 agentActionRowRendering.test.ts,
 *   是因为那个文件把预览整族 mock 掉了,合进去就再也测不到真实浮层。
 * - 实测耗时:单文件 vitest run 用时 612ms(用例 526ms + 126ms)。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { readAcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { TextLightbox } from '@/components/chat/TextLightbox';
import { FilePreviewLightboxProvider } from '@/components/chat/FilePreviewLightboxHost';
import { i18n } from '@/i18n';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';

const scrollToLine = vi.hoisted(() => vi.fn());

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn() } }));
vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    PlaintextEditor: forwardRef(({ initialValue }: { initialValue: string }, ref) => {
      useImperativeHandle(ref, () => ({ scrollToLine, search: { clear: vi.fn() } }));
      return <pre>{initialValue}</pre>;
    }),
  };
});
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => <div /> }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [] }));
vi.mock('@/components/chat/useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({
    menu: null,
    onContextMenu: () => {},
    onActivate: (_event: unknown, openDefault: () => void) => openDefault(),
    openAt: vi.fn(),
  }),
}));

const SESSION_ID = 'preview-session';
const WORKDIR = '/repo';
const FILE_PATH = '/repo/notes.txt';

const mkTool = (id: string, toolName: string, toolInput: unknown): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

const readMessage = mkTool('tool-read', 'Read', { file_path: FILE_PATH });

const fileChangeMessage = mkTool('tool-change', 'file_change', {
  changes: [
    {
      path: FILE_PATH,
      kind: { type: 'update' },
      diff: '--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new',
    },
  ],
});

// 会话 store 里新增的编辑消息(与上面渲染用的行消息是两回事)。
const editMessage = mkTool('tool-edit', 'Edit', { file_path: FILE_PATH });

// 编辑执行完成的结果行:Claude / PI 都在工具执行结束时才发它,这时文件才真的写完。
const editResult: ChatMessage = {
  clientId: 'tool-edit-result',
  role: 'tool_result',
  content: '',
  toolUseId: editMessage.toolUseId,
  toolName: 'Edit',
};

// 第二次编辑(刷新在途时到达的那次)。
const editMessage2 = mkTool('tool-edit-2', 'Edit', { file_path: FILE_PATH });

const editResult2: ChatMessage = {
  clientId: 'tool-edit-2-result',
  role: 'tool_result',
  content: '',
  toolUseId: editMessage2.toolUseId,
  toolName: 'Edit',
};

let sessionMessages: ChatMessage[] = [];
let notifyStore: (() => void) | null = null;
const readTextFilePreview = vi.fn();
const chatFetch = vi.fn();
const readCached = vi.fn();

function Harness({ message, result }: { message?: ChatMessage; result?: string }) {
  return (
    <ChatSessionFileProvider
      value={{ sessionId: SESSION_ID, workingDir: WORKDIR, origin: LOCAL_FILE_ORIGIN }}
    >
      <FilePreviewLightboxProvider>
        {message ? (
          <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={message} toolResult={result} />
        ) : null}
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
}

/** 远程会话:文稿预览的取回走 chatFetch + readCached。 */
function RemoteHarness({ message, result }: { message?: ChatMessage; result?: string }) {
  return (
    <ChatSessionFileProvider
      value={{
        sessionId: SESSION_ID,
        workingDir: WORKDIR,
        origin: { kind: 'device', deviceId: 'device-1' },
      }}
    >
      <FilePreviewLightboxProvider>
        {message ? (
          <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={message} toolResult={result} />
        ) : null}
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
}

beforeEach(() => {
  sessionMessages = [];
  notifyStore = null;
  scrollToLine.mockClear();
  readTextFilePreview.mockReset();
  readTextFilePreview.mockResolvedValue({ success: true, data: 'v1', size: 2 });
  chatFetch.mockReset();
  chatFetch.mockResolvedValue({
    ok: true,
    cachePath: '/tmp/cindy-cache/notes.txt',
    size: 2,
    stale: false,
  });
  readCached.mockReset();
  readCached.mockResolvedValue({ ok: true, kind: 'text', content: 'v1' });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview,
      fileBrowser: { chatFetch, readCached, onTransferProgress: () => () => {} },
    },
  });
  const original = makerChatStore.getSnapshot(SESSION_ID);
  vi.spyOn(makerChatStore, 'getSnapshot').mockImplementation(
    () => ({ ...original, messages: sessionMessages }) as typeof original,
  );
  vi.spyOn(makerChatStore, 'subscribe').mockImplementation((_sessionId, cb) => {
    notifyStore = cb;
    return () => {
      notifyStore = null;
    };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// #15873: ACP rows render the chip from a descriptor, so click and keyboard
// activation must use that same structured target, including after input hydration.
it.each(['click', 'Enter', ' '])('opens the structured ACP read target via %s', async key => {
  const row = { ...mkTool('opaque', 'File ../../wrong.txt', {}), acp: { kind: 'read', path: 'notes.txt' } };
  render(<Harness message={row} />);
  const button = screen.getByRole('button');
  if (key === 'click') fireEvent.click(button);
  else fireEvent.keyDown(button, { key });
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());
  expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: FILE_PATH });
});

it.each(['notes.txt', 'notes.txt ', ' notes.txt'])('reads the literal ACP filename "%s"', async name => {
  const files = new Map([['/repo/notes.txt', 'plain'], ['/repo/notes.txt ', 'trailing'], ['/repo/ notes.txt', 'leading']]);
  readTextFilePreview.mockImplementation(async ({ filePath }) => ({ success: true, data: files.get(filePath), size: 8 }));
  const acp = readAcpToolPresentation({ acpKind: 'read', acpLocations: [{ path: '  ' }, { path: name }] });
  render(<Harness message={{ ...mkTool('literal', 'Open file', { path: 'other.txt' }), acp }} />);
  fireEvent.click(screen.getByRole('button'));
  const target = '/repo/' + name;
  await waitFor(() => expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: target }));
  expect(await screen.findByText(files.get(target)!)).toBeTruthy();
});

it.each([Harness, RemoteHarness])('opens ACP directory output independently of path preview', async View => {
  const user = userEvent.setup();
  const row = { ...mkTool('read-target', 'Inspect', {}), acp: { kind: 'read' } };
  const result = 'Directory contents: component.ts';
  const view = render(<View message={row} result={result} />);
  const primary = screen.getByRole('button');
  await user.click(primary);
  expect(screen.getByText(result)).toBeTruthy();
  view.rerender(<View message={{ ...row, toolInput: { path: '/repo/src' } }} result={result} />);
  const toggle = screen.getByRole('button', { name: i18n.t('bots.collab.collapseResult') });
  await user.click(toggle);
  expect(screen.queryByText(result)).toBeNull();
  toggle.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByText(result)).toBeTruthy();
  await user.keyboard(' ');
  expect(screen.queryByText(result)).toBeNull();
  expect(readTextFilePreview).not.toHaveBeenCalled();
  expect(chatFetch).not.toHaveBeenCalled();
  view.rerender(<View message={{ ...row, toolInput: { path: '/repo/Makefile' } }} result="file contents" />);
  await user.click(toggle);
  await user.click(primary);
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());
  if (View === Harness) expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: '/repo/Makefile' });
  else expect(chatFetch).toHaveBeenCalled();
});

// #15873: the keyed row keeps local disclosure state across a late tool update.
it.each(['click', 'Enter', ' '])('collapses details before opening the late ACP target via %s', async key => {
  const row = { ...mkTool('same-id', 'File ../../wrong.txt', {}), acp: { kind: 'read' } };
  const view = render(<Harness message={row} />);
  const button = screen.getByRole('button');
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  view.rerender(<Harness message={{ ...row, acp: { kind: 'read', path: FILE_PATH } }} />);
  const activate = () => key === 'click' ? fireEvent.click(button) : fireEvent.keyDown(button, { key });
  activate();
  expect(button.getAttribute('aria-expanded')).not.toBe('true');
  expect(readTextFilePreview).not.toHaveBeenCalled();
  activate();
  await waitFor(() => expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: FILE_PATH }));
});

it('uses the hydrated ACP target when the preview had no path', async () => {
  const row = { ...mkTool('compact', 'File ../../wrong.txt', {}), acp: { kind: 'read' } };
  vi.spyOn(makerChatStore, 'hasCompactedToolPayload').mockReturnValue(true);
  vi.spyOn(makerChatStore, 'hydrateCompactedMessage').mockResolvedValue({
    toolUse: { ...row, toolInput: { AbsolutePath: FILE_PATH } },
  });
  render(<Harness message={row} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());
  expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: FILE_PATH });
});

it.each([
  { ...mkTool('missing', 'File ../../wrong.txt', {}), acp: { kind: 'read' } },
  mkTool('dir', 'ls', { path: '/repo' }),
  { ...mkTool('mcp', 'File ../../wrong.txt', { path: FILE_PATH }), mcpToolName: 'mcp:cindy:lookup' },
])('keeps $clientId inline without opening a document', row => {
  render(<Harness message={row} />);
  const button = screen.getByRole('button');
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(readTextFilePreview).not.toHaveBeenCalled();
});

it('keeps the file preview open after the tool row that opened it is gone', async () => {
  const view = render(<Harness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(document.querySelector('[data-text-lightbox-overlay]')).toBeTruthy());

  // 那一行被重建(实时预览区收起 / 最近 5 条挤出 / work group 换 key)后浮层必须留着。
  view.rerender(<Harness />);
  expect(document.querySelector('[data-text-lightbox-overlay]')).toBeTruthy();
  expect(screen.getByText('v1')).toBeTruthy();
});

it.each([undefined, { kind: 'edit', path: FILE_PATH }])('keeps the file diff preview open after the tool row is gone (ACP %j)', async acp => {
  const view = render(<Harness message={{ ...fileChangeMessage, acp }} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() =>
    expect(document.querySelector('[data-tool-payload-lightbox-overlay]')).toBeTruthy(),
  );

  view.rerender(<Harness />);
  expect(document.querySelector('[data-tool-payload-lightbox-overlay]')).toBeTruthy();
});

it('flags the preview as changed only after the edit finishes, and refreshes on click', async () => {
  render(<Harness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(document.querySelector('[data-text-lightbox-overlay]')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();

  // 编辑发起但还没执行完:文件没写,不能提示「文件已变更」——否则用户点一下读到旧内容,
  // 提示又消失,后面真正写完了也不会再提示。
  sessionMessages = [editMessage];
  act(() => notifyStore?.());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();

  // 编辑执行完:文件真的改了,这时才提示。
  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());
  // 只提示,不自动换内容。
  expect(screen.getByText('v1')).toBeTruthy();

  readTextFilePreview.mockResolvedValue({ success: true, data: 'v2', size: 2 });
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();
});

it('flags the preview when an edit that was already running finishes', async () => {
  // 用户在编辑执行期间打开预览:编辑调用已经在会话里,只有执行结果还没到。
  sessionMessages = [editMessage];
  render(<Harness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(document.querySelector('[data-text-lightbox-overlay]')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());
});

it('keeps the changed prompt when the remote refetch only reaches a cached copy', async () => {
  // 远端不可达:只拿到历史副本。这次刷新不算成功 —— 提示留着,用户还能再点一次。
  chatFetch.mockResolvedValue({
    ok: true,
    cachePath: '/tmp/cindy-cache/notes.txt',
    size: 2,
    stale: true,
  });
  render(<RemoteHarness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(document.querySelector('[data-text-lightbox-overlay]')).toBeTruthy());

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));

  expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy();
  // 头部标出「历史副本」(和文件大小排在同一行)。
  expect(document.querySelector('[data-text-lightbox-overlay]')?.textContent).toContain(
    i18n.t('chat.remoteFile.staleBadge'),
  );
});

it('keeps the changed prompt when a new edit lands while the refresh is in flight', async () => {
  // 刷新在途时又来一次编辑:这次刷新取到的是上一个版本(内容 B),面板里显示的仍是 B,
  // 版本 C 还没取回来 —— 提示必须留着,用户能再点一次。
  let readCount = 0;
  let releaseRead: (() => void) | null = null;
  readCached.mockImplementation(async () => {
    readCount += 1;
    if (readCount === 1) return { ok: true, kind: 'text', content: 'v1' };
    if (readCount === 2) {
      // 第二次取回(刷新)挂在半路:模拟「副本已取回、还在读」的那段窗口。
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return { ok: true, kind: 'text', content: 'v2' };
    }
    return { ok: true, kind: 'text', content: 'v3' };
  });

  render(<RemoteHarness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());

  // 第一次编辑完成 → 提示出现。
  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  // 用户点提示 → 刷新开始,副本读取挂在半路。
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(readCount).toBe(2));

  // 刷新在途:Agent 又改了同一个文件(版本 C 落地)。
  sessionMessages = [editMessage, editResult, editMessage2, editResult2];
  act(() => notifyStore?.());

  // 这次刷新读回来的内容成功落地(版本 B)。
  await act(async () => {
    releaseRead?.();
  });
  await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());

  // 面板里是版本 B,版本 C 的提示不能被这次刷新清掉。
  expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy();

  // 再点一次 → 取到版本 C,这次没有新变化,提示才收掉。
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText('v3')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();
});

// PR #15715: the existing host tests cover plain text without a line target.
// With a CSV line target the editor must be present before it can navigate.
it('opens a CSV citation at the requested source line', async () => {
  const csv = 'name,count\nfirst,1\nsecond,2';
  readTextFilePreview.mockResolvedValue({ success: true, data: csv, size: csv.length });
  render(<TextLightbox filePath="/repo/report.csv" initialLine={3} onClose={vi.fn()} />);
  await waitFor(() => expect(scrollToLine).toHaveBeenCalledWith(3));
  expect(screen.queryByRole('table')).toBeNull();

  const tableLabel = i18n.t('ccAgent.workdirBrowse.fileBody.spreadsheet.tableView');
  fireEvent.click(screen.getByRole('radio', { name: tableLabel }));
  expect(screen.getByRole('table')).toBeTruthy();
});
