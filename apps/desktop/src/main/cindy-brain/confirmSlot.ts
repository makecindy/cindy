import { PluginLifecycleInvalidated, type PluginOperation } from './pluginRetirement.js';
import {
  GHOST_CONFIRM_BODY_MAX_CHARS,
  GHOST_CONFIRM_BUTTON_MAX_CHARS,
  GHOST_CONFIRM_MIN_INTERVAL_MS,
  type GhostPipeConfirmResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { sanitizeGhostNoticeText } from './notifySlot.js';
import { uiText } from '../uiText.js';

export interface GhostConfirmShowParams {
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  body: string;
  confirmText: string | null;
  cancelText: string | null;
  danger: boolean;
  mobilePageId?: string;
}

export interface ConfirmSlotDeps {
  beginOperation?(id: string): PluginOperation;
  getGhost(id: string): InstalledGhost | null;
  isRemoteCallActive?(id: string, callId?: string): boolean;
  showConfirm(params: GhostConfirmShowParams): Promise<boolean>;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

function fail(
  errorCode: Extract<GhostPipeConfirmResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeConfirmResult {
  return { ok: false, errorCode, message };
}

function normalizeButtonText(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const text = sanitizeGhostNoticeText(raw);
  if (!text) return { ok: true, value: null };
  if (text.length > GHOST_CONFIRM_BUTTON_MAX_CHARS) return { ok: false };
  return { ok: true, value: text };
}

export class GhostConfirmSlot {
  private readonly lastAttemptAt = new Map<string, number>();
  private dialogInFlight = false;

  constructor(private readonly deps: ConfirmSlotDeps) {}

  async handleRequest(ghostId: string, payload: unknown): Promise<GhostPipeConfirmResult> {
    let operation: PluginOperation | undefined;
    try {
      operation = this.deps.beginOperation?.(ghostId);
      const result = await this.handleCurrentRequest(ghostId, payload);
      if (operation && !operation.current()) throw new PluginLifecycleInvalidated();
      return result;
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) return fail('LIFECYCLE_INVALIDATED', error.message);
      throw error;
    } finally { operation?.release(); }
  }

  private async handleCurrentRequest(ghostId: string, payload: unknown): Promise<GhostPipeConfirmResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || ghost.manifest.confirm !== true) {
      return fail('PERMISSION_DENIED', '插件未申请确认弹窗权限(confirm),或当前未启用');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail('INVALID_REQUEST', 'confirm-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.mobilePageId !== undefined && (typeof request.mobilePageId !== 'string' || !/^[a-f0-9-]{36}$/.test(request.mobilePageId))) {
      return fail('INVALID_REQUEST', 'mobilePageId 无效');
    }
    const reqCallId = typeof request.callId === 'string' && request.callId ? request.callId : undefined;
    if (request.mobilePageId === undefined && this.deps.isRemoteCallActive?.(ghostId, reqCallId)) {
      return fail('UNAVAILABLE', uiText('remotePluginCall.confirmUiUnsupported', '远程插件调用暂不支持在本机弹出确认框，请到插件安装设备操作'));
    }

    if (typeof request.body !== 'string') {
      return fail('INVALID_REQUEST', 'body 必须是字符串(要问用户的话)');
    }
    const body = sanitizeGhostNoticeText(request.body);
    if (!body) {
      return fail('INVALID_REQUEST', 'body 不能为空——没写要问什么,弹出来用户也不知道在同意啥');
    }
    if (body.length > GHOST_CONFIRM_BODY_MAX_CHARS) {
      return fail('INVALID_REQUEST', `body 过长(上限 ${GHOST_CONFIRM_BODY_MAX_CHARS} 字符)`);
    }
    if (request.danger !== undefined && typeof request.danger !== 'boolean') {
      return fail('INVALID_REQUEST', 'danger 必须是布尔值');
    }
    const confirmText = normalizeButtonText(request.confirmText);
    if (!confirmText.ok) {
      return fail(
        'INVALID_REQUEST',
        `confirmText 必须是字符串且不超过 ${GHOST_CONFIRM_BUTTON_MAX_CHARS} 字符`,
      );
    }
    const cancelText = normalizeButtonText(request.cancelText);
    if (!cancelText.ok) {
      return fail(
        'INVALID_REQUEST',
        `cancelText 必须是字符串且不超过 ${GHOST_CONFIRM_BUTTON_MAX_CHARS} 字符`,
      );
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_CONFIRM_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '确认请求太频繁,稍后再试');
    }
    if (this.dialogInFlight) {
      return fail('BUSY', '已有一个确认框在等用户操作');
    }

    this.dialogInFlight = true;
    let confirmed: boolean;
    try {
      confirmed = await this.deps.showConfirm({
        ghostId,
        ghostName: ghost.manifest.name,
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        body,
        confirmText: confirmText.value,
        cancelText: cancelText.value,
        danger: request.danger === true,
        ...(typeof request.mobilePageId === 'string' ? { mobilePageId: request.mobilePageId } : {}),
      });
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) throw error;
      this.deps.log?.warn('ghost confirm dialog failed', {
        ghostId,
        err: error instanceof Error ? error.message : String(error),
      });
      return fail('UNAVAILABLE', '确认框打不开(没有可挂靠的窗口)');
    } finally {
      this.dialogInFlight = false;
    }

    this.deps.log?.info('ghost confirm answered', { ghostId, confirmed });
    return { ok: true, confirmed };
  }
}
