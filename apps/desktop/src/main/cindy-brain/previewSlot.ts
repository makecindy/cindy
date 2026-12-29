import {
  GHOST_PREVIEW_OPEN_MIN_INTERVAL_MS,
  ghostPreviewUrlAllowed,
  type GhostPipePreviewResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { isValidPluginPreviewSlot } from '../../shared/rightSidebarWindow.js';

export interface GhostPreviewOpenPush {
  ghostId: string;
  name: string;
  iconDataUrl?: string;
  sessionId: string;
  url: string;
  reuseExisting?: true;
  slot?: string;
  reload?: true;
  pauseWhenHidden?: true;
}

export interface PreviewSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  broadcast(payload: GhostPreviewOpenPush): boolean;
  openMobile?(pageId: string, ghostId: string, url: string): boolean;
  focusedSessionId(): string | null;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function fail(
  errorCode: Extract<GhostPipePreviewResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipePreviewResult {
  return { ok: false, errorCode, message };
}

export class GhostPreviewSlot {
  private readonly lastAttemptAt = new Map<string, number>();

  constructor(private readonly deps: PreviewSlotDeps) {}

  handleRequest(ghostId: string, payload: unknown): GhostPipePreviewResult {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.preview) {
      return fail('PERMISSION_DENIED', '插件未申请面板预览权限(preview),或当前未启用');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail('INVALID_REQUEST', 'preview-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.mobilePageId !== undefined && (typeof request.mobilePageId !== 'string' || request.mobilePageId.length > 128)) return fail('INVALID_REQUEST', 'Invalid mobile page context');
    if (typeof request.url !== 'string' || request.url.length === 0) {
      return fail('INVALID_REQUEST', 'url 必填且必须是字符串');
    }
    if (request.sessionId !== undefined) {
      if (typeof request.sessionId !== 'string' || !SESSION_ID_RE.test(request.sessionId)) {
        return fail('INVALID_REQUEST', 'sessionId 形状不合法');
      }
    }
    if (request.reuseExisting !== undefined && typeof request.reuseExisting !== 'boolean') {
      return fail('INVALID_REQUEST', 'reuseExisting 必须是布尔值');
    }
    if (request.slot !== undefined && !isValidPluginPreviewSlot(request.slot)) {
      return fail('INVALID_REQUEST', 'slot 形状不合法');
    }
    if (request.reload !== undefined && typeof request.reload !== 'boolean') {
      return fail('INVALID_REQUEST', 'reload 必须是布尔值');
    }
    if (request.pauseWhenHidden !== undefined && typeof request.pauseWhenHidden !== 'boolean') {
      return fail('INVALID_REQUEST', 'pauseWhenHidden 必须是布尔值');
    }
    if (!ghostPreviewUrlAllowed(ghost.manifest, request.url)) {
      return fail(
        'URL_NOT_ALLOWED',
        'url 未命中身份卡 preview.hosts 白名单(https,或 http 仅限 localhost;不收内嵌凭证)',
      );
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_PREVIEW_OPEN_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '预览打开请求太频繁,稍后再试');
    }

    if (typeof request.mobilePageId === 'string') {
      return this.deps.openMobile?.(request.mobilePageId, ghostId, request.url)
        ? { ok: true } : fail('HOST_NOT_READY', 'The originating mobile page is unavailable');
    }
    const sessionId =
      typeof request.sessionId === 'string' ? request.sessionId : this.deps.focusedSessionId();
    if (!sessionId) {
      return fail('HOST_NOT_READY', '当前没有活跃会话可承载预览标签');
    }

    const delivered = this.deps.broadcast({
      ghostId: installedGhostStoragePart(ghost),
      name: ghost.manifest.name,
      ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
      sessionId,
      url: request.url,
      ...(request.reuseExisting === true ? { reuseExisting: true } : {}),
      ...(typeof request.slot === 'string' ? { slot: request.slot } : {}),
      ...(request.reload === true ? { reload: true } : {}),
      ...(request.pauseWhenHidden === true ? { pauseWhenHidden: true } : {}),
    });
    if (!delivered) {
      return fail('HOST_NOT_READY', '当前没有可用的宿主窗口');
    }
    this.deps.log?.info('ghost preview open requested', { ghostId, url: request.url });
    return { ok: true };
  }
}
