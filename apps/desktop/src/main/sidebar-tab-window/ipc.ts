/**
 * registerSidebarTabWindowIpc —— 右侧栏页签独立窗口的 IPC 注册。
 *
 * 全部委托给 SidebarTabWindowsController,这里只做:
 *  - sender 归属校验:弹出 / 搬入 / 聚焦 / 关闭由主窗发起(弹出窗口自己也可以
 *    对自己承载的页签发 close-for-tab:页签在它里面被关掉 / guest 自关时);
 *    就绪握手、取指派、合并回侧边栏、收编新建页签只认弹出窗口自身;
 *  - payload 运行时校验(throwIpcError INVALID_PARAMS)。
 */

import { ipcMain, type BrowserWindow } from 'electron';

import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { createLogger } from '../logger.js';
import { focusMainWindow, sendWindowDeepLink } from '../deepLink.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { MAX_STATE_JSON_BYTES } from '../../shared/rightSidebarTabState.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { RsbWindowTabSnapshot } from '../../shared/rightSidebarWindow.js';
import type {
  SidebarTabPluginFilePreviewPayload,
  SidebarTabReturnSnapshot,
  SidebarTabWindowContext,
  SidebarTabWindowOpenRequest,
} from '../../shared/sidebarTabWindow.js';
import {
  SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL,
  SIDEBAR_TAB_WINDOW_GET_ASSIGNMENT_CHANNEL,
  SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL,
  SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL,
  SIDEBAR_TAB_WINDOW_PRESENTATION_READY_CHANNEL,
  SIDEBAR_TAB_WINDOW_RENDERER_READY_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL,
} from '../../shared/sidebarTabWindow.js';
import type { SidebarTabWindowsController } from './controller.js';

const log = createLogger('sidebar-tab-window-ipc');

const MAX_ID_LENGTH = 512;
const MAX_HANDOFF_TABS = 20;

function requireId(value: unknown, name: string): string {
  const id = requireString(value, name);
  if (id.length > MAX_ID_LENGTH) throwIpcError('INVALID_PARAMS', `${name} is too long`);
  return id;
}

function optionalNullableString(value: unknown, name: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  return requireId(value, name);
}

function parseContext(raw: unknown): SidebarTabWindowContext {
  const obj = requireObject(raw, 'context');
  const workdir = optionalNullableString(obj.workdir, 'context.workdir') ?? null;
  const remoteHostId = optionalNullableString(obj.remoteHostId, 'context.remoteHostId') ?? null;
  const deviceLinkDeviceId = optionalNullableString(
    obj.deviceLinkDeviceId,
    'context.deviceLinkDeviceId',
  );
  if (obj.subagentsAvailable !== undefined && typeof obj.subagentsAvailable !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'context.subagentsAvailable must be boolean');
  }
  return {
    workdir,
    remoteHostId,
    ...(deviceLinkDeviceId !== undefined ? { deviceLinkDeviceId } : {}),
    ...(typeof obj.subagentsAvailable === 'boolean'
      ? { subagentsAvailable: obj.subagentsAvailable }
      : {}),
  };
}

function parseTabRow(raw: unknown, name: string): { id: string; kind: string; state: unknown } {
  const tab = requireObject(raw, name);
  const id = requireId(tab.id, `${name}.id`);
  const kind = requireId(tab.kind, `${name}.kind`);
  let stateJson: string | undefined;
  try {
    stateJson = JSON.stringify(tab.state);
  } catch {
    throwIpcError('INVALID_PARAMS', `${name}.state is not JSON-serializable`);
  }
  if (
    typeof stateJson !== 'string' ||
    Buffer.byteLength(stateJson, 'utf8') > MAX_STATE_JSON_BYTES
  ) {
    throwIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', `${name}.state is too large`);
  }
  return { id, kind, state: tab.state };
}

/** 弹出时主窗交付的不可持久化会话整桶快照(与 RSB 窗口 handoff 同一形状)。 */
function parseHandoff(raw: unknown): RsbWindowTabSnapshot | null {
  if (raw === undefined || raw === null) return null;
  const snapshot = requireObject(raw, 'handoff');
  const sessionId = requireId(snapshot.sessionId, 'handoff.sessionId');
  if (snapshot.persistable !== false) {
    throwIpcError('INVALID_PARAMS', 'handoff must be non-persistable');
  }
  if (!Array.isArray(snapshot.tabs) || snapshot.tabs.length > MAX_HANDOFF_TABS) {
    throwIpcError('INVALID_PARAMS', 'handoff.tabs must be an array');
  }
  const activeTabId = snapshot.activeTabId;
  if (
    activeTabId !== null &&
    (typeof activeTabId !== 'string' || activeTabId.length > MAX_ID_LENGTH)
  ) {
    throwIpcError('INVALID_PARAMS', 'handoff.activeTabId is invalid');
  }
  const tabs = snapshot.tabs.map((rawTab, index) => parseTabRow(rawTab, `handoff.tabs[${index}]`));
  return { sessionId, tabs, activeTabId, persistable: false };
}

