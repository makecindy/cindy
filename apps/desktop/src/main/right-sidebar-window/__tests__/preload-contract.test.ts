import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { MAKER_INVOKE as MAKER_IPC_INVOKE, MAKER_PUSH } from '../../maker-ipc/channels';
import {
  RSB_WINDOW_COMMAND_CHANNEL,
  RSB_WINDOW_CONTEXT_CHANGED_CHANNEL,
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
} from '../../../shared/rightSidebarWindow';

const PRELOAD_PATH = path.resolve(
  process.cwd().toLowerCase().endsWith((path.sep + 'apps' + path.sep + 'desktop').toLowerCase())
    ? process.cwd()
    : path.join(process.cwd(), 'apps', 'desktop'),
  'src/preload/sidebarWindowPreload.ts',
);

const bridge = vi.hoisted(() => ({ on: vi.fn(), removeListener: vi.fn(), expose: vi.fn(), invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: { invoke: bridge.invoke, on: bridge.on, removeListener: bridge.removeListener, send: bridge.send, sendSync: bridge.sendSync },
  webUtils: { getPathForFile: vi.fn() },
}));

beforeAll(async () => {
  const previous = process.argv;
  process.argv = [...previous, '--cindy-host-client-mode', '--cindy-share-base-url=https://share.example.test/site'];
  try { await import('../../../preload/sidebarWindowPreload'); } finally { process.argv = previous; }
});

it('recognizes group share links in a detached topic without synchronous endpoint IPC', () => {
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.clientEndpoints.shareBaseUrl).toBe('https://share.example.test/site');
  expect(bridge.sendSync).not.toHaveBeenCalledWith('client-endpoints:get-sync');
});

it('delivers the original member notification generation to the detached sidebar', () => {
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const receive = vi.fn();
  const release = api.localDb.orcaWorkflows.onHostMembersChanged(receive);
  const [channel, deliver] = bridge.on.mock.calls.findLast(([channel]) => channel === 'host-client:orca-members-changed')!;
  const owner = { dataOwnerId: 'account', ownerGeneration: 3 };
  deliver({}, ['lead'], owner);
  expect(receive).toHaveBeenCalledExactlyOnceWith(['lead'], owner);
  release();
  expect(bridge.removeListener).toHaveBeenCalledWith(channel, deliver);
});

it('routes detached file previews and thumbnails through their dedicated IPCs', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const filePath = path.resolve('report.pdf');
  const thumbnail = { dataUrl: null, byteSize: 64 };
  bridge.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(thumbnail);
  expect(await api.openSystemPreview(filePath)).toBe(true);
  expect(await api.getFileThumbnail({ path: filePath, size: 128 })).toBe(thumbnail);
  expect(bridge.invoke.mock.calls).toEqual([
    ['file:system-preview', filePath], ['file:thumbnail', { path: filePath, size: 128 }],
  ]);
});

it.each([
  {
    method: 'readFileBytes',
    channel: 'read-file-bytes',
    params: { filePath: path.resolve('report.pdf'), maxSize: 1024 },
    result: { bytes: new Uint8Array([37, 80, 68, 70]), size: 4 },
  },
  {
    method: 'readSpreadsheetPreview',
    channel: 'read-spreadsheet-preview',
    params: { filePath: path.resolve('report.xlsx'), sheetIndex: 1, maxRows: 50, maxColumns: 20 },
    result: {
      sheetNames: ['Summary', 'Details'], sheetIndex: 1, sheetName: 'Details', rows: [['a', 'b']],
      totalRows: 1, totalColumns: 2, truncatedRows: false, truncatedColumns: false,
    },
  },
])('forwards detached $method to $channel with its result and rejection intact', async ({ method, channel, params, result }) => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api[method]).toBeTypeOf('function');
  bridge.invoke.mockClear().mockResolvedValueOnce(result);
  await expect(api[method](params)).resolves.toBe(result);
  expect(bridge.invoke.mock.calls).toEqual([[channel, params]]);
  const failure = new Error('[PERMISSION_DENIED] path is not allowed');
  bridge.invoke.mockRejectedValueOnce(failure);
  await expect(api[method](params)).rejects.toBe(failure);
});

