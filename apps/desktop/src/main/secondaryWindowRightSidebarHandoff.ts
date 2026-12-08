import type { BrowserWindow } from 'electron';

import { MAX_STATE_JSON_BYTES } from '../shared/rightSidebarTabState.js';
import type {
  RsbWindowPluginFilePreviewHandoff,
  RsbWindowTabSnapshot,
} from '../shared/rightSidebarWindow.js';
import {
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
  type SecondaryWindowRightSidebarClaimResult,
  type SecondaryWindowRightSidebarHandoffPayload,
  type SecondaryWindowYieldRightSidebarPayload,
} from '../shared/secondaryWindow.js';
import { parseTabHandoffPluginFilePreviews } from './right-sidebar-window/ipc.js';
import { requireObject, throwIpcError } from './utils/ipcValidate.js';

const MAX_SESSION_ID_LENGTH = 128;
const MAX_HANDOFF_TABS = 20;

interface ArmedSecondaryWindowState {
  bootSession: string;
  claimed: boolean;
  claimedSessionId: string | null;
  pendingBySession: Map<string, SecondaryWindowRightSidebarClaimResult>;
  detachedBySession: Map<string, { win: BrowserWindow; received: boolean }>;
}

export interface SecondaryWindowRightSidebarCoordinatorDeps {
  getLiveAppContentWindows: () => readonly BrowserWindow[];
  sendToWindow: (win: BrowserWindow, channel: string, payload: unknown) => void;
  getDetachedSidebarForSession?: (sessionId: string) => BrowserWindow | null;
  closeDetachedSidebarForSession?: (sessionId: string) => boolean;
}

function isDirectSessionIdTarget(bootSession: string): boolean {
  const trimmed = bootSession.trim();
  return trimmed.length > 0 && !trimmed.startsWith('/');
}

function isBlankNewTaskTarget(bootSession: string): boolean {
  const trimmed = bootSession.trim();
  return trimmed === '/cc-agent/new' || trimmed.startsWith('/cc-agent/new?');
}

export function parseClaimRightSidebarSessionId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throwIpcError('INVALID_PARAMS', 'sessionId must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) {
    throwIpcError('INVALID_PARAMS', `sessionId must be 1-${MAX_SESSION_ID_LENGTH} characters`);
  }
  return trimmed;
}

function parseOptionalTabSnapshot(
  raw: unknown,
  expectedSessionId: string,
): RsbWindowTabSnapshot | null {
  if (raw === null || raw === undefined) return null;
  const obj = requireObject(raw, 'snapshot');
  if (obj.persistable !== false) {
    throwIpcError('INVALID_PARAMS', 'snapshot must be non-persistable');
  }
  if (typeof obj.sessionId !== 'string' || obj.sessionId !== expectedSessionId) {
    throwIpcError('INVALID_PARAMS', 'snapshot.sessionId must match sessionId');
  }
  if (obj.activeTabId !== null && typeof obj.activeTabId !== 'string') {
    throwIpcError('INVALID_PARAMS', 'snapshot.activeTabId must be string | null');
  }
  if (!Array.isArray(obj.tabs) || obj.tabs.length > MAX_HANDOFF_TABS) {
    throwIpcError('INVALID_PARAMS', `snapshot.tabs must be an array of at most ${MAX_HANDOFF_TABS} tabs`);
  }
  const tabs: RsbWindowTabSnapshot['tabs'] = [];
  for (const item of obj.tabs) {
    const tab = requireObject(item, 'snapshot.tab');
    if (typeof tab.id !== 'string' || !tab.id || tab.id.length > MAX_SESSION_ID_LENGTH) {
      throwIpcError('INVALID_PARAMS', 'snapshot.tab.id invalid');
    }
    if (typeof tab.kind !== 'string' || !tab.kind || tab.kind.length > 64) {
      throwIpcError('INVALID_PARAMS', 'snapshot.tab.kind invalid');
    }
    if (tab.state !== undefined) {
      let json: string | undefined;
      try {
        json = JSON.stringify(tab.state);
      } catch {
        throwIpcError('INVALID_PARAMS', 'snapshot.tab.state must be JSON-serializable');
      }
      if (json !== undefined && Buffer.byteLength(json, 'utf8') > MAX_STATE_JSON_BYTES) {
        throwIpcError('INVALID_PARAMS', 'snapshot.tab.state exceeds size limit');
      }
    }
    tabs.push({ id: tab.id, kind: tab.kind, state: tab.state });
  }
  return {
    sessionId: expectedSessionId,
    tabs,
    activeTabId: obj.activeTabId as string | null,
    persistable: false,
  };
}

