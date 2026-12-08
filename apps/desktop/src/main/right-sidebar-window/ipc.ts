import { ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import type { SubagentProvider } from '@cindy/maker-shared/subagent-workspace';

import { MAKER_INVOKE, MAKER_SEND } from '../maker-ipc/channels.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { requireEnum, requireObject, throwIpcError } from '../utils/ipcValidate.js';
import type {
  RsbWindowCommand,
  RsbWindowCommandRouteRequest,
  RsbWindowContext,
} from '../../shared/rightSidebarWindow.js';
import {
  MAX_STATE_JSON_BYTES,
} from '../../shared/rightSidebarTabState.js';
import {
  RSB_WINDOW_PRESENTATION_READY_CHANNEL,
  RSB_WINDOW_REFRESH_CONTEXT_CHANNEL,
  RSB_WINDOW_RENDERER_READY_CHANNEL,
  type RsbWindowPluginFilePreviewHandoff,
  type RsbWindowTabHandoff,
} from '../../shared/rightSidebarWindow.js';
import { parseConversationSearchJump } from '../../shared/conversationSearchJump.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { parsePluginViewUsageActivation } from '../../shared/pluginUsage.js';
import { hasActiveRsbNativePopupSurfaces } from '../rsb-browser-bridge/native-popup-surfaces.js';
import type { RsbWindowController } from './controller.js';

const log = createLogger('right-sidebar-window-ipc');
const SUBAGENT_PROVIDERS = [
  'claude-code',
  'codex',
  'pi',
] as const satisfies readonly SubagentProvider[];

const MAX_CONTEXT_SESSION_ID_LENGTH = 128;
const MAX_CONTEXT_PATH_LENGTH = 4096;

function parseContext(raw: unknown): RsbWindowContext {
  const r = requireObject(raw, 'context');
  const nullableString = (v: unknown, name: string, maxLength: number): string | null => {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string') throwIpcError('INVALID_PARAMS', `${name} must be string | null`);
    if (v.length > maxLength) {
      throwIpcError('INVALID_PARAMS', `${name} must be at most ${maxLength} characters`);
    }
    return v;
  };
  const optionalNullableString = (
    v: unknown,
    name: string,
    maxLength: number,
  ): string | null | undefined => {
    if (v === undefined) return undefined;
    return nullableString(v, name, maxLength);
  };
  if (typeof r.available !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'available must be boolean');
  }
  if (r.subagentsAvailable !== undefined && typeof r.subagentsAvailable !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'subagentsAvailable must be boolean when provided');
  }
  const deviceLinkDeviceId = optionalNullableString(
    r.deviceLinkDeviceId,
    'deviceLinkDeviceId',
    MAX_CONTEXT_SESSION_ID_LENGTH,
  );
  const botOwner = r.botOwner === undefined || r.botOwner === null
    ? r.botOwner
    : requireObject(r.botOwner, 'botOwner');
  if (botOwner && (typeof botOwner.botId !== 'string' || !botOwner.botId ||
      botOwner.botId.length > MAX_CONTEXT_SESSION_ID_LENGTH || typeof botOwner.canonical !== 'boolean')) {
    throwIpcError('INVALID_PARAMS', 'botOwner must contain a valid botId and canonical flag');
  }
  return {
    sessionId: nullableString(r.sessionId, 'sessionId', MAX_CONTEXT_SESSION_ID_LENGTH),
    workdir: nullableString(r.workdir, 'workdir', MAX_CONTEXT_PATH_LENGTH),
    remoteHostId: nullableString(r.remoteHostId, 'remoteHostId', MAX_CONTEXT_SESSION_ID_LENGTH),
    ...(deviceLinkDeviceId === undefined ? {} : { deviceLinkDeviceId }),
    ...(r.subagentsAvailable === undefined
      ? {}
      : { subagentsAvailable: r.subagentsAvailable }),
    ...(botOwner === undefined ? {} : { botOwner: botOwner === null ? null : {
      botId: botOwner.botId as string, canonical: botOwner.canonical as boolean,
    } }),
    available: r.available,
  };
}