it('routes detached docx previews through read-docx-preview', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const filePath = path.resolve('report.docx');
  const data = { blocks: [{ kind: 'paragraph', text: 'hello' }], truncated: false };
  expect(api.readDocxPreview).toBeTypeOf('function');
  bridge.invoke.mockClear().mockResolvedValueOnce(data);
  await expect(api.readDocxPreview({ filePath })).resolves.toBe(data);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('read-docx-preview', { filePath });
  bridge.invoke.mockRejectedValueOnce(new Error('read failed'));
  await expect(api.readDocxPreview({ filePath })).rejects.toThrow('read failed');
});

it('lists last-turn changes in detached reviews without exposing mutations', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.maker.listTurnChangeSets).toBeTypeOf('function');
  const rows = [{ id: 'turn-1', anchorClientId: 'user-1' }];
  bridge.invoke.mockClear().mockResolvedValueOnce(rows);
  await expect(api.maker.listTurnChangeSets('session-1')).resolves.toBe(rows);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:turn-change-sets:list', 'session-1');
  expect(api.maker.applyTurnChangeSet).toBeUndefined();
  bridge.invoke.mockRejectedValueOnce(new Error('read failed'));
  await expect(api.maker.listTurnChangeSets('session-1')).rejects.toThrow('read failed');
});

it('exposes codex runtime route and scoped maker auth bridges in the detached sidebar preload', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.maker.codexRuntimeRouteGet).toBeTypeOf('function');
  expect(api.maker.onCodexRuntimeRouteChanged).toBeTypeOf('function');
  expect(api.maker.auth?.getState).toBeTypeOf('function');
  expect(api.maker.auth?.triggerLogin).toBeTypeOf('function');
  expect(api.maker.auth?.cancelLogin).toBeTypeOf('function');
  expect(api.maker.auth?.onStateChanged).toBeTypeOf('function');
  expect(api.maker.auth?.onLoginProgress).toBeTypeOf('function');
  expect(api.maker.auth?.logout).toBeUndefined();

  const route = { authInjection: 'oauth-bearer' };
  const authState = { authenticated: true, authSource: 'oauth' };
  bridge.invoke.mockClear()
    .mockResolvedValueOnce(route)
    .mockResolvedValueOnce(authState)
    .mockResolvedValueOnce(authState)
    .mockResolvedValueOnce(undefined);
  await expect(api.maker.codexRuntimeRouteGet()).resolves.toEqual(route);
  await expect(api.maker.auth.getState('codex')).resolves.toEqual(authState);
  await expect(api.maker.auth.triggerLogin('codex', { mode: 'browser', ownerId: 'owner-1' })).resolves.toEqual(authState);
  await expect(api.maker.auth.cancelLogin('codex', { releaseOwner: true, ownerId: 'owner-1' })).resolves.toBeUndefined();
  expect(bridge.invoke.mock.calls).toEqual([
    ['maker:codex-runtime-route:get'],
    ['maker:auth:get-state', 'codex'],
    ['maker:auth:trigger-login', 'codex', { mode: 'browser', ownerId: 'owner-1' }],
    ['maker:auth:cancel-login', 'codex', { releaseOwner: true, ownerId: 'owner-1' }],
  ]);

  const routeCb = vi.fn();
  const offRoute = api.maker.onCodexRuntimeRouteChanged(routeCb);
  const [routeChannel, deliverRoute] = bridge.on.mock.calls.findLast(([channel]) => channel === MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED)!;
  deliverRoute({}, { authInjection: 'provider-oauth' });
  expect(routeCb).toHaveBeenCalledExactlyOnceWith({ authInjection: 'provider-oauth' });
  offRoute();
  expect(bridge.removeListener).toHaveBeenCalledWith(routeChannel, deliverRoute);

  const authCb = vi.fn();
  const offAuth = api.maker.auth.onStateChanged(authCb);
  const [authChannel, deliverAuth] = bridge.on.mock.calls.findLast(([channel]) => channel === MAKER_PUSH.AUTH_STATE_CHANGED)!;
  deliverAuth({}, { agentKind: 'codex', authenticated: false });
  expect(authCb).toHaveBeenCalledExactlyOnceWith({ agentKind: 'codex', authenticated: false });
  offAuth();
  expect(bridge.removeListener).toHaveBeenCalledWith(authChannel, deliverAuth);

  const progressCb = vi.fn();
  const offProgress = api.maker.auth.onLoginProgress(progressCb);
  const [progressChannel, deliverProgress] = bridge.on.mock.calls.findLast(([channel]) => channel === MAKER_PUSH.AUTH_LOGIN_PROGRESS)!;
  deliverProgress({}, { agentKind: 'codex', phase: 'login-pending' });
  expect(progressCb).toHaveBeenCalledExactlyOnceWith({ agentKind: 'codex', phase: 'login-pending' });
  offProgress();
  expect(bridge.removeListener).toHaveBeenCalledWith(progressChannel, deliverProgress);
});

