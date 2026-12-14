// @vitest-environment jsdom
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
import type { FileDiff, ReviewScope } from '@/lib/gitReview.types';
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

const editMessage = mkTool('tool-edit', 'Edit', { file_path: FILE_PATH });

const editResult: ChatMessage = {
  clientId: 'tool-edit-result',
  role: 'tool_result',
  content: '',
  toolUseId: editMessage.toolUseId,
  toolName: 'Edit',
};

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
const gitFileDiff = vi.fn();

function makeScope(repoRoot: string | null = WORKDIR, disabledReason: ReviewScope['disabledReason'] = null): ReviewScope {
  return {
    sessionId: SESSION_ID,
    workdir: WORKDIR,
    worktreePath: null,
    workingDir: WORKDIR,
    repoRoot,
    branch: 'main',
    headOid: 'abc1234',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
    disabledReason,
    disabledMessage: null,
    resolutionChain: [],
  };
}

function makeFileDiff(
  source: 'unstaged' | 'staged',
  oldLine: string,
  newLine: string,
  path = 'notes.txt',
): FileDiff {
  return {
    id: `${source}:${path}`,
    source,
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 32,
    additions: 1,
    deletions: 1,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: '100644', new: '100644' },
    index: { oldOid: '1111111', newOid: '2222222' },
    rawHeader: `diff --git a/${path} b/${path}`,
    rawPatch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${oldLine}\n+${newLine}`,
    hunks: [
      {
        index: 0,
        header: '@@ -1,1 +1,1 @@',
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        section: '',
        lines: [
          {
            index: 0,
            type: 'delete',
            content: oldLine,
            raw: `-${oldLine}`,
            oldLineNumber: 1,
            newLineNumber: null,
            originalLineNumber: 1,
            selectable: true,
            noTrailingNewLine: false,
          },
          {
            index: 1,
            type: 'add',
            content: newLine,
            raw: `+${newLine}`,
            oldLineNumber: null,
            newLineNumber: 1,
            originalLineNumber: 1,
            selectable: true,
            noTrailingNewLine: false,
          },
        ],
        selectableLines: [0, 1],
        raw: `-${oldLine}\n+${newLine}`,
      },
    ],
    error: null,
  };
}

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
  gitFileDiff.mockReset();
  gitFileDiff.mockResolvedValue({ scope: makeScope(), diff: null });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview,
      fileBrowser: { chatFetch, readCached, onTransferProgress: () => () => {} },
      gitReview: { fileDiff: gitFileDiff },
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

  sessionMessages = [editMessage];
  act(() => notifyStore?.());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());
  expect(screen.getByText('v1')).toBeTruthy();

  readTextFilePreview.mockResolvedValue({ success: true, data: 'v2', size: 2 });
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();
});

it('flags the preview when an edit that was already running finishes', async () => {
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
  expect(document.querySelector('[data-text-lightbox-overlay]')?.textContent).toContain(
    i18n.t('chat.remoteFile.staleBadge'),
  );
});

it('keeps the changed prompt when a new edit lands while the refresh is in flight', async () => {
  let readCount = 0;
  let releaseRead: (() => void) | null = null;
  readCached.mockImplementation(async () => {
    readCount += 1;
    if (readCount === 1) return { ok: true, kind: 'text', content: 'v1' };
    if (readCount === 2) {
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

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(readCount).toBe(2));

  sessionMessages = [editMessage, editResult, editMessage2, editResult2];
  act(() => notifyStore?.());

  await act(async () => {
    releaseRead?.();
  });
  await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());

  expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy();

  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText('v3')).toBeTruthy());
  expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull();
});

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

it('shows Current file / Git Diff toggle for a modified local repo file, switches views, and refreshes diff on change', async () => {
  const unstagedDiff = makeFileDiff('unstaged', 'before edit', 'after edit');
  gitFileDiff.mockImplementation(async ({ source }: { source: string }) => ({
    scope: makeScope(),
    diff: source === 'unstaged' ? unstagedDiff : null,
  }));

  render(<Harness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());

  const gitDiffTab = await screen.findByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') });
  const currentFileTab = screen.getByRole('radio', { name: i18n.t('chat.textLightbox.currentFile') });
  expect(currentFileTab.getAttribute('aria-checked')).toBe('true');
  expect(gitFileDiff).toHaveBeenCalledWith({
    sessionId: SESSION_ID,
    source: 'unstaged',
    path: 'notes.txt',
  });
  expect(gitFileDiff).toHaveBeenCalledWith({
    sessionId: SESSION_ID,
    source: 'staged',
    path: 'notes.txt',
  });

  fireEvent.click(gitDiffTab);
  const diffContainer = document.querySelector('[data-text-lightbox-git-diff="unstaged"]');
  expect(diffContainer).toBeTruthy();
  expect(diffContainer?.textContent).toContain('before edit');
  expect(diffContainer?.textContent).toContain('after edit');
  expect(screen.queryByRole('radio', { name: i18n.t('rightSidebar.review.source.staged') })).toBeNull();

  fireEvent.click(currentFileTab);
  expect(document.querySelector('[data-text-lightbox-git-diff]')).toBeNull();
  expect(screen.getByText('v1')).toBeTruthy();

  fireEvent.click(gitDiffTab);
  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  readTextFilePreview.mockResolvedValue({ success: true, data: 'v2 clean', size: 8 });
  gitFileDiff.mockResolvedValue({ scope: makeScope(), diff: null });
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText('v2 clean')).toBeTruthy());
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
});

it('switches between Unstaged and Staged diffs when both exist and omits Git Diff on remote previews', async () => {
  const unstagedDiff = makeFileDiff('unstaged', 'staged line', 'unstaged line');
  const stagedDiff = makeFileDiff('staged', 'head line', 'staged line');
  gitFileDiff.mockImplementation(async ({ source }: { source: string }) => ({
    scope: makeScope(),
    diff: source === 'unstaged' ? unstagedDiff : stagedDiff,
  }));

  const localView = render(<Harness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(await screen.findByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') }));
  expect(document.querySelector('[data-text-lightbox-git-diff="unstaged"]')?.textContent).toContain(
    'unstaged line',
  );

  fireEvent.click(screen.getByRole('radio', { name: i18n.t('rightSidebar.review.source.staged') }));
  expect(document.querySelector('[data-text-lightbox-git-diff="staged"]')?.textContent).toContain(
    'head line',
  );
  localView.unmount();

  gitFileDiff.mockClear();
  render(<RemoteHarness message={readMessage} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByText('v1')).toBeTruthy());
  expect(gitFileDiff).not.toHaveBeenCalled();
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
});