/** 合并回侧边栏时弹出窗口交回的单页签快照。 */
function parseReturnSnapshot(raw: unknown): SidebarTabReturnSnapshot | null {
  if (raw === undefined || raw === null) return null;
  const snapshot = requireObject(raw, 'snapshot');
  const sessionId = requireId(snapshot.sessionId, 'snapshot.sessionId');
  const tab = parseTabRow(snapshot.tab, 'snapshot.tab');
  return { sessionId, tab };
}

function parsePosition(raw: unknown): { x: number; y: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  const obj = requireObject(raw, 'position');
  if (
    typeof obj.x !== 'number' ||
    typeof obj.y !== 'number' ||
    !Number.isFinite(obj.x) ||
    !Number.isFinite(obj.y)
  ) {
    throwIpcError('INVALID_PARAMS', 'position must have finite x / y');
  }
  return { x: obj.x as number, y: obj.y as number };
}

const ALLOWED_FOCUS_STATE_PATCH_KEYS = new Set(['focusMessageId', 'focusNonce', 'filter']);

function parseOptionalStatePatch(raw: unknown, name: string): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a plain object`);
  }
  const obj = requireObject(raw, name);
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!ALLOWED_FOCUS_STATE_PATCH_KEYS.has(key)) {
      throwIpcError('INVALID_PARAMS', `${name}.${key} is not allowed`);
    }
    if (key === 'focusMessageId') {
      sanitized.focusMessageId = requireId(value, `${name}.focusMessageId`);
    } else if (key === 'focusNonce') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throwIpcError('INVALID_PARAMS', `${name}.focusNonce must be a finite number`);
      }
      sanitized.focusNonce = value;
    } else if (key === 'filter') {
      if (value !== 'mine' && value !== 'all') {
        throwIpcError('INVALID_PARAMS', `${name}.filter must be "mine" or "all"`);
      }
      sanitized.filter = value;
    }
  }
  const json = JSON.stringify(sanitized);
  if (Buffer.byteLength(json, 'utf8') > MAX_STATE_JSON_BYTES) {
    throwIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', `${name} is too large`);
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

const MAX_PLUGIN_FILE_PATH_LENGTH = 4096;

function parseOptionalPluginFilePreview(
  raw: unknown,
  name: string,
): SidebarTabPluginFilePreviewPayload | undefined {
  if (raw === undefined || raw === null) return undefined;
  const obj = requireObject(raw, name);
  if (typeof obj.instanceId !== 'string' || !obj.instanceId || obj.instanceId.length > 256) {
    throwIpcError('INVALID_PARAMS', `${name}.instanceId is invalid`);
  }
  if (
    typeof obj.resourceViewId !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(obj.resourceViewId)
  ) {
    throwIpcError('INVALID_PARAMS', `${name}.resourceViewId is invalid`);
  }
  if (obj.scope !== 'global' && obj.scope !== 'task') {
    throwIpcError('INVALID_PARAMS', `${name}.scope must be "global" or "task"`);
  }
  if (
    !obj.resourceInput ||
    typeof obj.resourceInput !== 'object' ||
    Array.isArray(obj.resourceInput)
  ) {
    throwIpcError('INVALID_PARAMS', `${name}.resourceInput must be a plain object`);
  }
  let inputJson: string | undefined;
  try {
    inputJson = JSON.stringify(obj.resourceInput);
  } catch {
    throwIpcError('INVALID_PARAMS', `${name}.resourceInput is not JSON-serializable`);
  }
  if (
    typeof inputJson !== 'string' ||
    Buffer.byteLength(inputJson, 'utf8') > MAX_STATE_JSON_BYTES
  ) {
    throwIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', `${name}.resourceInput is too large`);
  }
  const auth = requireObject(obj.fileOpenerAuth, `${name}.fileOpenerAuth`);
  if (
    typeof auth.filePath !== 'string' ||
    auth.filePath.length === 0 ||
    auth.filePath.length > MAX_PLUGIN_FILE_PATH_LENGTH ||
    (auth.workingDir !== undefined &&
      (typeof auth.workingDir !== 'string' ||
        auth.workingDir.length === 0 ||
        auth.workingDir.length > MAX_PLUGIN_FILE_PATH_LENGTH)) ||
    !isDataOwnerPushStamp(auth.ownerStamp) ||
    typeof auth.approvalToken !== 'string' ||
    auth.approvalToken.length === 0 ||
    auth.approvalToken.length > 256 ||
    (auth.prefRevision !== undefined &&
      (typeof auth.prefRevision !== 'number' ||
        !Number.isSafeInteger(auth.prefRevision) ||
        auth.prefRevision < 0))
  ) {
    throwIpcError('INVALID_PARAMS', `${name}.fileOpenerAuth is invalid`);
  }
  const inputRecord = obj.resourceInput as Record<string, unknown>;
  const inputKeys = Object.keys(inputRecord);
  if (
    inputKeys.length !== 2 ||
    !inputKeys.every((key) => key === 'path' || key === 'filePath') ||
    inputRecord.filePath !== auth.filePath ||
    typeof inputRecord.path !== 'string' ||
    inputRecord.path.length === 0
  ) {
    throwIpcError('INVALID_PARAMS', `${name}.resourceInput must match fileOpenerAuth.filePath`);
  }
  const { dataOwnerId, ownerGeneration } = auth.ownerStamp;
  return {
    instanceId: obj.instanceId,
    resourceViewId: obj.resourceViewId,
    scope: obj.scope,
    resourceInput: inputRecord,
    fileOpenerAuth: {
      filePath: auth.filePath,
      ...(auth.workingDir !== undefined ? { workingDir: auth.workingDir } : {}),
      ownerStamp: { dataOwnerId, ownerGeneration },
      approvalToken: auth.approvalToken,
      ...(auth.prefRevision !== undefined ? { prefRevision: auth.prefRevision } : {}),
    },
  };
}

function parseOpenRequest(raw: unknown): SidebarTabWindowOpenRequest {
  const obj = requireObject(raw, 'open request');
  const sessionId = optionalNullableString(obj.sessionId, 'sessionId') ?? null;
  const topicKey = optionalNullableString(obj.topicKey, 'topicKey');
  const targetWindowId = optionalNullableString(obj.targetWindowId, 'targetWindowId');
  const position = parsePosition(obj.position);
  const pluginFilePreview = parseOptionalPluginFilePreview(
    obj.pluginFilePreview,
    'pluginFilePreview',
  );
  if (pluginFilePreview) {
    const expectedScope = sessionId === null ? 'global' : 'task';
    if (pluginFilePreview.scope !== expectedScope) {
      throwIpcError('INVALID_PARAMS', 'pluginFilePreview.scope must match sessionId');
    }
  }
  return {
    tabId: requireId(obj.tabId, 'tabId'),
    // 全局页签(插件视图)不属于任何任务:sessionId 为 null。
    sessionId,
    context: parseContext(obj.context),
    handoff: parseHandoff(obj.handoff),
    ...(topicKey ? { topicKey } : {}),
    ...(targetWindowId ? { targetWindowId } : {}),
    ...(position ? { position } : {}),
    ...(pluginFilePreview ? { pluginFilePreview } : {}),
  };
}

export function registerSidebarTabWindowIpc(opts: {
  controller: SidebarTabWindowsController;
  getMainWindow: () => BrowserWindow | null;
}): void {
  const { controller, getMainWindow } = opts;

  const isMainWindowSender = (sender: Electron.WebContents): boolean => {
    const main = getMainWindow();
    return Boolean(main && !main.isDestroyed() && sender === main.webContents);
  };

  ipcMain.handle(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_GET_STATE, (event) => {
    assertTrustedAppRendererEvent(event);
    return controller.getState();
  });

  ipcMain.handle(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN, (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const request = parseOpenRequest(payload);
    if (!isMainWindowSender(event.sender)) {
      log.warn('SIDEBAR_TAB_WINDOW_OPEN from non-main-window sender, dropped');
      throwIpcError('PERMISSION_DENIED', 'only the main window can pop out a tab');
    }
    if (!controller.open(request)) {
      throwIpcError('INTERNAL', 'failed to open the sidebar tab window');
    }
  });

  ipcMain.handle(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_FOCUS, (event, tabId: unknown, options?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireId(tabId, 'tabId');
    const opts = options === undefined ? {} : requireObject(options, 'options');
    if (opts.userInitiated !== undefined && typeof opts.userInitiated !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'userInitiated must be a boolean');
    }
    const statePatch = parseOptionalStatePatch(opts.statePatch, 'options.statePatch');
    const pluginFilePreview = parseOptionalPluginFilePreview(
      opts.pluginFilePreview,
      'options.pluginFilePreview',
    );
    return controller.focus(id, {
      userInitiated: opts.userInitiated !== false,
      ...(statePatch ? { statePatch } : {}),
      ...(pluginFilePreview ? { pluginFilePreview } : {}),
    });
  });

  ipcMain.handle(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_RETURN_TAB, (event, tabId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireId(tabId, 'tabId');
    if (!isMainWindowSender(event.sender)) {
      log.warn('SIDEBAR_TAB_WINDOW_RETURN_TAB from non-main-window sender, dropped');
      throwIpcError('PERMISSION_DENIED', 'only the main window can return a global tab');
    }
    return controller.returnGlobalTab(id);
  });

  ipcMain.handle(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_CLOSE_FOR_TAB, (event, tabId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireId(tabId, 'tabId');
    const ownSlot = controller.slotForSender(event.sender);
    const ownsTab = ownSlot ? controller.slotOwnsTab(ownSlot, id) : false;
    if (!isMainWindowSender(event.sender) && !ownsTab) {
      log.warn('SIDEBAR_TAB_WINDOW_CLOSE_FOR_TAB from unrelated sender, dropped', { tabId: id });
      throwIpcError('PERMISSION_DENIED', 'sender does not own this tab');
    }
    controller.closeForTab(id);
  });

  // ── 弹出窗口自身 ─────────────────────────────────────────────────────

  ipcMain.handle(SIDEBAR_TAB_WINDOW_GET_ASSIGNMENT_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return controller.getAssignment(event.sender);
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_RENDERER_READY_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.markRendererReady(event.sender);
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_PRESENTATION_READY_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.markPresentationReady(event.sender);
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.markTeardownDone(event.sender);
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL, (event, rawRequest: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(rawRequest, 'merge-back request');
    const tabId = requireId(obj.tabId, 'tabId');
    const snapshot = parseReturnSnapshot(obj.snapshot);
    const pluginFilePreview = parseOptionalPluginFilePreview(
      obj.pluginFilePreview,
      'pluginFilePreview',
    );
    const slot = controller.slotForSender(event.sender);
    if (!slot || !controller.slotOwnsTab(slot, tabId)) {
      log.warn('SIDEBAR_TAB_WINDOW_MERGE_BACK from non-owner sender, ignored', { tabId });
      return;
    }
    if (pluginFilePreview) {
      controller.mergeBack(event.sender, tabId, snapshot, pluginFilePreview);
    } else {
      controller.mergeBack(event.sender, tabId, snapshot);
    }
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL, (event, rawRequest: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(rawRequest, 'adopt request');
    const tabId = requireId(obj.tabId, 'tabId');
    const sessionId = optionalNullableString(obj.sessionId, 'sessionId') ?? null;
    const topicKey = optionalNullableString(obj.topicKey, 'topicKey') ?? undefined;
    if (!controller.slotForSender(event.sender)) {
      log.warn('SIDEBAR_TAB_WINDOW_ADOPT_TAB from non-tab-window sender, ignored', { tabId });
      return false;
    }
    const snapshot = parseReturnSnapshot(obj.snapshot);
    return topicKey
      ? controller.adoptTab(event.sender, tabId, sessionId, snapshot, topicKey)
      : controller.adoptTab(event.sender, tabId, sessionId, snapshot);
  });

  ipcMain.handle(SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL, (event, rawTabId: unknown, rawTarget: unknown) => {
    assertTrustedAppRendererEvent(event);
    const tabId = requireId(rawTabId, 'tabId');
    const slot = controller.slotForSender(event.sender);
    const entry = controller.getState()[tabId];
    const sessionPrefix = 'bot-group:';
    const groupId = entry?.sessionId?.startsWith(sessionPrefix) ? entry.sessionId.slice(sessionPrefix.length) : '';
    if (!slot || !controller.slotOwnsTab(slot, tabId) || !groupId ||
        (entry.topicKey !== `group-thread-list:${groupId}` && !entry.topicKey?.startsWith(`group-thread:${groupId}:`))) {
      throwIpcError('PERMISSION_DENIED', 'sender does not own this group topic tab');
    }
    const target = requireObject(rawTarget, 'target');
    const main = getMainWindow();
    let sent: boolean;
    if (target.type === 'message') {
      sent = sendWindowDeepLink(main, { type: 'chat-message', groupId, messageId: requireId(target.messageId, 'messageId') });
    } else if (target.type === 'session') {
      const deviceId = optionalNullableString(target.deviceId, 'deviceId');
      sent = sendWindowDeepLink(main, { type: 'session', id: requireId(target.sessionId, 'sessionId'), ...(deviceId ? { deviceId } : {}) });
    } else {
      throwIpcError('INVALID_PARAMS', 'unknown group topic navigation target');
    }
    if (sent) focusMainWindow();
    return sent;
  });
}