it('lists active maker sessions in detached sidebar windows without forwarding extra args', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.maker.listActive).toBeTypeOf('function');
  const rows = [{ sessionId: 'child-1', agentKind: 'claude-code', workDir: '/tmp', capabilities: {}, isTurnRunning: true }];
  bridge.invoke.mockClear().mockResolvedValueOnce(rows);
  await expect(api.maker.listActive()).resolves.toBe(rows);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:list-active');
  bridge.invoke.mockRejectedValueOnce(new Error('list active failed'));
  await expect(api.maker.listActive()).rejects.toThrow('list active failed');
});

it('reads indexed thread pages through the detached sidebar preload', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const input = { groupId: 'group-1', scope: 'mine', before: '100', limit: 20 };
  const page = { ok: true, threads: [], hasMore: false, nextBefore: null };
  bridge.invoke.mockClear().mockResolvedValueOnce(page);
  await expect(api.maker.chatServer.listThreads(input)).resolves.toBe(page);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:chat-server:listThreads', input);
  const editInput = { groupId: 'group-1', messageId: 'm-1', text: 'edited', expectedRevision: 1, clientId: 'op-1' };
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true, revision: 2 });
  await expect(api.maker.chatServer.editMessage(editInput)).resolves.toEqual({ ok: true, revision: 2 });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:chat-server:editMessage', editInput);
});

it('lets the sidebar retry a shared model catalog without exposing share mutations', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const retry = { action: 'retry-model-catalog', agentDeviceId: 'share:s1' };
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true });
  await expect(api.providerShare.command(retry)).resolves.toEqual({ ok: true });
  await expect(api.providerShare.command({ action: 'leave', memberId: 'm1' })).rejects.toThrow('Unsupported model catalog operation');
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('provider-share:command', retry);
});

it('opens a linked task from the detached sidebar with its device and message, and passes failures back', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const failure = new Error('unavailable');
  onTestFinished(() => { bridge.invoke.mockReset(); });
  bridge.invoke.mockClear().mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
  await expect(api.maker.openSessionInNewWindow('task-a', 'studio', 'answer')).resolves.toBeUndefined();
  await expect(api.maker.openSessionInNewWindow('task-b')).rejects.toBe(failure);
  expect(bridge.invoke.mock.calls).toEqual([
    [MAKER_IPC_INVOKE.OPEN_SESSION_IN_NEW_WINDOW, 'task-a', 'studio', 'answer'],
    [MAKER_IPC_INVOKE.OPEN_SESSION_IN_NEW_WINDOW, 'task-b', undefined, undefined],
  ]);
});

it('lets the detached tab composer dictate through the voice input bridge', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const receive = vi.fn();
  const release = api.voiceInput.onEvent(receive);
  const [, deliver] = bridge.on.mock.calls.findLast(([channel]) => channel === 'voice-input:event')!;
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true, runId: 'run-1' });
  await expect(api.voiceInput.start({ recordingId: 'rec-1' })).resolves.toEqual({ ok: true, runId: 'run-1' });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('voice-input:start', { recordingId: 'rec-1' });
  const pcm16k = new ArrayBuffer(8);
  api.voiceInput.appendAudio({ pcm16k });
  expect(bridge.send).toHaveBeenCalledWith('voice-input:audio', { pcm16k });
  deliver({}, { type: 'transcript', runId: 'run-1' });
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'transcript', runId: 'run-1' }, undefined);
  release();
  expect(bridge.removeListener).toHaveBeenCalledWith('voice-input:event', deliver);
});

let source = '';
try {
  source = readFileSync(PRELOAD_PATH, 'utf-8').replace(/\r\n/g, '\n');
} catch {
}