function parsePluginFileOpenerAuth(raw: unknown) {
  if (raw === undefined) return undefined;
  const auth = requireObject(raw, 'command.fileOpenerAuth');
  if (
    typeof auth.filePath !== 'string' ||
    auth.filePath.length === 0 ||
    auth.filePath.length > MAX_CONTEXT_PATH_LENGTH ||
    (auth.workingDir !== undefined &&
      (typeof auth.workingDir !== 'string' ||
        auth.workingDir.length === 0 ||
        auth.workingDir.length > MAX_CONTEXT_PATH_LENGTH)) ||
    !isDataOwnerPushStamp(auth.ownerStamp) ||
    typeof auth.approvalToken !== 'string' ||
    auth.approvalToken.length === 0 ||
    auth.approvalToken.length > 256 ||
    (auth.prefRevision !== undefined &&
      (typeof auth.prefRevision !== 'number' ||
        !Number.isSafeInteger(auth.prefRevision) ||
        auth.prefRevision < 0)) ||
    (auth.prefEpoch !== undefined &&
      (typeof auth.prefEpoch !== 'string' ||
        auth.prefEpoch.length === 0 ||
        auth.prefEpoch.length > 128))
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin file opener authorization context');
  }
  const { dataOwnerId, ownerGeneration } = auth.ownerStamp;
  return {
    filePath: auth.filePath,
    ...(auth.workingDir !== undefined ? { workingDir: auth.workingDir } : {}),
    ownerStamp: { dataOwnerId, ownerGeneration },
    approvalToken: auth.approvalToken,
    ...(auth.prefRevision !== undefined ? { prefRevision: auth.prefRevision } : {}),
    ...(auth.prefEpoch !== undefined ? { prefEpoch: auth.prefEpoch } : {}),
  };
}

function assertFileOpenerInputMatchesAuth(
  resourceInput: Record<string, unknown> | undefined,
  filePath: string,
): void {
  if (resourceInput === undefined) return;
  const keys = Object.keys(resourceInput);
  if (
    keys.length !== 2 ||
    !keys.every((key) => key === 'path' || key === 'filePath') ||
    resourceInput.filePath !== filePath ||
    typeof resourceInput.path !== 'string' ||
    resourceInput.path.length === 0
  ) {
    throwIpcError('INVALID_PARAMS', 'Plugin file opener resourceInput must match authorized filePath');
  }
}

function parsePluginResource(r: Record<string, unknown>) {
  if (typeof r.instanceId !== 'string' || !r.instanceId || r.instanceId.length > 256)
    throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
  if (r.resourceViewId !== undefined && (typeof r.resourceViewId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(r.resourceViewId)))
    throwIpcError('INVALID_PARAMS', 'Invalid plugin resource view');
  if (r.resourceInput !== undefined && (!r.resourceInput || typeof r.resourceInput !== 'object' || Array.isArray(r.resourceInput) ||
    Buffer.byteLength(JSON.stringify(r.resourceInput), 'utf8') > MAX_STATE_JSON_BYTES)) throwIpcError('INVALID_PARAMS', 'Invalid plugin resource input');
  if (r.fileOpenerAuth !== undefined && r.resourceViewId === undefined)
    throwIpcError('INVALID_PARAMS', 'Plugin file opener authorization requires a resource view');
  const fileOpenerAuth = parsePluginFileOpenerAuth(r.fileOpenerAuth);
  if (fileOpenerAuth !== undefined) {
    assertFileOpenerInputMatchesAuth(
      r.resourceInput as Record<string, unknown> | undefined,
      fileOpenerAuth.filePath,
    );
  }
  return { instanceId: r.instanceId,
    ...(r.resourceViewId === undefined ? {} : { resourceViewId: r.resourceViewId as string }),
    ...(r.resourceInput === undefined ? {} : { resourceInput: r.resourceInput as Record<string, unknown> }),
    ...(fileOpenerAuth === undefined ? {} : { fileOpenerAuth }) };
}

