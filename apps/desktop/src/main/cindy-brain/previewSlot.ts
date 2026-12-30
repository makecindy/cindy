import {
  parseWebTunnelLinkedOrigins,
  webTunnelAddress,
  type PluginComputerPreview,
  type PluginComputerPreviewIntent,
  type PluginPreviewOpenPush,
} from '@cindy/device-link';
import {
  GHOST_PREVIEW_OPEN_MIN_INTERVAL_MS,
  ghostPreviewUrlAllowed,
  type GhostManifest,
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

export interface GhostPreviewRecord {
  ghostId: string;
  sessionId: string;
  url: string;
  linkedOrigins: readonly string[];
}

export interface PreviewSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  broadcast(payload: GhostPreviewOpenPush): boolean;
  openMobile?(pageId: string, ghostId: string, preview: { url?: string; computer?: PluginComputerPreviewIntent }): 'computer' | 'page' | null;
  openOnSourceComputer?(push: PluginPreviewOpenPush): boolean;
  remember?(record: GhostPreviewRecord): void;
  focusedSessionId(): string | null;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

type PreviewFailure = Extract<GhostPipePreviewResult, { ok: false }>;

interface PreviewPage {
  preview: PluginComputerPreview;
  sessionId?: string;
  linkedOrigins: string[];
}

function fail(errorCode: PreviewFailure['errorCode'], message: string): PreviewFailure {
  return { ok: false, errorCode, message };
}

function readPage(manifest: GhostManifest, request: Record<string, unknown>): PreviewPage | PreviewFailure {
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
  const linkedOrigins = request.linkedOrigins === undefined ? [] : parseWebTunnelLinkedOrigins(request.linkedOrigins);
  if (!linkedOrigins || (linkedOrigins.length > 0 && !webTunnelAddress(request.url))) {
    return fail('INVALID_REQUEST', 'linkedOrigins 须是最多 3 个本机 http 源,且 url 也在本机');
  }
  if (![request.url, ...linkedOrigins].every((url) => ghostPreviewUrlAllowed(manifest, url))) {
    return fail(
      'URL_NOT_ALLOWED',
      'url 未命中身份卡 preview.hosts 白名单(https,或 http 仅限 localhost;不收内嵌凭证)',
    );
  }
  return {
    preview: {
      url: request.url,
      ...(request.reuseExisting === true ? { reuseExisting: true } : {}),
      ...(typeof request.slot === 'string' ? { slot: request.slot } : {}),
      ...(request.reload === true ? { reload: true } : {}),
      ...(request.pauseWhenHidden === true ? { pauseWhenHidden: true } : {}),
    },
    ...(typeof request.sessionId === 'string' ? { sessionId: request.sessionId } : {}),
    linkedOrigins,
  };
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
    const pageId = request.mobilePageId as string | undefined;
    const computer = pageId === undefined || request.computer === undefined ? null
      : request.computer && typeof request.computer === 'object' && !Array.isArray(request.computer)
        ? readPage(ghost.manifest, request.computer as Record<string, unknown>)
        : fail('INVALID_REQUEST', 'computer 必须是对象');
    if (computer && 'ok' in computer) return computer;
    const page = computer && request.url === undefined ? null : readPage(ghost.manifest, request);
    if (page && 'ok' in page) return page;
    const computerSessionId = computer?.sessionId ?? page?.sessionId;
    const computerIntent = computer && computerSessionId ? { ...computer.preview, sessionId: computerSessionId } : null;
    if (computer && !computerIntent) return fail('INVALID_REQUEST', 'computer 需要 sessionId');

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_PREVIEW_OPEN_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '预览打开请求太频繁,稍后再试');
    }

    if (pageId !== undefined) {
      if (computer && computerIntent) this.remember(ghost, { ...computer, sessionId: computerIntent.sessionId });
      const opened = this.deps.openMobile?.(pageId, ghostId, {
        ...(page ? { url: page.preview.url } : {}),
        ...(computerIntent ? { computer: computerIntent } : {}),
      });
      if (!opened) return fail('HOST_NOT_READY', 'The originating mobile page is unavailable');
      return { ok: true, ...(opened === 'computer' ? { openedOn: opened } : {}) };
    }
    const sessionId = page!.sessionId ?? this.deps.focusedSessionId();
    if (!sessionId) {
      return fail('HOST_NOT_READY', '当前没有活跃会话可承载预览标签');
    }
    this.remember(ghost, { ...page!, sessionId });

    const pluginId = installedGhostStoragePart(ghost);
    const { name } = ghost.manifest;
    const { preview } = page!;
    const delivered = this.deps.openOnSourceComputer?.({ sessionId, pluginId, name, preview }) === true
      || this.deps.broadcast({
        ghostId: pluginId,
        name,
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        sessionId,
        ...preview,
      });
    if (!delivered) {
      return fail('HOST_NOT_READY', '当前没有可用的宿主窗口');
    }
    this.deps.log?.info('ghost preview open requested', { ghostId, url: preview.url });
    return { ok: true };
  }

  private remember(ghost: InstalledGhost, { sessionId, preview, linkedOrigins }: PreviewPage): void {
    if (!sessionId) return;
    this.deps.remember?.({ ghostId: installedGhostStoragePart(ghost), sessionId, url: preview.url, linkedOrigins });
  }
}