function exposedTopLevelKeys(src: string): string[] {
  const start = src.indexOf("contextBridge.exposeInMainWorld('electronAPI'");
  if (start < 0) return [];
  const open = src.indexOf('{', start);
  const body = open < 0 ? null : readBalancedObject(src, open);
  return body === null ? [] : objectKeys(body, 2);
}

function exposedNestedKeys(src: string, parent: string): string[] {
  const body = extractBlock(src, parent);
  return body === null ? [] : objectKeys(body);
}

it('exposes the same bound plugin App operations to the detached renderer', () => {
  expect(exposedNestedKeys(source, 'maker')).toEqual(expect.arrayContaining(['mcpApps', 'onPluginUiAction', 'onPluginUiState']));
});

it('derives Worker preference scope through the detached preload', async () => {
  bridge.sendSync.mockImplementation(channel => channel === 'worker-prefs:owner-scope-key' ? 'a'.repeat(20) : null);
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.workerPrefsOwnerScopeKey('detached-owner')).toBe('a'.repeat(20));
  expect(bridge.sendSync).toHaveBeenCalledWith('worker-prefs:owner-scope-key', 'detached-owner');
  expect(topLevel).toContain('workerPrefsOwnerScopeKey');
});

it('shares composer label copies through the detached preload', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const id = api.composerClipboard.register('mention', 'payload');
  expect(api.composerClipboard.resolve('mention', id)).toBe('payload');
  expect(topLevel).toContain('composerClipboard');
});

it('requests Worker label suggestions through the detached preload', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.orcaSuggestWorkerLabels).toBeTypeOf('function');
  bridge.invoke.mockClear().mockResolvedValueOnce({ ui: 'ui-designer' });
  await expect(api.orcaSuggestWorkerLabels(['UI设计师'])).resolves.toEqual({ ui: 'ui-designer' });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('orca:suggest-worker-labels', ['UI设计师']);
});

function extractBlock(src: string, key: string): string | null {
  const re = new RegExp(`(?:^|\\n)[ \\t]*${key}[ \\t]*:[ \\t]*\\{`, 'm');
  const match = re.exec(src);
  if (!match) return null;
  const open = src.indexOf('{', match.index + match[0].length - 1);
  return readBalancedObject(src, open);
}