function parseCommand(raw: unknown): RsbWindowCommand {
  const r = requireObject(raw, 'command');
  if (r.type === 'open-plugin-view') {
    if (r.sessionId !== undefined || r.resourceViewId === undefined)
      throwIpcError('INVALID_PARAMS', 'Global plugin views require a resource and no task');
    return { type: 'open-plugin-view', ...parsePluginResource(r), resourceViewId: r.resourceViewId as string };
  }
  if (
    typeof r.sessionId !== 'string' ||
    r.sessionId.length === 0 ||
    r.sessionId.length > 128
  ) {
    throwIpcError('INVALID_PARAMS', 'command.sessionId must be a 1–128 character string');
  }
  if (r.type === 'open-terminal') {
    return { type: 'open-terminal', sessionId: r.sessionId };
  }
  if (r.type === 'toggle-review-tab') {
    return { type: 'toggle-review-tab', sessionId: r.sessionId };
  }
  if (r.type === 'open-web-browser' || r.type === 'open-mail-preview') {
    if (typeof r.url !== 'string' || r.url.length === 0) {
      throwIpcError('INVALID_PARAMS', 'command.url required');
    }
    if (r.type === 'open-mail-preview' || r.pluginPreview === undefined) {
      return { type: r.type, sessionId: r.sessionId, url: r.url };
    }
    const preview = requireObject(r.pluginPreview, 'command.pluginPreview');
    if (!isPluginInstanceKey(preview.instanceId) || !isDataOwnerPushStamp(preview.ownerStamp) ||
        (preview.reuseExisting !== undefined && preview.reuseExisting !== true)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin preview context');
    }
    const { dataOwnerId, ownerGeneration } = preview.ownerStamp;
    return {
      type: r.type, sessionId: r.sessionId, url: r.url,
      pluginPreview: {
        instanceId: preview.instanceId,
        ownerStamp: { dataOwnerId, ownerGeneration },
        ...(preview.reuseExisting === true ? { reuseExisting: true } : {}),
      },
    };
  }
  if (r.type === 'open-mail-card') {
    if (typeof r.callId !== 'string' || !r.callId || r.callId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'command.callId must be a 1–128 character string');
    }
    return { type: r.type, sessionId: r.sessionId, callId: r.callId };
  }
  if (r.type === 'ensure-orca-workers-tab') {
    const hasFocusWorkerSessionId =
      Object.prototype.hasOwnProperty.call(r, 'focusWorkerSessionId') &&
      r.focusWorkerSessionId !== undefined;
    if (
      hasFocusWorkerSessionId &&
      r.focusWorkerSessionId !== null &&
      typeof r.focusWorkerSessionId !== 'string'
    ) {
      throwIpcError('INVALID_PARAMS', 'command.focusWorkerSessionId must be string | null');
    }
    if (r.focusTab !== undefined && typeof r.focusTab !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'command.focusTab must be boolean');
    }
    const hasSearchJump =
      Object.prototype.hasOwnProperty.call(r, 'searchJump') && r.searchJump !== undefined;
    const searchJump = parseConversationSearchJump(r.searchJump);
    if (hasSearchJump && r.searchJump !== null && !searchJump) {
      throwIpcError('INVALID_PARAMS', 'command.searchJump must be a conversation-search payload');
    }
    const focusWorkerSessionId = r.focusWorkerSessionId as string | null;
    return {
      type: 'ensure-orca-workers-tab',
      sessionId: r.sessionId,
      ...(hasFocusWorkerSessionId ? { focusWorkerSessionId } : {}),
      ...(hasSearchJump ? { searchJump } : {}),
      focusTab: r.focusTab === true,
    };
  }
  if (r.type === 'close-orca-workers-tab') {
    return { type: 'close-orca-workers-tab', sessionId: r.sessionId };
  }
  if (r.type === 'open-plugin-task') {
    const path = r.resourceWorkingDir;
    if (path !== undefined && (typeof path !== 'string' || !path || path.length > MAX_CONTEXT_PATH_LENGTH || !r.resourceViewId))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin resource working directory');
    const resource = parsePluginResource(r);
    const activation = parsePluginViewUsageActivation(r.usageActivation);
    const owner = getActiveDataOwnerPushStamp();
    const acceptedActivation = activation?.kind === 'task-view' && activation.instanceId === resource.instanceId &&
      !isAppSessionBoundaryPending() && activation.owner.dataOwnerId === owner.dataOwnerId &&
      activation.owner.ownerGeneration === owner.ownerGeneration ? activation : undefined;
    return { type: 'open-plugin-task', sessionId: r.sessionId, ...resource,
      ...(path === undefined ? {} : { resourceWorkingDir: path }),
      ...(acceptedActivation ? { usageActivation: acceptedActivation } : {}) };
  }
  if (r.type === 'open-background-tasks-tab') {
    const hasFocusTaskId =
      Object.prototype.hasOwnProperty.call(r, 'focusTaskId') && r.focusTaskId !== undefined;
    if (hasFocusTaskId && r.focusTaskId !== null && typeof r.focusTaskId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'command.focusTaskId must be string | null');
    }
    return {
      type: 'open-background-tasks-tab',
      sessionId: r.sessionId,
      ...(hasFocusTaskId ? { focusTaskId: r.focusTaskId as string | null } : {}),
    };
  }
  if (r.type === 'open-subagents-tab') {
    const hasFocusRunId =
      Object.prototype.hasOwnProperty.call(r, 'focusRunId') && r.focusRunId !== undefined;
    const hasFocusProvider =
      Object.prototype.hasOwnProperty.call(r, 'focusProvider') && r.focusProvider !== undefined;
    if (hasFocusRunId && r.focusRunId !== null && typeof r.focusRunId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'command.focusRunId must be string | null');
    }
    const focusProvider = r.focusProvider === null || !hasFocusProvider
      ? r.focusProvider as null | undefined
      : requireEnum(r.focusProvider, SUBAGENT_PROVIDERS, 'command.focusProvider');
    const hasRunFocus = typeof r.focusRunId === 'string' && r.focusRunId.length > 0;
    const hasProviderFocus = typeof focusProvider === 'string';
    if (hasRunFocus !== hasProviderFocus) {
      throwIpcError(
        'INVALID_PARAMS',
        'command.focusRunId and command.focusProvider must be provided together',
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(r, 'focusTab') &&
      r.focusTab !== undefined &&
      typeof r.focusTab !== 'boolean'
    ) {
      throwIpcError('INVALID_PARAMS', 'command.focusTab must be boolean');
    }
    if (
      Object.prototype.hasOwnProperty.call(r, 'revealSidebar') &&
      r.revealSidebar !== undefined &&
      typeof r.revealSidebar !== 'boolean'
    ) {
      throwIpcError('INVALID_PARAMS', 'command.revealSidebar must be boolean');
    }
    return {
      type: 'open-subagents-tab',
      sessionId: r.sessionId,
      ...(hasFocusRunId ? { focusRunId: r.focusRunId as string | null } : {}),
      ...(hasFocusProvider ? { focusProvider } : {}),
      ...(typeof r.focusTab === 'boolean' ? { focusTab: r.focusTab } : {}),
      ...(typeof r.revealSidebar === 'boolean' ? { revealSidebar: r.revealSidebar } : {}),
    };
  }
  if (r.type === 'open-turn-review') {
    if (
      !Array.isArray(r.changeSetIds)
      || r.changeSetIds.length === 0
      || r.changeSetIds.length > 16
      || r.changeSetIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256)
    ) {
      throwIpcError('INVALID_PARAMS', 'command.changeSetIds must contain 1-16 ids');
    }
    if (r.selectedPath !== undefined && r.selectedPath !== null && typeof r.selectedPath !== 'string') {
      throwIpcError('INVALID_PARAMS', 'command.selectedPath must be string | null');
    }
    if (
      r.selectedDiffId !== undefined
      && r.selectedDiffId !== null
      && (typeof r.selectedDiffId !== 'string' || r.selectedDiffId.length > 512)
    ) {
      throwIpcError('INVALID_PARAMS', 'command.selectedDiffId must be string | null');
    }
    if (typeof r.requestNonce !== 'number' || !Number.isSafeInteger(r.requestNonce)) {
      throwIpcError('INVALID_PARAMS', 'command.requestNonce must be an integer');
    }
    if (
      r.hostSessionId !== undefined
      && r.hostSessionId !== null
      && (typeof r.hostSessionId !== 'string' || r.hostSessionId.length === 0 || r.hostSessionId.length > 256)
    ) {
      throwIpcError('INVALID_PARAMS', 'command.hostSessionId must be string | null');
    }
    return {
      type: 'open-turn-review',
      sessionId: r.sessionId,
      changeSetIds: r.changeSetIds as string[],
      selectedDiffId: typeof r.selectedDiffId === 'string' ? r.selectedDiffId : null,
      selectedPath: typeof r.selectedPath === 'string' ? r.selectedPath : null,
      requestNonce: r.requestNonce,
      hostSessionId: typeof r.hostSessionId === 'string' ? r.hostSessionId : null,
    };
  }
  if (r.type === 'open-file-browser') {
    if (r.targetKind === 'external-file') {
      if (typeof r.absPath !== 'string' || r.absPath.length === 0) {
        throwIpcError('INVALID_PARAMS', 'command.absPath required');
      }
      return {
        type: 'open-file-browser',
        sessionId: r.sessionId,
        absPath: r.absPath,
        targetKind: 'external-file',
      };
    }
    if (typeof r.relPath !== 'string' || r.relPath.length === 0) {
      throwIpcError('INVALID_PARAMS', 'command.relPath required');
    }
    if (r.targetKind !== 'file' && r.targetKind !== 'directory') {
      throwIpcError(
        'INVALID_PARAMS',
        'command.targetKind must be file | directory | external-file',
      );
    }
    return {
      type: 'open-file-browser',
      sessionId: r.sessionId,
      relPath: r.relPath,
      targetKind: r.targetKind,
    };
  }
  throwIpcError('INVALID_PARAMS', `unknown rsb-window command type: ${String(r.type)}`);
}

