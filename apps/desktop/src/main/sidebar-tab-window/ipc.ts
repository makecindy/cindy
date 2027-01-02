import { ipcMain, type BrowserWindow } from 'electron';
import { SUBAGENT_PROVIDERS } from '@cindy/maker-shared/subagent-workspace';
import { isValidPluginResourceId } from '@cindy/plugin-protocol';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { createLogger } from '../logger.js';
import { focusMainWindow, sendWindowDeepLink } from '../deepLink.js';
import { hasActiveRsbNativePopupForTab } from '../rsb-browser-bridge/native-popup-surfaces.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireEnum, requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { parseGhostPreviewUrl } from '../../shared/ghost.js';
import { MAX_STATE_JSON_BYTES } from '../../shared/rightSidebarTabState.js';
import type { RsbWindowTabSnapshot } from '../../shared/rightSidebarWindow.js';
import type {
  SidebarTabReturnSnapshot,
  SidebarTabWindowContext,
  SidebarTabWindowFocusOptions,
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
import { parseRsbPluginPreview } from '../right-sidebar-window/ipc.js';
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

function parseOptionalStatePatch(raw: unknown, name: string): SidebarTabWindowFocusOptions['statePatch'] {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a plain object`);
  }
  const obj = requireObject(raw, name);
  if (Object.hasOwn(obj, 'pluginPreviewNavigation')) {
    if (Object.keys(obj).length !== 1) {
      throwIpcError('INVALID_PARAMS', 'Plugin preview focus requires only the navigation target');
    }
    const target = requireObject(obj.pluginPreviewNavigation, 'pluginPreviewNavigation');
    const sessionId = requireId(target.sessionId, 'pluginPreviewNavigation.sessionId');
    const url = requireString(target.url, 'pluginPreviewNavigation.url');
    const pluginPreview = parseRsbPluginPreview(target.pluginPreview);
    if (!parseGhostPreviewUrl(url)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin preview URL');
    }
    return { pluginPreviewNavigation: { sessionId, url, pluginPreview } };
  }
  if (Object.hasOwn(obj, 'selectedRunId') || Object.hasOwn(obj, 'selectedProvider')) {
    if (Object.keys(obj).length !== 2 || !Object.hasOwn(obj, 'selectedRunId') || !Object.hasOwn(obj, 'selectedProvider')) {
      throwIpcError('INVALID_PARAMS', 'Subagent focus requires only a run ID and provider');
    }
    return {
      selectedRunId: requireId(obj.selectedRunId, `${name}.selectedRunId`),
      selectedProvider: requireEnum(obj.selectedProvider, SUBAGENT_PROVIDERS, `${name}.selectedProvider`),
    };
  }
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

function parseOpenRequest(raw: unknown): SidebarTabWindowOpenRequest {
  const obj = requireObject(raw, 'open request');
  const topicKey = optionalNullableString(obj.topicKey, 'topicKey');
  const targetWindowId = optionalNullableString(obj.targetWindowId, 'targetWindowId');
  const position = parsePosition(obj.position);
  return {
    tabId: requireId(obj.tabId, 'tabId'),
    sessionId: optionalNullableString(obj.sessionId, 'sessionId') ?? null,
    context: parseContext(obj.context),
    handoff: parseHandoff(obj.handoff),
    ...(topicKey ? { topicKey } : {}),
    ...(targetWindowId ? { targetWindowId } : {}),
    ...(position ? { position } : {}),
  };
}

export function registerSidebarTabWindowIpc(opts: {
  controller: SidebarTabWindowsController;
  getMainWindow: () => BrowserWindow | null;
  isGroupSidebar?: (sender: Electron.WebContents) => boolean;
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
    const isGlobalPluginTab = request.sessionId === null && request.handoff === null && request.tabId.startsWith('g_');
    if (hasActiveRsbNativePopupForTab(event.sender, request.tabId, { includeUnknownOwnership: !isGlobalPluginTab })) {
      throwIpcError('PRECONDITION_FAILED', 'active browser popup must be completed or closed first');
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
    if (statePatch?.selectedRunId) {
      if (!isMainWindowSender(event.sender)) throwIpcError('PERMISSION_DENIED', 'Main window required');
      if (isAppSessionBoundaryPending()) return;
    }
    const navigation = statePatch?.pluginPreviewNavigation;
    if (navigation) {
      const { ownerStamp } = navigation.pluginPreview;
      const current = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || ownerStamp.dataOwnerId !== current.dataOwnerId ||
          ownerStamp.ownerGeneration !== current.ownerGeneration) return false;
    }
    const delivered = controller.focus(id, {
      userInitiated: !navigation && opts.userInitiated !== false,
      ...(statePatch ? { statePatch } : {}),
    });
    if (navigation) return delivered;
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
    const slot = controller.slotForSender(event.sender);
    if (!slot || !controller.slotOwnsTab(slot, tabId)) {
      log.warn('SIDEBAR_TAB_WINDOW_MERGE_BACK from non-owner sender, ignored', { tabId });
      return;
    }
    if (obj.phase !== undefined) {
      const phase = requireEnum(obj.phase, ['prepare', 'cancel'] as const, 'phase');
      controller.setReturning(tabId, phase === 'prepare');
      return;
    }
    controller.mergeBack(event.sender, tabId, snapshot);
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
    const target = requireObject(rawTarget, 'target');
    const ownsTopic = slot && controller.slotOwnsTab(slot, tabId) && groupId &&
      (entry.topicKey === `group-thread-list:${groupId}` || entry.topicKey?.startsWith(`group-thread:${groupId}:`));
    if (!ownsTopic && !(target.type === 'plugin' && opts.isGroupSidebar?.(event.sender))) {
      throwIpcError('PERMISSION_DENIED', 'sender does not own this group topic tab');
    }
    const main = getMainWindow();
    let sent: boolean;
    if (target.type === 'message') {
      sent = sendWindowDeepLink(main, { type: 'chat-message', groupId, messageId: requireId(target.messageId, 'messageId') });
    } else if (target.type === 'plugin' && isValidPluginResourceId(target.pluginId)) {
      sent = sendWindowDeepLink(main, { type: 'plugin', pluginId: target.pluginId });
    } else if (target.type === 'session') {
      const deviceId = optionalNullableString(target.deviceId, 'deviceId');
      const messageClientId = optionalNullableString(target.messageClientId, 'messageClientId');
      sent = sendWindowDeepLink(main, { type: 'session', id: requireId(target.sessionId, 'sessionId'), ...(deviceId ? { deviceId } : {}), ...(messageClientId ? { messageClientId } : {}) });
    } else {
      throwIpcError('INVALID_PARAMS', 'unknown group topic navigation target');
    }
    if (sent) focusMainWindow();
    return sent;
  });
}