function readBalancedObject(src: string, open: number): string | null {
  if (open < 0 || src[open] !== '{') return null;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = open; i < src.length; i += 1) {
    const char = src[i];
    const next = src[i + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

function objectKeys(body: string, baseIndent?: number): string[] {
  const candidates = [...body.matchAll(/^([ \t]*)([A-Za-z_$][\w$]*)[ \t]*:/gm)];
  if (candidates.length === 0) return [];
  const indent = baseIndent ?? Math.min(...candidates.map((match) => match[1].length));
  return candidates
    .filter((match) => match[1].length === indent)
    .map((match) => match[2]);
}

const topLevel = exposedTopLevelKeys(source);
const rswKeys = exposedNestedKeys(source, 'rightSidebarWindow');
const deviceLinkKeys = exposedNestedKeys(source, 'deviceLink');
const mirrorCacheKeys = exposedNestedKeys(source, 'mirrorCache');
const localDbBody = extractBlock(source, 'localDb') ?? '';
const localDbKeys = objectKeys(localDbBody);
const rightSidebarTabsKeys = exposedNestedKeys(localDbBody, 'rightSidebarTabs');
const subagentRunsKeys = exposedNestedKeys(localDbBody, 'subagentRuns');
const orcaWorkflowKeys = exposedNestedKeys(localDbBody, 'orcaWorkflows');
const gitReviewKeys = exposedNestedKeys(source, 'gitReview');
const makerKeys = exposedNestedKeys(source, 'maker');
const fileBrowserKeys = exposedNestedKeys(source, 'fileBrowser');
const terminalKeys = exposedNestedKeys(source, 'terminal');
const processMonitorKeys = exposedNestedKeys(source, 'processMonitor');
const nativePopupKeys = exposedNestedKeys(source, 'rsbNativePopup');
const ghostKeys = exposedNestedKeys(source, 'ghosts');

describe('sidebarWindowPreload 椤跺眰濂戠害', () => {
  it('鏆撮湶 chrome 鑳藉姏', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['platform']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowMinimize']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowMaximize']));
    expect(topLevel).toEqual(expect.arrayContaining(['onWindowMaximizedChange']));
    expect(topLevel).toEqual(expect.arrayContaining(['getWindowMaximizedState']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowClose']));
    expect(topLevel).toEqual(expect.arrayContaining(['logToMain']));
    expect(topLevel).toEqual(expect.arrayContaining(['appearanceSettings']));
    expect(topLevel).toEqual(expect.arrayContaining(['localThemes']));
    expect(topLevel).toEqual(expect.arrayContaining(['appShortcuts']));
    expect(topLevel).toEqual(expect.arrayContaining(['theme']));
    expect(topLevel).toEqual(expect.arrayContaining(['onFullscreenChange']));
    expect(topLevel).toEqual(expect.arrayContaining(['getFullscreenState']));
    expect(topLevel).toEqual(expect.arrayContaining(['search']));
  });

  it('鏆撮湶 AuthProvider 鎵€闇€鐨勬渶灏忚璇佺姸鎬?bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining([
      'authHasPersistedSessionHintSync',
      'authInitialize',
      'authGetLoginState',
      'authGetAccountDeletionAvailability',
      'authGetAccountDeletionStatus',
      'onAuthStateChange',
      'onAuthSessionExpired',
    ]));
    for (const key of [
      'authDispatchLoginAction',
      'authLogout',
      'authEnterLocal',
      'authExitLocal',
      'authRequestAccountDeletionChallenge',
      'authConfirmAccountDeletion',
      'authClearAccountDeletionReceipt',
      'authConsumeAccountDeletionRestoredNotice',
    ]) {
      expect(topLevel).not.toEqual(expect.arrayContaining([key]));
    }
  });

  it('鏆撮湶 rightSidebarWindow 鍛藉悕绌洪棿', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['rightSidebarWindow']));
  });

  it('鏆撮湶 RSB tab 鎸佷箙鍖?+ browser bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['localDb']));
    expect(topLevel).toEqual(expect.arrayContaining(['rsbBrowserBridge']));
    expect(topLevel).toEqual(expect.arrayContaining(['onRsbBrowserCommand']));
    const browserKeys = exposedNestedKeys(source, 'rsbBrowserBridge');
    expect(browserKeys).toEqual(expect.arrayContaining([
      'report', 'release', 'snapshot', 'captureScreenshot', 'captureScreenshotData',
      'onPin', 'onUnpin', 'onTabOpRequest', 'tabOpResult', 'setActiveSession',
      'setForeground', 'forceKill', 'onResourceEvent',
    ]));
  });

  it('鏆撮湶鍒嗙鍙充晶鏍忓疄闄呮寕杞介潰鏉挎墍闇€鐨勬渶灏?bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining([
      'fileBrowser', 'terminal', 'gitReview', 'processMonitor', 'rsbNativePopup',
      'openExternal', 'openFileInBrowser', 'openPath', 'showItemInFolder',
      'copyMediaToClipboard', 'openMediaWithDefaultApp', 'saveMediaAs',
      'cacheMediaForSession', 'readImageBytes', 'readCachedImageAsBase64',
      'getFilePath', 'cacheImageFromBuffer', 'maker', 'localDb', 'ghosts',
    ]));
    expect(fileBrowserKeys).toEqual(expect.arrayContaining([
      'listDir', 'listAllFiles', 'readFile', 'writeFile', 'createFile', 'createFolder',
      'deleteEntry', 'renameEntry', 'stat', 'startWatch', 'stopWatch', 'onEvent',
      'fetchRemote', 'readCached', 'cachePut', 'onTransferProgress', 'chatFetch', 'chatDownload',
      'chatCancel', 'chatStat', 'chatResolveHome',
    ]));
    expect(terminalKeys).toEqual(expect.arrayContaining([
      'create', 'write', 'resize', 'dispose', 'restart', 'onData', 'onExit',
    ]));
    expect(gitReviewKeys).toEqual(expect.arrayContaining([
      'get', 'summary', 'commits', 'commitDiff', 'branchDiff', 'fileDiff', 'imagePreview',
      'markdownPreview', 'openFile', 'stageFile', 'unstageFile', 'discardFile', 'stageHunk',
      'unstageHunk', 'discardHunk', 'stageAll', 'unstageAll', 'discardAll', 'commit', 'push',
    ]));
    expect(processMonitorKeys).toEqual(expect.arrayContaining([
      'subscribe', 'unsubscribe', 'terminate', 'onSample',
    ]));
    expect(nativePopupKeys).toEqual(expect.arrayContaining([
      'claim', 'setBounds', 'command', 'close', 'onEvent',
    ]));
    expect(ghostKeys).toEqual(expect.arrayContaining([
      'listSync', 'reload', 'setEnabled', 'resolvePanelMedia', 'acquirePanelSlot', 'releasePanelSlot', 'runtimeStates',
      'onChanged', 'onRuntimeChanged', 'onPreviewMedia',
      'unreadSync', 'clearUnread', 'onBadge', 'onUnreadSnapshot',
    ]));
  });

  it('涓嶆毚闇?maker / agent / voice / login 鑷不鑳藉姏', () => {
    const forbidden = [
      'agent', 'login', 'settings',
      'updater', 'chat', 'session',
      'resourceUsageWindow', 'ghostPanelWindow',
      'pluginMarket', 'deepLink', 'gitContext',
      'safeStorageStore', 'safeStorageRead', 'safeStorageRemove',
    ];
    for (const key of forbidden) {
      expect(topLevel).not.toEqual(expect.arrayContaining([key]));
    }
    for (const key of [
      'install', 'uninstall', 'inspect', 'devRuntime', 'devCall',
      'approve', 'revokeApproval', 'setErrandConfig', 'listCardsBySession',
    ]) {
      expect(ghostKeys).not.toEqual(expect.arrayContaining([key]));
    }
  });

  it('RSB browser bridge contract', () => {
    const browserKeys = exposedNestedKeys(source, 'rsbBrowserBridge');
    expect(browserKeys).toEqual(expect.arrayContaining([
      'report', 'release', 'snapshot', 'captureScreenshot', 'captureScreenshotData',
      'onPin', 'onUnpin', 'onTabOpRequest', 'tabOpResult', 'setActiveSession',
      'setForeground', 'forceKill', 'onResourceEvent',
    ]));
  });
});