function parseCommandRouteRequest(raw: unknown): RsbWindowCommandRouteRequest {
  const request = requireObject(raw, 'request');
  if (typeof request.allowOpen !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'request.allowOpen required (boolean)');
  }
  if (request.userInitiated !== undefined && typeof request.userInitiated !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'request.userInitiated must be boolean');
  }
  const command = parseCommand(request.command);
  const userInitiated = command.type === 'open-web-browser' && command.pluginPreview
    ? false : request.userInitiated;
  return {
    command,
    allowOpen: request.allowOpen,
    ...(userInitiated === undefined ? {} : { userInitiated }),
  };
}

function parseOpenOptions(raw: unknown): { userInitiated: boolean; sessionId?: string } {
  if (raw === undefined || raw === null) return { userInitiated: true };
  const r = requireObject(raw, 'options');
  if (r.userInitiated !== undefined && typeof r.userInitiated !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'options.userInitiated must be boolean');
  }
  if (
    r.sessionId !== undefined &&
    (typeof r.sessionId !== 'string' || r.sessionId.length === 0 || r.sessionId.length > 128)
  ) {
    throwIpcError('INVALID_PARAMS', 'options.sessionId must be a 1–128 character string');
  }
  return {
    userInitiated: r.userInitiated !== false,
    ...(typeof r.sessionId === 'string' ? { sessionId: r.sessionId } : {}),
  };
}