export function parseRightSidebarHandoffPayload(
  raw: unknown,
): SecondaryWindowRightSidebarHandoffPayload {
  const obj = requireObject(raw, 'handoff');
  if (
    typeof obj.targetWindowId !== 'number' ||
    !Number.isSafeInteger(obj.targetWindowId) ||
    obj.targetWindowId <= 0
  ) {
    throwIpcError('INVALID_PARAMS', 'targetWindowId must be a positive integer');
  }
  const sessionId = parseClaimRightSidebarSessionId(obj.sessionId);
  if (typeof obj.reveal !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'reveal must be boolean');
  }
  const snapshot = parseOptionalTabSnapshot(obj.snapshot, sessionId);
  const pluginFilePreviews = parseTabHandoffPluginFilePreviews(obj.pluginFilePreviews);
  if (pluginFilePreviews) {
    for (const preview of pluginFilePreviews) {
      if (preview.scope !== 'task' || preview.sessionId !== sessionId) {
        throwIpcError(
          'INVALID_PARAMS',
          'secondary window handoff pluginFilePreviews must be task-scoped to sessionId',
        );
      }
    }
  }
  return {
    targetWindowId: obj.targetWindowId,
    sessionId,
    reveal: obj.reveal,
    snapshot,
    ...(pluginFilePreviews && pluginFilePreviews.length > 0 ? { pluginFilePreviews } : {}),
  };
}

export class SecondaryWindowRightSidebarCoordinator {
  private readonly windowsById = new Map<number, BrowserWindow>();
  private readonly armed = new WeakMap<BrowserWindow, ArmedSecondaryWindowState>();

  constructor(private deps: SecondaryWindowRightSidebarCoordinatorDeps) {}

  configure(deps: Partial<SecondaryWindowRightSidebarCoordinatorDeps>): void {
    this.deps = { ...this.deps, ...deps };
  }

  onSecondaryWindowOpened(targetWin: BrowserWindow, bootSession: string): void {
    if (targetWin.isDestroyed() || isBlankNewTaskTarget(bootSession)) return;
    const state: ArmedSecondaryWindowState = {
      bootSession,
      claimed: false,
      claimedSessionId: null,
      pendingBySession: new Map(),
      detachedBySession: new Map(),
    };
    this.armed.set(targetWin, state);
    if (typeof targetWin.id === 'number') {
      this.windowsById.set(targetWin.id, targetWin);
      targetWin.once('closed', () => {
        if (this.windowsById.get(targetWin.id) === targetWin) {
          this.windowsById.delete(targetWin.id);
        }
        this.armed.delete(targetWin);
      });
    }

    if (!isDirectSessionIdTarget(bootSession)) return;
    this.requestYield(targetWin, state, bootSession);
  }

