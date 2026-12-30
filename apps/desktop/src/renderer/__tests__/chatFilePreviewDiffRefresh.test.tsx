// @vitest-environment jsdom
import { act, cleanup, fireEvent, isInaccessible, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FilePreviewLightboxProvider } from '@/components/chat/FilePreviewLightboxHost';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { i18n } from '@/i18n';
import type { ReviewFileDiffData } from '@/lib/gitReview.types';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { makerChatStore } from '@/lib/makerChatStore';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { parseGitDiff } from '../../main/git-review/diffParser';

const scrollToLine = vi.hoisted(() => vi.fn());

vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    PlaintextEditor: forwardRef(({ initialValue }: { initialValue: string }, ref) => {
      useImperativeHandle(ref, () => ({ scrollToLine, search: { clear: vi.fn() } }));
      return <pre>{initialValue}</pre>;
    }),
  };
});

const sessionId = 'chat-diff-refresh';
const workingDir = '/preview-repo';
const filename = 'qa-preview.txt';
const path = `${workingDir}/${filename}`;
const changedLabel = () => i18n.t('chat.filePreview.changed');
const loadingLabel = () => i18n.t('rightSidebar.review.loadingTitle');
const originalLabel = () => i18n.t('chat.ghostHook.viewOriginal');
const versions = ['first version', 'second version', 'third version'] as const;

function textIsVisible(text: string) {
  return screen.queryAllByText(text).some(element => !isInaccessible(element));
}

afterEach(() => {
  cleanup();
  makerChatStore.purgeSession(sessionId);
  vi.unstubAllGlobals();
  _clearSmartResolveCache();
  scrollToLine.mockClear();
});

function mockLocalFile() {
  let current: string = versions[0];
  let pendingDiff: Promise<void> | undefined;
  const scope: ReviewFileDiffData['scope'] = {
    sessionId, vcs: 'git', workingDir, workdir: workingDir, worktreePath: workingDir,
    repoRoot: workingDir, branch: 'main', headOid: 'tracked-base', isDetached: false,
    isUnborn: false, source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false }, disabledReason: null,
    disabledMessage: null, resolutionChain: [],
  };
  const fileDiff = vi.fn(async (request: Parameters<typeof window.electronAPI.gitReview.fileDiff>[0]) => {
    const diff = request.source === 'unstaged' && request.sessionId === sessionId && request.path === filename
      ? parseGitDiff(`@@ -1 +1,2 @@\n tracked base\n+${current}\n`, { source: 'unstaged', pathHint: filename })
      : null;
    await pendingDiff;
    return { scope, diff };
  });
  const resolve = (href: string, cwd: string) => cwd === workingDir && href === path
    ? { status: 'unique', kind: 'file', candidates: [path] }
    : { status: 'none', candidates: [] };
  const readTextFilePreview = vi.fn(async ({ filePath }: { filePath: string }) => {
    if (filePath !== path) throw new Error(`Unexpected preview path ${filePath}`);
    const data = `tracked base\n${current}\n`;
    return { success: true, data, size: data.length };
  });
  vi.stubGlobal('electronAPI', {
    resolvePath: async ({ href, workingDir: cwd }: { href: string; workingDir: string }) => resolve(href, cwd),
    resolvePathBatch: async ({ hrefs, workingDir: cwd }: { hrefs: string[]; workingDir: string }) =>
      Object.fromEntries(hrefs.map(href => [href, resolve(href, cwd)])),
    readTextFilePreview,
    fileBrowser: {
      stat: async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
        if (workdir !== workingDir) throw new Error(`Unexpected workdir ${workdir}`);
        if (relPath === '') return { type: 'directory', resolvedPath: workingDir };
        if (relPath === filename) return { type: 'file' };
        throw new Error(`Unexpected relative path ${relPath}`);
      },
    },
    gitReview: { fileDiff },
  });
  return {
    fileDiff,
    readTextFilePreview,
    scope,
    write(version: string) { current = version; },
    holdDiff() {
      const { promise, resolve } = Promise.withResolvers<void>();
      pendingDiff = promise;
      return () => {
        pendingDiff = undefined;
        resolve();
      };
    },
  };
}