const MAX_HANDOFF_SNAPSHOTS = 8;
const MAX_HANDOFF_TABS = 20;
const MAX_HANDOFF_STRING_LENGTH = 512;

function parseTabHandoff(raw: unknown): RsbWindowTabHandoff | undefined {
  if (raw === undefined) return undefined;
  const root = requireObject(raw, 'tab handoff');
  if (!Array.isArray(root.snapshots) || root.snapshots.length > MAX_HANDOFF_SNAPSHOTS) {
    throwIpcError('INVALID_PARAMS', 'tab handoff snapshots must be an array');
  }
  const snapshots = root.snapshots.map((rawSnapshot, snapshotIndex) => {
    const snapshot = requireObject(rawSnapshot, `tab handoff snapshots[${snapshotIndex}]`);
    const sessionId = snapshot.sessionId;
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      sessionId.length > MAX_HANDOFF_STRING_LENGTH
    ) {
      throwIpcError('INVALID_PARAMS', 'tab handoff sessionId is invalid');
    }
    if (snapshot.persistable !== false) {
      throwIpcError('INVALID_PARAMS', 'tab handoff snapshot must be non-persistable');
    }
    if (!Array.isArray(snapshot.tabs) || snapshot.tabs.length > MAX_HANDOFF_TABS) {
      throwIpcError('INVALID_PARAMS', 'tab handoff tabs must be an array');
    }
    const activeTabId = snapshot.activeTabId;
    if (activeTabId !== null && (typeof activeTabId !== 'string' || activeTabId.length > MAX_HANDOFF_STRING_LENGTH)) {
      throwIpcError('INVALID_PARAMS', 'tab handoff activeTabId is invalid');
    }
    const tabs = snapshot.tabs.map((rawTab, tabIndex) => {
      const tab = requireObject(rawTab, `tab handoff tabs[${tabIndex}]`);
      if (
        typeof tab.id !== 'string' ||
        tab.id.length === 0 ||
        tab.id.length > MAX_HANDOFF_STRING_LENGTH ||
        typeof tab.kind !== 'string' ||
        tab.kind.length === 0 ||
        tab.kind.length > MAX_HANDOFF_STRING_LENGTH
      ) {
        throwIpcError('INVALID_PARAMS', 'tab handoff tab identity is invalid');
      }
      let stateJson: string | undefined;
      try {
        stateJson = JSON.stringify(tab.state);
      } catch {
        throwIpcError('INVALID_PARAMS', 'tab handoff tab state is not JSON-serializable');
      }
      if (typeof stateJson !== 'string' || Buffer.byteLength(stateJson, 'utf8') > MAX_STATE_JSON_BYTES) {
        throwIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', 'tab handoff tab state is too large');
      }
      return { id: tab.id, kind: tab.kind, state: tab.state };
    });
    return { sessionId, tabs, activeTabId, persistable: false };
  });
  const pluginFilePreviews = parseTabHandoffPluginFilePreviews(root.pluginFilePreviews);
  return {
    snapshots,
    ...(pluginFilePreviews && pluginFilePreviews.length > 0 ? { pluginFilePreviews } : {}),
  };
}