describe('deviceLink 閺堚偓鐏忓繗绻欑粙瀣╃窗鐠囨繃藟閹?', () => {
  it('閸欘亝姣氶棁鑼剁箼缁嬪绱扮拠婵嗗灙鐞涖劋绗岄梹婊冨剼缂傛挸鐡ㄩ幍鈧棁鈧懗钘夊', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['deviceLink']));
    expect(deviceLinkKeys).toEqual(expect.arrayContaining([
      'getState', 'listDevices', 'invoke', 'subscribe', 'unsubscribe',
      'onPresenceChanged', 'onStatusChanged', 'onRemotePush', 'onAccessRevoked',
      'onControlTargetChanged', 'onResponsivenessChanged', 'mirrorCache',
    ]));
    expect(mirrorCacheKeys).toEqual(expect.arrayContaining([
      'getMessages', 'putMessages', 'getSessionList', 'putSessionList', 'clear',
    ]));
  });

  it('娑撳秵姣氶棁鑼额啎婢跺洨顓搁悶鍡曠瑢閺夊啴妾?mutation', () => {
    for (const key of [
      'setEnabled', 'setKeepAwake', 'setDeviceControlEnabled', 'renameDevice',
      'deleteDevice', 'openLink', 'closeLink', 'disconnectAll', 'revoke', 'restore',
    ]) {
      expect(deviceLinkKeys).not.toEqual(expect.arrayContaining([key]));
    }
  });
});

describe('rightSidebarWindow 鍛藉悕绌洪棿', () => {
  it('rightSidebarWindow namespace contract', () => {
    expect(rswKeys).toEqual(expect.arrayContaining(['getState']));
    expect(rswKeys).toEqual(expect.arrayContaining(['open']));
    expect(rswKeys).toEqual(expect.arrayContaining(['close']));
    expect(rswKeys).toEqual(expect.arrayContaining(['setDetached']));
    expect(rswKeys).toEqual(expect.arrayContaining(['getContext']));
    expect(rswKeys).toEqual(expect.arrayContaining(['ready']));
    expect(rswKeys).toEqual(expect.arrayContaining(['rendererReady']));
    expect(rswKeys).toEqual(expect.arrayContaining(['presentationReady']));
    expect(rswKeys).toEqual(expect.arrayContaining(['refreshContext']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onStateChanged']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onContextChanged']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onTabHandoff']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onCommand']));
    expect(rswKeys).toEqual(expect.arrayContaining(['sendCommand']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onVisibilityChanged']));
  });
});

