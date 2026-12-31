import { matchLaunchDeepLinkPrefix } from '../../shared/deepLinkSchemes.js';
import { GHOST_SCHEME, type GhostPanelMediaTarget } from '../../shared/ghost.js';
import { parsePluginStoragePart } from '../../shared/pluginIdentity.js';

export const GHOST_PREVIEW_PATH_PREFIX = '/preview/';

export const GHOST_PREVIEW_MIN_INTERVAL_MS = 1000;

const HASH_RE = /^[0-9a-f]{64}$/;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const VIDEO_EXTS = new Set(['.mp4', '.webm']);
const PREVIEW_MEDIA_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS]);

export type GhostPanelNavigation = 'allow' | 'preview' | 'in-app' | 'external' | 'block';

export function classifyGhostPanelNavigation(url: string, ghostId: string): GhostPanelNavigation {
  const selfPrefix = `${GHOST_SCHEME}://${ghostId}/`;
  if (!url.startsWith(selfPrefix)) {
    if (matchLaunchDeepLinkPrefix(url) !== null) return 'in-app';
    return url.startsWith('https://') ? 'external' : 'block';
  }
  return url.slice(selfPrefix.length - 1).startsWith(GHOST_PREVIEW_PATH_PREFIX) ? 'preview' : 'allow';
}

export function parseGhostPreviewUrl(url: string, ghostId: string): { hash: string; ext: string } | null {
  const prefix = `${GHOST_SCHEME}://${ghostId}${GHOST_PREVIEW_PATH_PREFIX}`;
  if (!url.startsWith(prefix)) return null;
  const fileRef = url.slice(prefix.length);
  if (fileRef.includes('/') || fileRef.includes('?') || fileRef.includes('#')) return null;
  const dotIdx = fileRef.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const hash = fileRef.slice(0, dotIdx);
  const ext = fileRef.slice(dotIdx).toLowerCase();
  if (!HASH_RE.test(hash)) return null;
  if (!PREVIEW_MEDIA_EXTS.has(ext)) return null;
  return { hash, ext };
}

