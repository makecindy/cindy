import type { BrowserWindow } from 'electron';
import type { PluginUsageSource } from '@cindy/plugin-protocol';

import type { GhostPipeTaskViewResult, InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { PluginViewUsageActivation } from '../../shared/pluginUsage.js';
import { isMainShellWindowUrl } from './scheduleSlot.js';

export interface GhostTaskViewOpenPush {
  instanceId: string;
  sessionId: string;
  focus?: true;
  usageActivation?: PluginViewUsageActivation;
}

export function broadcastTaskViewOpen<T extends Pick<BrowserWindow, 'isDestroyed' | 'webContents'>>(
  windows: T[],
  payload: GhostTaskViewOpenPush,
  send: (window: T, payload: GhostTaskViewOpenPush) => void,
): boolean {
  let delivered = false;
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    const contents = window.webContents;
    if (contents.isDestroyed() || contents.isCrashed() ||
      contents.isLoadingMainFrame() || !isMainShellWindowUrl(contents.getURL())) continue;
    try {
      send(window, payload);
      delivered = true;
    } catch {
    }
  }
  return delivered;
}

export interface TaskViewSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  broadcast(payload: GhostTaskViewOpenPush): boolean;
  focusedSessionId(): string | null;
  consumeUserGesture(ghostId: string): boolean;
  usageActivation?(ghost: InstalledGhost, instanceId: string, source: PluginUsageSource): PluginViewUsageActivation | undefined;
  log?: { info: (msg: string, meta?: Record<string, unknown>) => void };
}

const SESSION_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function fail(
  errorCode: Extract<GhostPipeTaskViewResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeTaskViewResult {
  return { ok: false, errorCode, message };
}

export class GhostTaskViewSlot {
  private revealSession: ((sessionId: string) => void) | null = null;

  constructor(private readonly deps: TaskViewSlotDeps) {}

  setRevealSession(reveal: ((sessionId: string) => void) | null): void {
    this.revealSession = reveal;
  }

  handleRequest(ghostId: string, payload: unknown): GhostPipeTaskViewResult {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.taskView) {
      return fail('PERMISSION_DENIED', '插件未声明任务页(taskView),或当前未启用');
    }
    if (payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload))) {
      return fail('INVALID_REQUEST', 'task-view-request 载荷必须是对象');
    }
    const request = (payload ?? {}) as Record<string, unknown>;
    if (request.sessionId !== undefined) {
      if (typeof request.sessionId !== 'string' || !SESSION_ID_RE.test(request.sessionId)) {
        return fail('INVALID_REQUEST', 'sessionId 形状不合法');
      }
    }
    if (request.peek !== undefined && request.peek !== true) {
      return fail('INVALID_REQUEST', 'peek 只接受 true');
    }
    if (request.focus !== undefined && typeof request.focus !== 'boolean') {
      return fail('INVALID_REQUEST', 'focus 必须是布尔值');
    }
    const sessionId =
      typeof request.sessionId === 'string' ? request.sessionId : this.deps.focusedSessionId();
    if (!sessionId) return fail('HOST_NOT_READY', '当前没有任务可承载任务页');
    if (request.peek === true) return { ok: true, sessionId };
    if (request.focus === true && !this.revealSession)
      return fail('HOST_NOT_READY', '任务导航尚未就绪');
    if (request.focus === true && !this.deps.consumeUserGesture(ghostId))
      return fail('PERMISSION_DENIED', '切换任务需要用户当次点击');
    const instanceId = installedGhostStoragePart(ghost);
    const usageActivation = this.deps.usageActivation?.(ghost, instanceId, request.focus === true ? 'user' : 'unspecified');
    const delivered = this.deps.broadcast({
      instanceId,
      sessionId,
      ...(request.focus === true ? { focus: true as const } : {}),
      ...(usageActivation ? { usageActivation } : {}),
    });
    if (!delivered) return fail('HOST_NOT_READY', '当前没有可用的宿主窗口');
    if (request.focus === true) this.revealSession!(sessionId);
    this.deps.log?.info('ghost task view open requested', { ghostId, sessionId });
    return {
      ok: true,
      sessionId,
      ...(request.focus === true ? { focusRequested: true as const } : {}),
    };
  }
}