async function renderTask(entry: 'reply link' | 'inline code' | 'file operation', line?: number) {
  render(
    <ChatSessionFileProvider value={{ sessionId, workingDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
      <FilePreviewLightboxProvider>
        {entry !== 'file operation' ? (
          <MarkdownRenderer
            content={entry === 'inline code' ? `\`${path}\`` : `[${filename}](file://${path}${line ? `#L${line}` : ''})`}
            currentSessionId={sessionId}
            workingDir={workingDir}
          />
        ) : (
          <AgentActionRow
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={{
              clientId: 'read', role: 'tool_use', content: '', toolUseId: 'read',
              toolName: 'Read', toolInput: { file_path: path },
            }}
          />
        )}
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>,
  );
  const trigger = entry === 'reply link'
    ? screen.getByRole('link', { name: filename })
    : await screen.findByRole('button', { name: name => name.includes(filename) });
  await act(async () => { fireEvent.click(trigger); });
}

function emitEdit(toolUseId: string, phase: 'start' | 'finish') {
  if (phase === 'start') {
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId, type: 'tool_use', persistId: toolUseId,
      data: { toolUseId, toolName: 'Edit', input: { file_path: path } },
    });
  } else {
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId, type: 'tool_result_full', persistId: `${toolUseId}-result`,
      data: { toolUseId, isError: false }, resolvedContent: 'File updated',
    });
  }
}

it.each(['reply link', 'inline code', 'file operation'] as const)('refreshes the second and third diff from a %s without silently showing the old diff', async entry => {
  const file = mockLocalFile();
  await renderTask(entry);
  await screen.findByText(`tracked base\n${versions[0]}`, { normalizer: text => text.trim() });
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText(versions[0]);
  expect(screen.getByRole('button', { name: originalLabel() })).toBeTruthy();

  let previous: string = versions[0];
  for (const version of versions.slice(1)) {
    const edit = `edit-${version}`;
    act(() => emitEdit(edit, 'start'));
    expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
    file.write(version);
    await act(async () => emitEdit(edit, 'finish'));

    const refresh = screen.queryByRole('button', { name: changedLabel() });
    expect(refresh, `After the edit to ${version}, the ${entry} has no file-changed button ` +
      `(old diff visible: ${textIsVisible(previous)}, loading notice visible: ${textIsVisible(loadingLabel())})`).toBeTruthy();

    const release = file.holdDiff();
    const priorReadCount = file.fileDiff.mock.calls.length;
    const checkPending = () => {
      expect(screen.getByRole('button', { name: originalLabel() })).toBeTruthy();
      if (textIsVisible(previous)) {
        expect(Boolean(screen.queryByRole('button', { name: changedLabel() })) || textIsVisible(loadingLabel()),
          `The old diff (${previous}) is visible without a changed or loading notice`).toBeTruthy();
      }
      expect(textIsVisible(version)).toBe(false);
    };
    try {
      fireEvent.click(refresh!);
      checkPending();
      await waitFor(() => expect(file.fileDiff.mock.calls.length).toBeGreaterThan(priorReadCount));
      checkPending();
    } finally {
      await act(async () => release());
    }

    await screen.findByText(version);
    expect(textIsVisible(version)).toBe(true);
    expect(screen.getByRole('button', { name: originalLabel() })).toBeTruthy();
    expect(textIsVisible(previous)).toBe(false);
    expect(textIsVisible(loadingLabel())).toBe(false);
    expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
    expect(file.fileDiff.mock.calls.slice(priorReadCount).map(([request]) => request.source)).toEqual(['unstaged', 'staged']);
    previous = version;
  }
});

