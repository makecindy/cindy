/**
 * SecondaryWindowRightSidebarCoordinator —— 「在新窗口打开任务」时的右侧栏归属移交协调器。
 *
 * 职责(纯依赖注入、无直接 Electron 运行时依赖，便于单测):
 *  1. 副窗开启时，若该任务在其它窗口(主窗、其它副窗、或主窗 detached 独立侧栏子窗口)正开着右侧栏，
 *     立刻通知老窗口关闭该任务的右侧栏并释放独占资源(webview / terminal PTY)，同时保留该任务的
 *     展开偏好(不覆写为 collapsed=true)，让新窗口无缝呈现右侧栏。
 *  2. 若打开入口是间接目标(如 Orca Worker 解析到 Lead、伙伴路由 `/bots/:id` 解析到 canonical sessionId)，
 *     在副窗首次落地 canonical sessionId 并调用 claim 时，再对真实 sessionId 补做一次移交。
 *  3. 仅在每次「在新窗口打开」首次落地时生效一次(one-shot)；用户之后在副窗内自行切换到其它任务，
 *     不会误关老窗口正在查看的侧边栏。
 */

import type { BrowserWindow } from 'electron';

import { MAX_STATE_JSON_BYTES } from '../shared/rightSidebarTabState.js';
import { copyRemoteTerminalDraft, hasOnlyTerminalDrafts, type RsbWindowTabSnapshot } from '../shared/rightSidebarWindow.js';
import {
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
  type SecondaryWindowRightSidebarClaimResult,
  type SecondaryWindowRightSidebarHandoffPayload,
  type SecondaryWindowYieldRightSidebarPayload,
} from '../shared/secondaryWindow.js';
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
  /** 返回所有当前存活的应用内容窗口(主窗 + 已指派副窗；不含未指派预热 spare)。 */
  getLiveAppContentWindows: () => readonly BrowserWindow[];
  /** 向指定存活窗口发推送。 */
  sendToWindow: (win: BrowserWindow, channel: string, payload: unknown) => void;
  getDetachedSidebarForSession?: (sessionId: string) => BrowserWindow | null;
  closeDetachedSidebarForSession?: (sessionId: string) => boolean;
}

/** 只有真实会话 ID 才能在副窗开启瞬间直接触发老窗口让出；空白新建页与路径型入口等落地后认领。 */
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
  if (typeof obj.persistable !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'snapshot.persistable must be boolean');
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
    tabs.push({
      id: tab.id,
      kind: tab.kind,
      state: tab.state,
      ...(tab.kind === 'terminal' && 'terminalDraft' in tab ? { terminalDraft: copyRemoteTerminalDraft(tab.terminalDraft) } : {}),
    });
  }
  if (obj.persistable && !hasOnlyTerminalDrafts(tabs)) {
    throwIpcError('INVALID_PARAMS', 'persistable snapshot must contain only terminal runtime metadata');
  }
  return {
    sessionId: expectedSessionId,
    tabs,
    activeTabId: obj.activeTabId as string | null,
    persistable: obj.persistable,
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
  return {
    targetWindowId: obj.targetWindowId,
    sessionId,
    reveal: obj.reveal,
    snapshot,
  };
}

export class SecondaryWindowRightSidebarCoordinator {
  private readonly windowsById = new Map<number, BrowserWindow>();
  private readonly armed = new WeakMap<BrowserWindow, ArmedSecondaryWindowState>();

  constructor(private deps: SecondaryWindowRightSidebarCoordinatorDeps) {}

  configure(deps: Partial<SecondaryWindowRightSidebarCoordinatorDeps>): void {
    this.deps = { ...this.deps, ...deps };
  }

  /**
   * 每次通过「在新窗口打开」启动或指派一扇副窗时调用。
   * 空白新建页不需要移交老窗口侧边栏。
   */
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

  /** 老窗口让出该任务右侧栏后回传:若新窗尚未认领则暂存，已认领同任务则实时推送。 */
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
        // The renderer captured its tab snapshot before we hide its host.
        this.deps.closeDetachedSidebarForSession?.(payload.sessionId);
      }
    } else if (!this.deps.getLiveAppContentWindows().includes(senderWin)) {
      return false;
    }

    const snapshot = payload.snapshot ?? null;
    if (!state.claimed) {
      this.mergePending(state, payload.sessionId, payload.reveal, snapshot);
      return true;
    }
    this.deps.sendToWindow(targetWin, SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, {
      targetWindowId: payload.targetWindowId,
      sessionId: payload.sessionId,
      reveal: payload.reveal,
      snapshot,
    } satisfies SecondaryWindowRightSidebarHandoffPayload);
    return true;
  }

  /**
   * 副窗首次落地 canonical sessionId 时一次性认领。
   * 若 canonical sessionId 与 bootSession 不同(如 Worker → Lead / 伙伴私聊)，此时补发 yield。
   */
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
  ): void {
    const existing = state.pendingBySession.get(sessionId);
    state.pendingBySession.set(sessionId, {
      reveal: Boolean(existing?.reveal || reveal),
      snapshot: snapshot ?? existing?.snapshot ?? null,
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