  receiveHandoffFromWindow(
    senderWin: BrowserWindow | null,
    payload: SecondaryWindowRightSidebarHandoffPayload,
  ): boolean {
    if (!senderWin || senderWin.isDestroyed()) return false;
    const targetWin = this.windowsById.get(payload.targetWindowId);
    if (!targetWin || targetWin.isDestroyed() || targetWin === senderWin) return false;
    const state = this.armed.get(targetWin);
    if (!state) return false;

    const expectedSessionId = state.claimed ? state.claimedSessionId : state.bootSession;
    if (expectedSessionId !== payload.sessionId) return false;

    const detached = state.detachedBySession.get(payload.sessionId);
    if (detached) {
      if (detached.win !== senderWin || detached.received) return false;
      detached.received = true;
      if (this.deps.getDetachedSidebarForSession?.(payload.sessionId) === senderWin) {
        this.deps.closeDetachedSidebarForSession?.(payload.sessionId);
      }
    } else if (!this.deps.getLiveAppContentWindows().includes(senderWin)) {
      return false;
    }

    const snapshot = payload.snapshot ?? null;
    const pluginFilePreviews =
      payload.pluginFilePreviews && payload.pluginFilePreviews.length > 0
        ? payload.pluginFilePreviews
        : undefined;
    if (!state.claimed) {
      this.mergePending(state, payload.sessionId, payload.reveal, snapshot, pluginFilePreviews);
      return true;
    }
    this.deps.sendToWindow(targetWin, SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, {
      targetWindowId: payload.targetWindowId,
      sessionId: payload.sessionId,
      reveal: payload.reveal,
      snapshot,
      ...(pluginFilePreviews ? { pluginFilePreviews } : {}),
    } satisfies SecondaryWindowRightSidebarHandoffPayload);
    return true;
  }

  claimForSecondaryWindow(
    senderWin: BrowserWindow | null,
    sessionId: string,
  ): SecondaryWindowRightSidebarClaimResult {
    if (!senderWin || senderWin.isDestroyed()) return { reveal: false, snapshot: null };
    const state = this.armed.get(senderWin);
    if (!state || state.claimed) return { reveal: false, snapshot: null };

    state.claimed = true;
    state.claimedSessionId = sessionId;

    if (!isDirectSessionIdTarget(state.bootSession) || state.bootSession !== sessionId) {
      this.requestYield(senderWin, state, sessionId);
    }

    const pending = state.pendingBySession.get(sessionId) ?? { reveal: false, snapshot: null };
    state.pendingBySession.clear();
    return pending;
  }

  resetForTests(): void {
    this.windowsById.clear();
  }

  private mergePending(
    state: ArmedSecondaryWindowState,
    sessionId: string,
    reveal: boolean,
    snapshot: RsbWindowTabSnapshot | null,
    pluginFilePreviews?: readonly RsbWindowPluginFilePreviewHandoff[],
  ): void {
    const existing = state.pendingBySession.get(sessionId);
    let mergedPreviews = existing?.pluginFilePreviews;
    if (pluginFilePreviews && pluginFilePreviews.length > 0) {
      const byView = new Map<string, RsbWindowPluginFilePreviewHandoff>();
      for (const item of existing?.pluginFilePreviews ?? []) {
        byView.set(`${item.instanceId}:${item.resourceViewId}`, item);
      }
      for (const item of pluginFilePreviews) {
        const key = `${item.instanceId}:${item.resourceViewId}`;
        byView.delete(key);
        byView.set(key, item);
      }
      mergedPreviews = [...byView.values()].slice(-MAX_HANDOFF_TABS);
    }
    state.pendingBySession.set(sessionId, {
      reveal: Boolean(existing?.reveal || reveal),
      snapshot: snapshot ?? existing?.snapshot ?? null,
      ...(mergedPreviews && mergedPreviews.length > 0 ? { pluginFilePreviews: mergedPreviews } : {}),
    });
  }

  private requestYield(
    targetWin: BrowserWindow,
    state: ArmedSecondaryWindowState,
    sessionId: string,
  ): void {
    if (typeof targetWin.id !== 'number') return;
    const payload: SecondaryWindowYieldRightSidebarPayload = {
      sessionId,
      targetWindowId: targetWin.id,
    };
    const detached = this.deps.getDetachedSidebarForSession?.(sessionId);
    if (detached) {
      state.detachedBySession.set(sessionId, { win: detached, received: false });
      this.deps.sendToWindow(detached, SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL, payload);
    }
    for (const candidate of this.deps.getLiveAppContentWindows()) {
      if (candidate === targetWin || candidate === detached || candidate.isDestroyed()) continue;
      this.deps.sendToWindow(candidate, SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL, payload);
    }
  }
}