function parseGhostMediaRef(
  url: string,
  exts: ReadonlySet<string>,
): { ghostId: string; hash: string; ext: string } | null {
  const prefix = `${GHOST_SCHEME}://`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length);
  const m = /^([a-z0-9-]{1,32})\/(media|preview)\/([^/?#]+)$/.exec(rest);
  if (!m) return null;
  const fileRef = m[3];
  const dotIdx = fileRef.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const hash = fileRef.slice(0, dotIdx);
  const ext = fileRef.slice(dotIdx).toLowerCase();
  if (!HASH_RE.test(hash)) return null;
  if (!exts.has(ext)) return null;
  return { ghostId: m[1], hash, ext };
}

export function parseGhostMediaHandoverUrl(
  url: string,
): { ghostId: string; hash: string; ext: string } | null {
  return parseGhostMediaRef(url, PREVIEW_MEDIA_EXTS);
}

export function parseGhostPanelMediaUrl(
  url: string,
): { ghostId: string; hash: string; ext: string } | null {
  return parseGhostMediaRef(url, PREVIEW_MEDIA_EXTS);
}

export type GhostPanelMediaPurpose = 'attach' | 'menu';

export type GhostPanelMediaResolved =
  | { url: string; kind: 'image' }
  | { url: string; kind: 'video'; absPath: string; size: number; name: string; ext: string; mimeType: string };

function ghostPanelMediaStoragePart(ghostId: string, target?: GhostPanelMediaTarget): string | null {
  if (target && target.ghostId !== ghostId) return null;
  const instanceId = target?.instanceId ?? ghostId;
  return parsePluginStoragePart(instanceId)?.ghostId === ghostId ? instanceId : null;
}

export async function resolveGhostPanelMedia(
  uri: string,
  purpose: GhostPanelMediaPurpose,
  deps: Pick<GhostPreviewGateDeps, 'ghostCanRead' | 'getBlobInfo' | 'blobUrl'> & {
    blobAbsPath(hash: string, ext: string): string;
    statSize(absPath: string): Promise<number>;
  },
  target?: GhostPanelMediaTarget,
): Promise<GhostPanelMediaResolved | null> {
  const parsed = purpose === 'menu' ? parseGhostPanelMediaUrl(uri) : parseGhostMediaHandoverUrl(uri);
  if (!parsed) return null;
  const instanceId = ghostPanelMediaStoragePart(parsed.ghostId, target);
  if (!instanceId || !(await deps.ghostCanRead(parsed.hash, instanceId))) return null;
  const info = await deps.getBlobInfo(parsed.hash);
  const kind = !info
    ? null
    : info.mimeType.startsWith('image/')
      ? ('image' as const)
      : info.mimeType.startsWith('video/')
        ? ('video' as const)
        : null;
  if (!info || !kind) return null;
  const url = deps.blobUrl(parsed.hash, info.ext);
  if (kind === 'video') {
    try {
      const absPath = deps.blobAbsPath(parsed.hash, info.ext);
      const size = await deps.statSize(absPath);
      const name = `${parsed.ghostId}-${parsed.hash.slice(0, 8)}${info.ext}`;
      return { url, kind, absPath, size, name, ext: info.ext, mimeType: info.mimeType };
    } catch {
      return null;
    }
  }
  return { url, kind };
}

export interface GhostPreviewGateDeps {
  ghostCanRead(hash: string, ghostId: string): Promise<boolean>;
  getBlobInfo(hash: string): Promise<{ ext: string; mimeType: string } | null>;
  blobUrl(hash: string, ext: string): string;
  now?(): number;
}

export type GhostPreviewOutcome =
  | {
      ok: true;
      src: string;
      kind: 'image' | 'video';
    }
  | {
      ok: false;
      reason: 'bad-url' | 'not-focused' | 'rate-limited' | 'not-owned' | 'not-media';
    };

export const GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS = 1000;

export interface GhostExternalLinkGateDeps {
  declaredExternalUrls(ghostId: string): readonly string[] | null;
  isAllowedInAppUrl?(url: string): boolean;
  now?(): number;
}

export type GhostExternalLinkOutcome =
  | { action: 'direct-open'; url: string }
  | { action: 'confirm'; url: string }
  | {
      action: 'reject';
      reason:
        | 'bad-url'
        | 'not-focused'
        | 'rate-limited'
        | 'confirmation-pending'
        | 'ghost-unavailable';
    };

export type GhostInAppLinkOutcome =
  | { action: 'open-in-app'; url: string }
  | {
      action: 'reject';
      reason:
        | 'bad-url'
        | 'not-focused'
        | 'rate-limited'
        | 'confirmation-pending'
        | 'ghost-unavailable';
    };

function isTrustedGhostExternalHostname(hostname: string): boolean {
  if (hostname === 'workers.xd.team') return true;
  return (
    hostname === 'xd.com' ||
    hostname.endsWith('.xd.com') ||
    hostname === 'xd.cn' ||
    hostname.endsWith('.xd.cn')
  );
}

export class GhostExternalLinkGate {
  private lastAttemptAt = new Map<string, number>();
  private confirmationPending = new Set<string>();

  constructor(private readonly deps: GhostExternalLinkGateDeps) {}

  private checkNavigationAttempt(
    ghostId: string,
    isPanelFocused: () => boolean,
  ): 'not-focused' | 'rate-limited' | 'confirmation-pending' | null {
    if (!isPanelFocused()) return 'not-focused';
    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_EXTERNAL_LINK_MIN_INTERVAL_MS) {
      return 'rate-limited';
    }
    if (this.confirmationPending.has(ghostId)) {
      return 'confirmation-pending';
    }
    return null;
  }

  request(params: {
    ghostId: string;
    url: string;
    isPanelFocused: () => boolean;
  }): GhostExternalLinkOutcome {
    const blocked = this.checkNavigationAttempt(params.ghostId, params.isPanelFocused);
    if (blocked) return { action: 'reject', reason: blocked };
    let parsed: URL;
    try {
      parsed = new URL(params.url);
    } catch {
      return { action: 'reject', reason: 'bad-url' };
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return { action: 'reject', reason: 'bad-url' };
    }
    const declaredExternalUrls = this.deps.declaredExternalUrls(params.ghostId);
    if (declaredExternalUrls === null) {
      return { action: 'reject', reason: 'ghost-unavailable' };
    }
    if (declaredExternalUrls.includes(params.url)) {
      return { action: 'direct-open', url: params.url };
    }
    const normalizedUrl = parsed.href;
    if (isTrustedGhostExternalHostname(parsed.hostname)) {
      return { action: 'direct-open', url: normalizedUrl };
    }
    this.confirmationPending.add(params.ghostId);
    return { action: 'confirm', url: normalizedUrl };
  }

  requestInApp(params: {
    ghostId: string;
    url: string;
    isPanelFocused: () => boolean;
  }): GhostInAppLinkOutcome {
    const blocked = this.checkNavigationAttempt(params.ghostId, params.isPanelFocused);
    if (blocked) return { action: 'reject', reason: blocked };
    const prefix = matchLaunchDeepLinkPrefix(params.url);
    if (prefix === null) return { action: 'reject', reason: 'bad-url' };
    const normalizedUrl = params.url.startsWith(prefix)
      ? params.url
      : prefix + params.url.slice(prefix.length);
    if (!this.deps.isAllowedInAppUrl?.(normalizedUrl)) {
      return { action: 'reject', reason: 'bad-url' };
    }
    if (!this.isGhostAvailable(params.ghostId)) {
      return { action: 'reject', reason: 'ghost-unavailable' };
    }
    return { action: 'open-in-app', url: normalizedUrl };
  }

  releaseConfirmation(ghostId: string): void {
    this.confirmationPending.delete(ghostId);
  }

  isGhostAvailable(ghostId: string): boolean {
    return this.deps.declaredExternalUrls(ghostId) !== null;
  }
}

export class GhostPreviewGate {
  private lastOpenedAt = new Map<string, number>();

  constructor(private readonly deps: GhostPreviewGateDeps) {}

  async request(params: GhostPanelMediaTarget & {
    url: string;
    isPanelFocused: () => boolean;
  }): Promise<GhostPreviewOutcome> {
    const parsed = parseGhostPreviewUrl(params.url, params.ghostId);
    if (!parsed) return { ok: false, reason: 'bad-url' };
    const instanceId = ghostPanelMediaStoragePart(params.ghostId, params);
    if (!instanceId) return { ok: false, reason: 'bad-url' };
    if (!params.isPanelFocused()) return { ok: false, reason: 'not-focused' };
    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastOpenedAt.get(instanceId);
    if (last !== undefined && now - last < GHOST_PREVIEW_MIN_INTERVAL_MS) {
      return { ok: false, reason: 'rate-limited' };
    }
    if (!(await this.deps.ghostCanRead(parsed.hash, instanceId))) {
      return { ok: false, reason: 'not-owned' };
    }
    const info = await this.deps.getBlobInfo(parsed.hash);
    const kind = !info
      ? null
      : info.mimeType.startsWith('image/')
        ? ('image' as const)
        : info.mimeType.startsWith('video/')
          ? ('video' as const)
          : null;
    if (!info || !kind) return { ok: false, reason: 'not-media' };
    this.lastOpenedAt.set(instanceId, now);
    return { ok: true, src: this.deps.blobUrl(parsed.hash, info.ext), kind };
  }
}