it('keeps the child task file context when a reply link opens the shared document preview', async () => {
  const parentSession = 'parent-diff-refresh';
  const childSession = 'child-diff-refresh';
  const parentDir = '/parent-repo';
  const childDir = '/child-repo';
  const childFile = `${childDir}/child.txt`;
  const scope: ReviewFileDiffData['scope'] = {
    sessionId: childSession, vcs: 'git', workingDir: childDir, workdir: childDir, worktreePath: childDir,
    repoRoot: childDir, branch: 'main', headOid: 'tracked-base', isDetached: false,
    isUnborn: false, source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false }, disabledReason: null,
    disabledMessage: null, resolutionChain: [],
  };
  const fileDiff = vi.fn(async (request: Parameters<typeof window.electronAPI.gitReview.fileDiff>[0]) => {
    const diff = request.source === 'unstaged' && request.sessionId === childSession && request.path === 'child.txt'
      ? parseGitDiff('@@ -1 +1,2 @@\n base\n+child edit\n', { source: 'unstaged', pathHint: 'child.txt' })
      : null;
    return { scope, diff };
  });
  vi.stubGlobal('electronAPI', {
    resolvePath: async ({ href, workingDir: cwd }: { href: string; workingDir: string }) =>
      cwd === childDir && href === childFile
        ? { status: 'unique', kind: 'file', candidates: [childFile] }
        : { status: 'none', candidates: [] },
    resolvePathBatch: async ({ hrefs, workingDir: cwd }: { hrefs: string[]; workingDir: string }) =>
      Object.fromEntries(hrefs.map(href => [href, cwd === childDir && href === childFile
        ? { status: 'unique', kind: 'file', candidates: [childFile] }
        : { status: 'none', candidates: [] }])),
    readTextFilePreview: vi.fn(async ({ filePath }: { filePath: string }) => {
      if (filePath !== childFile) throw new Error(`Unexpected preview path ${filePath}`);
      const data = 'base\nchild edit\n';
      return { success: true, data, size: data.length };
    }),
    fileBrowser: {
      stat: async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
        if (workdir !== childDir) throw new Error(`Unexpected workdir ${workdir}`);
        if (relPath === '') return { type: 'directory', resolvedPath: childDir };
        if (relPath === 'child.txt') return { type: 'file' };
        throw new Error(`Unexpected relative path ${relPath}`);
      },
    },
    gitReview: { fileDiff },
  });
  render(
    <ChatSessionFileProvider value={{ sessionId: parentSession, workingDir: parentDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
      <FilePreviewLightboxProvider>
        <ChatSessionFileProvider value={{ sessionId: childSession, workingDir: childDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
          <MarkdownRenderer content={`[child.txt](file://${childFile})`} currentSessionId={childSession} workingDir={childDir} />
        </ChatSessionFileProvider>
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>,
  );
  fireEvent.click(screen.getByRole('link', { name: 'child.txt' }));
  await screen.findByText('base\nchild edit', { normalizer: text => text.trim() });
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await waitFor(() => expect(fileDiff).toHaveBeenCalledWith({
    sessionId: childSession, source: 'unstaged', path: 'child.txt',
  }));
});

it('keeps an in-flight child reply link opening when the child context rerenders with equal fields', async () => {
  const parentSession = 'parent-diff-refresh';
  const childSession = 'child-diff-refresh';
  const parentDir = '/parent-repo';
  const childDir = '/child-repo';
  const childFile = `${childDir}/child.txt`;
  const slowPath = Promise.withResolvers<Awaited<ReturnType<typeof window.electronAPI.resolvePath>>>();
  const resolvePath = vi.fn(async ({ href, workingDir: cwd }: { href: string; workingDir: string }) =>
    cwd === childDir && href === childFile
      ? slowPath.promise
      : { status: 'none' as const, candidates: [] });
  const readTextFilePreview = vi.fn(async ({ filePath }: { filePath: string }) => {
    if (filePath !== childFile) throw new Error(`Unexpected preview path ${filePath}`);
    const data = 'child preview';
    return { success: true, data, size: data.length };
  });
  vi.stubGlobal('electronAPI', {
    resolvePath,
    resolvePathBatch: async ({ hrefs }: { hrefs: string[] }) =>
      Object.fromEntries(hrefs.map(href => [href, { status: 'none', candidates: [] }])),
    readTextFilePreview,
    fileBrowser: { stat: async () => ({ type: 'file' }) },
    gitReview: { fileDiff: vi.fn() },
  });
  const renderTree = () => (
    <ChatSessionFileProvider value={{ sessionId: parentSession, workingDir: parentDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
      <FilePreviewLightboxProvider>
        <ChatSessionFileProvider value={{ sessionId: childSession, workingDir: childDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
          <MarkdownRenderer content={`[child.txt](file://${childFile})`} currentSessionId={childSession} workingDir={childDir} />
        </ChatSessionFileProvider>
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
  const view = render(renderTree());
  fireEvent.click(screen.getByRole('link', { name: 'child.txt' }));
  await waitFor(() => expect(resolvePath).toHaveBeenCalledWith(expect.objectContaining({ href: childFile, workingDir: childDir })));
  view.rerender(renderTree());
  await act(async () => slowPath.resolve({ status: 'unique', kind: 'file', candidates: [childFile] }));
  await screen.findByText('child preview');
  expect(readTextFilePreview).toHaveBeenCalledWith({ filePath: childFile });
});

it('subscribes to edits after the same-session working directory arrives while a read preview is open', async () => {
  mockLocalFile();
  const renderRead = (dir: string) => (
    <ChatSessionFileProvider value={{ sessionId, workingDir: dir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
      <FilePreviewLightboxProvider>
        <AgentActionRow
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={{
            clientId: 'read', role: 'tool_use', content: '', toolUseId: 'read',
            toolName: 'Read', toolInput: { file_path: path },
          }}
        />
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
  const view = render(renderRead(''));
  await act(async () => {
    fireEvent.click(await screen.findByRole('button', { name: name => name.includes(filename) }));
  });
  await screen.findByText(`tracked base\n${versions[0]}`, { normalizer: text => text.trim() });
  view.rerender(renderRead(workingDir));
  act(() => emitEdit('edit-after-workdir', 'start'));
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
  await act(async () => emitEdit('edit-after-workdir', 'finish'));
  expect(await screen.findByRole('button', { name: changedLabel() })).toBeTruthy();
});

it('preserves the source line when a reply link opens a file preview', async () => {
  mockLocalFile();
  await renderTask('reply link', 2);
  await waitFor(() => expect(scrollToLine).toHaveBeenCalledWith(2));
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
});

async function openInitialDiff(entry: 'reply link' | 'file operation') {
  await renderTask(entry);
  await screen.findByText(`tracked base\n${versions[0]}`, { normalizer: text => text.trim() });
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText(versions[0]);
}

async function applyEdit(file: ReturnType<typeof mockLocalFile>, version: string) {
  act(() => emitEdit(version, 'start'));
  file.write(version);
  await act(async () => emitEdit(version, 'finish'));
}

function clickRefresh() {
  fireEvent.click(screen.getByRole('button', { name: changedLabel() }));
}

it.each([
  ['reply link', 'error'],
  ['file operation', 'error'],
  ['file operation', 'unavailable'],
] as const)('lets a %s retry in place after a diff read returns %s', async (entry, failure) => {
  const file = mockLocalFile();
  await openInitialDiff(entry);
  await applyEdit(file, versions[1]);
  const pending = Promise.withResolvers<ReviewFileDiffData>();
  file.fileDiff.mockImplementationOnce(() => pending.promise);
  const readsBeforeRefresh = file.fileDiff.mock.calls.length;
  clickRefresh();
  await screen.findByText(loadingLabel());
  await waitFor(() => expect(file.fileDiff).toHaveBeenCalledTimes(readsBeforeRefresh + 1));
  const changedWhileLoading = screen.queryByRole('button', { name: changedLabel() });

  await act(async () => {
    if (failure === 'error') pending.reject(new Error('temporary read failure'));
    else pending.resolve({ scope: { ...file.scope, disabledReason: 'non-git', repoRoot: null }, diff: null });
  });
  const status = failure === 'error' ? 'errorTitle' : 'disabled.non-git.title';
  await screen.findByText(i18n.t(`rightSidebar.review.${status}`));
  expect(screen.getByRole('button', { name: originalLabel() })).toBeTruthy();
  expect(screen.getByRole('button', { name: changedLabel() })).toBeTruthy();
  expect(changedWhileLoading).toBeTruthy();
  await act(async () => clickRefresh());
  await screen.findByText(versions[1]);
  expect(screen.getByRole('button', { name: originalLabel() })).toBeTruthy();
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
});

it.each(['reply link', 'file operation'] as const)('ignores a previous staged read after starting a newer refresh from a %s', async entry => {
  const file = mockLocalFile();
  await openInitialDiff(entry);
  await applyEdit(file, versions[1]);
  const previousStaged = Promise.withResolvers<void>();
  const readDiff = file.fileDiff.getMockImplementation()!;
  file.fileDiff.mockImplementationOnce(readDiff).mockImplementationOnce(async request => {
    const result = await readDiff(request);
    await previousStaged.promise;
    return result;
  });
  clickRefresh();
  await waitFor(() => expect(file.fileDiff).toHaveBeenCalledTimes(4));

  await applyEdit(file, versions[2]);
  const body = Promise.withResolvers<Awaited<ReturnType<typeof file.readTextFilePreview>>>();
  const diff = Promise.withResolvers<ReviewFileDiffData>();
  file.readTextFilePreview.mockImplementationOnce(() => body.promise);
  file.fileDiff.mockImplementationOnce(() => diff.promise);
  clickRefresh();
  await act(async () => {
    body.resolve({ success: true, data: versions[2], size: versions[2].length });
    await Promise.resolve();
    previousStaged.resolve();
  });
  await waitFor(() => expect(file.fileDiff).toHaveBeenCalledTimes(5));
  expect(screen.getByText(loadingLabel())).toBeTruthy();
  expect(screen.getByRole('button', { name: changedLabel() })).toBeTruthy();
  await act(async () => diff.reject(new Error('temporary read failure')));
  await screen.findByText(i18n.t('rightSidebar.review.errorTitle'));
  await act(async () => clickRefresh());
  await screen.findByText(versions[2]);
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
});

it('uses the body refresh result when returning to the original during a diff read', async () => {
  const file = mockLocalFile();
  await openInitialDiff('file operation');
  await applyEdit(file, versions[1]);
  const release = file.holdDiff();
  clickRefresh();
  await screen.findByText(loadingLabel());
  expect(screen.getByRole('button', { name: changedLabel() })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: originalLabel() }));
  await screen.findByText(`tracked base\n${versions[1]}`, { normalizer: text => text.trim() });
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
  await act(async () => release());
  await applyEdit(file, versions[2]);
  await act(async () => clickRefresh());
  await screen.findByText(`tracked base\n${versions[2]}`, { normalizer: text => text.trim() });
  expect(screen.queryByRole('button', { name: changedLabel() })).toBeNull();
});

it('ignores a delayed reply link after its reply unmounts', async () => {
  const file = mockLocalFile();
  const oldPath = `${workingDir}/obsolete.txt`;
  type ResolvedPath = Awaited<ReturnType<typeof window.electronAPI.resolvePath>>;
  const slowPath = Promise.withResolvers<ResolvedPath>();
  const resolvePath = window.electronAPI.resolvePath;
  const resolve = vi.spyOn(window.electronAPI, 'resolvePath').mockImplementation(request =>
    request.href === oldPath ? slowPath.promise : resolvePath(request));
  file.readTextFilePreview.mockImplementation(async ({ filePath }) => {
    const data = filePath === oldPath ? 'obsolete reply preview' : 'current reply preview';
    return { success: true, data, size: data.length };
  });
  const renderReplies = (showOldReply: boolean) => (
    <ChatSessionFileProvider value={{ sessionId, workingDir, localConfirmed: true, origin: LOCAL_FILE_ORIGIN }}>
      <FilePreviewLightboxProvider>
        {showOldReply && <MarkdownRenderer content={`[old reply file](file://${oldPath})`} currentSessionId={sessionId} workingDir={workingDir} />}
        <MarkdownRenderer content={`[current reply file](file://${path})`} currentSessionId={sessionId} workingDir={workingDir} />
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
  const view = render(renderReplies(true));
  fireEvent.click(screen.getByRole('link', { name: 'old reply file' }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ href: oldPath })));
  view.rerender(renderReplies(false));
  fireEvent.click(screen.getByRole('link', { name: 'current reply file' }));
  await screen.findByText('current reply preview');
  await act(async () => slowPath.resolve({ status: 'unique', kind: 'file', candidates: [oldPath] }));
  expect(screen.getByText('current reply preview')).toBeTruthy();
  expect(file.readTextFilePreview).not.toHaveBeenCalledWith({ filePath: oldPath });
});