export function parseTabHandoffPluginFilePreviews(
  raw: unknown,
): RsbWindowPluginFilePreviewHandoff[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_HANDOFF_TABS) {
    throwIpcError('INVALID_PARAMS', 'tab handoff pluginFilePreviews must be an array');
  }
  return raw.map((rawItem, index) => {
    const item = requireObject(rawItem, `tab handoff pluginFilePreviews[${index}]`);
    const scope = requireEnum(item.scope, ['global', 'task'] as const, 'pluginFilePreview.scope');
    let sessionId: string | null = null;
    if (scope === 'task') {
      if (
        typeof item.sessionId !== 'string' ||
        item.sessionId.length === 0 ||
        item.sessionId.length > MAX_CONTEXT_SESSION_ID_LENGTH
      ) {
        throwIpcError('INVALID_PARAMS', 'task pluginFilePreview requires a valid sessionId');
      }
      sessionId = item.sessionId;
    } else if (item.sessionId !== null && item.sessionId !== undefined) {
      throwIpcError('INVALID_PARAMS', 'global pluginFilePreview must not include sessionId');
    }
    if (typeof item.instanceId !== 'string' || !item.instanceId || item.instanceId.length > 256) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin instance in tab handoff');
    }
    if (
      typeof item.resourceViewId !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(item.resourceViewId)
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin resource view in tab handoff');
    }
    if (item.fileOpenerAuth === undefined) {
      throwIpcError('INVALID_PARAMS', 'tab handoff pluginFilePreview requires fileOpenerAuth');
    }
    const fileOpenerAuth = parsePluginFileOpenerAuth(item.fileOpenerAuth);
    if (!fileOpenerAuth) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin file opener authorization context');
    }
    if (
      !item.resourceInput ||
      typeof item.resourceInput !== 'object' ||
      Array.isArray(item.resourceInput) ||
      Buffer.byteLength(JSON.stringify(item.resourceInput), 'utf8') > MAX_STATE_JSON_BYTES
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin resource input in tab handoff');
    }
    const resourceInput = item.resourceInput as Record<string, unknown>;
    assertFileOpenerInputMatchesAuth(resourceInput, fileOpenerAuth.filePath);
    return {
      sessionId,
      instanceId: item.instanceId,
      resourceViewId: item.resourceViewId,
      scope,
      resourceInput,
      fileOpenerAuth,
    };
  });
}