describe('sidebar nested namespace contract', () => {
  it('localDb nested namespace contract', () => {
    expect(localDbKeys).toEqual(
      expect.arrayContaining(['sessions', 'messages', 'sessionShare', 'rightSidebarTabs', 'subagentRuns']),
    );
    expect(exposedNestedKeys(localDbBody, 'sessionShare')).toEqual(['classifyPath']);
    expect(exposedNestedKeys(localDbBody, 'sessions')).toEqual(
      expect.arrayContaining(['get', 'list', 'resolveReferences', 'ackInterrupted']),
    );
    expect(exposedNestedKeys(localDbBody, 'messages')).toEqual(
      expect.arrayContaining([
        'list', 'around', 'aroundClientId', 'navIndex', 'estimatedSessionValue',
        'onCreated', 'onDeleted', 'onErrorPersisted',
      ]),
    );
    expect(rightSidebarTabsKeys).toEqual(expect.arrayContaining([
      'list', 'ensureSingleton', 'upsert', 'close', 'setActive', 'reorder',
    ]));
    expect(subagentRunsKeys).toEqual(expect.arrayContaining(['list', 'detail', 'onChanged']));
    expect(orcaWorkflowKeys).toEqual(expect.arrayContaining([
      'getByLeadSession', 'getByWorkerSession', 'listWorkersByLead', 'listWorkersByLeads',
      'createWorker', 'switchFocus', 'idleWorker', 'archiveWorker', 'endTeam',
      'getCollaborationSettings', 'listExecutionDevices', 'onOrcaWorkerChanged',
    ]));
  });
  it('maker capability contract', () => {
    expect(makerKeys).toEqual(expect.arrayContaining([
      'listTurnChangeSets', 'getTurnChangeSets', 'getWorkflowProgress', 'listSessionBackgroundTasks', 'stopAgentTask',
      'getPendingInteractions', 'listBotGroups', 'getBotGroup', 'stopBotGroupRound',
      'onBotGroupChanged', 'chatServer', 'send', 'listActive', 'input',
    ]));
    expect(localDbKeys).toEqual(expect.arrayContaining(['bots']));
    expect(makerKeys).not.toContain('iosSimulator');
    expect(source).toContain("action?.type !== 'retryAttachment'");
    for (const channel of [
      'maker:event',
      'maker:status-changed',
      'maker:input:projection',
      'maker:interaction-request',
      'maker:interaction-dismissed',
    ]) {
      expect(source).toContain(`onPayloadWithMetadata('${channel}', cb)`);
    }
  });
});

describe('RSB 子窗口通道名与 main 推送一致', () => {
  it('preload 的订阅调用使用 main 实际发送的 state/context/command 通道', () => {
    const rightSidebarWindowBody = extractBlock(source, 'rightSidebarWindow') ?? '';
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_STATE_CHANGED_CHANNEL, cb)');
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL, cb)');
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_COMMAND_CHANNEL, cb)');
    expect(rightSidebarWindowBody).not.toMatch(/onPayload\(\s*['"`]/);
    expect(MAKER_PUSH.RSB_WINDOW_STATE_CHANGED).toBe(RSB_WINDOW_STATE_CHANGED_CHANNEL);
    expect(MAKER_PUSH.RSB_WINDOW_CONTEXT_CHANGED).toBe(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL);
    expect(MAKER_PUSH.RSB_WINDOW_COMMAND).toBe(RSB_WINDOW_COMMAND_CHANNEL);
  });

  it('不再出现不存在的 maker:push:* 通道名', () => {
    expect(source).not.toContain('maker:push:');
  });

  it('guest 浏览器快捷键命令与 main 端常量一致', () => {
    expect(source).toContain("onPayload('rsb:browser-command'");
    const securitySource = readFileSync(
      path.join(path.dirname(PRELOAD_PATH), '..', 'main', 'webview-security.ts'),
      'utf-8',
    );
    expect(securitySource).toContain("RSB_BROWSER_COMMAND_CHANNEL = 'rsb:browser-command'");
  });
});