export function registerRsbWindowIpc(opts: {
  controller: RsbWindowController;
  getMainWindow: () => BrowserWindow | null;
}): void {
  const { controller, getMainWindow } = opts;

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_GET_STATE, () => controller.getState());

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_OPEN, (event, payload: unknown) => {
    const options = parseOpenOptions(payload);
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents) {
      log.warn('RSB_WINDOW_OPEN from non-main-window sender, dropped');
      return;
    }
    controller.open(options);
  });

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_CLOSE, () => {
    if (hasActiveRsbNativePopupSurfaces()) {
      throwIpcError('PRECONDITION_FAILED', 'active browser popup must be completed or closed first');
    }
    controller.close();
  });

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_SET_DETACHED, (event, detached: unknown, rawHandoff: unknown) => {
    if (typeof detached !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'detached required (boolean)');
    }
    const handoff = parseTabHandoff(rawHandoff);
    if (handoff) {
      const main = getMainWindow();
      const sidebarWc = controller.getSidebarWebContents();
      const validSender = detached
        ? Boolean(main && !main.isDestroyed() && event.sender === main.webContents)
        : Boolean(sidebarWc && event.sender === sidebarWc);
      if (!validSender) {
        throwIpcError(
          'PERMISSION_DENIED',
          detached
            ? 'tab handoff sender is not the main window'
            : 'tab handoff sender is not the detached sidebar',
        );
      }
    }
    if (detached !== controller.getState().detached && hasActiveRsbNativePopupSurfaces()) {
      throwIpcError('PRECONDITION_FAILED', 'active browser popup must be completed or closed first');
    }
    return controller.setDetached(detached, handoff);
  });

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_GET_CONTEXT, () => controller.getContext());

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_READY, (event) => {
    const sidebarWc = controller.getSidebarWebContents();
    if (!sidebarWc || event.sender !== sidebarWc) {
      log.warn('RSB_WINDOW_READY from non-sidebar sender, ignored');
      return;
    }
    controller.markRendererReady(event.sender);
  });

  ipcMain.handle(RSB_WINDOW_RENDERER_READY_CHANNEL, (event) => {
    const sidebarWc = controller.getSidebarWebContents();
    if (!sidebarWc || event.sender !== sidebarWc) {
      log.warn('RSB_WINDOW_RENDERER_READY from non-sidebar sender, ignored');
      return;
    }
    controller.markRendererReady(event.sender);
  });

  ipcMain.handle(RSB_WINDOW_PRESENTATION_READY_CHANNEL, (event) => {
    const sidebarWc = controller.getSidebarWebContents();
    if (!sidebarWc || event.sender !== sidebarWc) {
      log.warn('RSB_WINDOW_PRESENTATION_READY from non-sidebar sender, ignored');
      return;
    }
    controller.markPresentationReady(event.sender);
  });

  ipcMain.handle(RSB_WINDOW_REFRESH_CONTEXT_CHANNEL, (event) => {
    const sidebarWc = controller.getSidebarWebContents();
    if (!sidebarWc || event.sender !== sidebarWc) {
      log.warn('RSB_WINDOW_REFRESH_CONTEXT from non-sidebar sender, ignored');
      return;
    }
    controller.refreshContext(event.sender);
  });

  ipcMain.handle(MAKER_INVOKE.RSB_WINDOW_SEND_COMMAND, async (event, payload: unknown) => {
    const request = parseCommandRouteRequest(payload);
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents) {
      log.warn('RSB_WINDOW_SEND_COMMAND from non-main-window sender, dropped');
      return 'stale-context';
    }
    if (request.command.type === 'open-web-browser' && request.command.pluginPreview) {
      const { ownerStamp } = request.command.pluginPreview;
      const current = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || ownerStamp.dataOwnerId !== current.dataOwnerId ||
          ownerStamp.ownerGeneration !== current.ownerGeneration) return 'stale-context';
    }
    return controller.routeCommand(request);
  });

  ipcMain.on(MAKER_SEND.RSB_WINDOW_SET_CONTEXT, (event, payload: unknown) => {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents) {
      log.warn('RSB_WINDOW_SET_CONTEXT from non-main-window sender, dropped');
      return;
    }
    try {
      controller.setContext(parseContext(payload));
    } catch (err) {
      log.warn('invalid RSB_WINDOW_SET_CONTEXT payload dropped', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
