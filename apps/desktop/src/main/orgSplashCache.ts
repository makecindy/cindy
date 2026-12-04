/**
 * orgSplashCache.ts — Desktop 企业启动图后台预缓存与冷启动首帧同步读取。
 * ---------------------------------------------------------------------------
 * - 仅依赖 Node 原生 API（Electron-free），可直接单测。
 * - 冷启动经 `readActiveDesktopOrgSplashSync` 同步读取 `active-org-splash.json`
 *   并校验对应缓存文件存在，零网络阻塞、零白屏闪烁；文件损坏或缺失一律回退 null。
 * - 登录后 / token 刷新 / `/api/me` 刷新时在后台按需下载（仅 https://，≤8MB，魔数校验
 *   png/jpeg/webp），原子写入 `userData/org-splash-cache/<sha256>.<ext>` 并更新指针。
 * - 切回个人账号、登出或服务端关闭启动图时立即移除指针，下次启动秒回 Cindy 默认启动页。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthMembership } from '@cindy/auth-client';
import type { DesktopActiveOrgSplash, DesktopOrgSplashFitMode } from '../shared/orgSplash.js';

export const ORG_SPLASH_CACHE_DIR = 'org-splash-cache';
export const ORG_SPLASH_MANIFEST_FILE = 'active-org-splash.json';
export const ORG_SPLASH_MEDIA_ORIGIN = 'cindy-media://org-splash/';
export const ORG_SPLASH_MAX_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;

const SAFE_FILENAME_RE = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

interface PersistedDesktopOrgSplashManifest {
  orgId: string;
  version: number;
  fitMode: DesktopOrgSplashFitMode;
  lightUrl: string | null;
  darkUrl: string | null;
  lightFile: string | null;
  darkFile: string | null;
  bgLight: string | null;
  bgDark: string | null;
}

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

function cacheDirPath(userDataPath: string): string {
  return path.join(userDataPath, ORG_SPLASH_CACHE_DIR);
}

function manifestPath(userDataPath: string): string {
  return path.join(userDataPath, ORG_SPLASH_MANIFEST_FILE);
}

function isSafeFilename(name: unknown): name is string {
  return typeof name === 'string' && SAFE_FILENAME_RE.test(name);
}

function normalizeHex(raw: unknown): string | null {
  return typeof raw === 'string' && HEX_COLOR_RE.test(raw) ? raw.toUpperCase() : null;
}

function isAllowedHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

/** 按文件魔数判定真实图片类型，拒绝非图片或伪装扩展名内容。 */
export function sniffSplashImageExt(bytes: Buffer): 'png' | 'jpg' | 'webp' | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg';
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

function readManifestSync(userDataPath: string): PersistedDesktopOrgSplashManifest | null {
  try {
    const raw = fs.readFileSync(manifestPath(userDataPath), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedDesktopOrgSplashManifest>;
    if (
      !parsed
      || typeof parsed.orgId !== 'string'
      || !parsed.orgId
      || typeof parsed.version !== 'number'
      || !Number.isInteger(parsed.version)
      || parsed.version < 0
    ) {
      return null;
    }
    const fitMode: DesktopOrgSplashFitMode = parsed.fitMode === 'contain' ? 'contain' : 'cover';
    const lightFile = isSafeFilename(parsed.lightFile) ? parsed.lightFile : null;
    const darkFile = isSafeFilename(parsed.darkFile) ? parsed.darkFile : null;
    if (!lightFile && !darkFile) return null;
    return {
      orgId: parsed.orgId,
      version: parsed.version,
      fitMode,
      lightUrl: typeof parsed.lightUrl === 'string' ? parsed.lightUrl : null,
      darkUrl: typeof parsed.darkUrl === 'string' ? parsed.darkUrl : null,
      lightFile,
      darkFile,
      bgLight: normalizeHex(parsed.bgLight),
      bgDark: normalizeHex(parsed.bgDark),
    };
  } catch {
    return null;
  }
}

/**
 * 冷启动同步读取当前激活的企业启动图元数据（供 preload sync IPC 首帧消费）。
 * 验证缓存文件真实存在后才返回协议地址；任意缺失或损坏静默返回 null。
 */
export function readActiveDesktopOrgSplashSync(userDataPath: string): DesktopActiveOrgSplash | null {
  const manifest = readManifestSync(userDataPath);
  if (!manifest) return null;

  const dir = cacheDirPath(userDataPath);
  const lightSrc = manifest.lightFile && fs.existsSync(path.join(dir, manifest.lightFile))
    ? `${ORG_SPLASH_MEDIA_ORIGIN}${manifest.lightFile}`
    : null;
  const darkSrc = manifest.darkFile && fs.existsSync(path.join(dir, manifest.darkFile))
    ? `${ORG_SPLASH_MEDIA_ORIGIN}${manifest.darkFile}`
    : null;
  if (!lightSrc && !darkSrc) return null;

  return {
    orgId: manifest.orgId,
    version: manifest.version,
    fitMode: manifest.fitMode,
    lightSrc,
    darkSrc,
    bgLight: manifest.bgLight,
    bgDark: manifest.bgDark,
  };
}

/** 解析 `cindy-media://org-splash/<sha256>.<ext>`，非法路径一律返回 null。 */
export function parseOrgSplashMediaUrl(rawUrl: string): { filename: string; mimeType: string } | null {
  if (!rawUrl.startsWith(ORG_SPLASH_MEDIA_ORIGIN)) return null;
  const rest = rawUrl.slice(ORG_SPLASH_MEDIA_ORIGIN.length).split(/[?#]/, 1)[0] ?? '';
  if (!isSafeFilename(rest)) return null;
  const ext = rest.slice(rest.lastIndexOf('.') + 1);
  const mimeType = EXT_TO_MIME[ext];
  if (!mimeType) return null;
  return { filename: rest, mimeType };
}

/** 供 cindyMediaProtocol 读取落盘缓存的企业启动图字节。 */
export async function readOrgSplashMediaFile(
  userDataPath: string,
  rawUrl: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const parsed = parseOrgSplashMediaUrl(rawUrl);
  if (!parsed) {
    throw new Error('cindy-media: invalid org-splash url');
  }
  const fullPath = path.join(cacheDirPath(userDataPath), parsed.filename);
  const buffer = await fs.promises.readFile(fullPath);
  return { buffer, mimeType: parsed.mimeType };
}

interface DesktopSplashScopeState {
  generation: number;
  inFlight: {
    generation: number;
    signature: string;
    orgId: string;
    controller: AbortController;
    promise: Promise<void>;
  } | null;
}

const desktopScopeStates = new Map<string, DesktopSplashScopeState>();

function getScopeState(userDataPath: string): DesktopSplashScopeState {
  const key = path.resolve(userDataPath);
  let state = desktopScopeStates.get(key);
  if (!state) {
    state = { generation: 0, inFlight: null };
    desktopScopeStates.set(key, state);
  }
  return state;
}

function advanceScopeGeneration(state: DesktopSplashScopeState): number {
  state.generation += 1;
  if (state.inFlight) {
    state.inFlight.controller.abort();
    state.inFlight = null;
  }
  return state.generation;
}

/** 立即移除激活指针并作废全部在途下载（切个人账号、登出或组织停用启动图时调用）。 */
export function clearActiveDesktopOrgSplash(userDataPath: string): void {
  const state = getScopeState(userDataPath);
  advanceScopeGeneration(state);
  try {
    fs.unlinkSync(manifestPath(userDataPath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // 忽略清理异常，不影响主流程
    }
  }
}

function writeFileAtomicSync(targetPath: string, data: string | Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Buffer | null> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        if (controller.signal.aborted) {
          void reader.cancel().catch(() => undefined);
          return null;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          controller.abort();
          void reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
      if (total === 0) return null;
      return Buffer.concat(chunks, total);
    } catch {
      return null;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes) return null;
  return bytes;
}

async function downloadAndCacheSplashImage(
  userDataPath: string,
  url: string,
  fetchImpl: typeof fetch,
  parentSignal: AbortSignal,
  isCurrent: () => boolean,
): Promise<string | null> {
  if (!isAllowedHttpsUrl(url) || !isCurrent()) return null;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
    return null;
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok || !isCurrent()) return null;
    const contentLength = Number(res.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > ORG_SPLASH_MAX_BYTES) {
      controller.abort();
      void res.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readResponseBytesWithLimit(res, ORG_SPLASH_MAX_BYTES, controller);
    if (!bytes || !isCurrent()) return null;
    const ext = sniffSplashImageExt(bytes);
    if (!ext) return null;
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const filename = `${hash}.${ext}`;
    const target = path.join(cacheDirPath(userDataPath), filename);
    if (!isCurrent()) return null;
    if (!fs.existsSync(target)) {
      writeFileAtomicSync(target, bytes);
    }
    return isCurrent() ? filename : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function pruneUnreferencedCacheFiles(userDataPath: string, keep: Set<string>): void {
  try {
    const dir = cacheDirPath(userDataPath);
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir)) {
      if (keep.has(entry)) continue;
      try {
        fs.unlinkSync(path.join(dir, entry));
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // best-effort cleanup
  }
}

/**
 * 后台同步当前登录成员的 Desktop 企业启动图缓存。
 * 永不抛错，失败时保留安全回退态，不阻塞或中断认证流程。
 */
export async function syncDesktopOrgSplashCache(options: {
  userDataPath: string;
  membership: AuthMembership | null;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const { userDataPath, membership, fetchImpl = fetch } = options;
  const state = getScopeState(userDataPath);

  // 非企业身份 → 立即清指针并作废在途下载，下次启动回归 Cindy 默认启动页
  if (!membership || membership.kind !== 'org' || !membership.orgId) {
    clearActiveDesktopOrgSplash(userDataPath);
    return;
  }

  // undefined = 旧版服务端未返回该字段：若在途下载或旧缓存属于别的组织则清理，同组织保持现状
  if (membership.orgSplash === undefined) {
    if (state.inFlight && state.inFlight.orgId !== membership.orgId) {
      advanceScopeGeneration(state);
    }
    const existing = readManifestSync(userDataPath);
    if (existing && existing.orgId !== membership.orgId) {
      clearActiveDesktopOrgSplash(userDataPath);
    }
    return;
  }

  // 服务端明确返回 null（未配置或已关闭）→ 清除本地指针与旧图
  if (membership.orgSplash === null) {
    clearActiveDesktopOrgSplash(userDataPath);
    pruneUnreferencedCacheFiles(userDataPath, new Set());
    return;
  }

  const splash = membership.orgSplash;
  const lightUrl = isAllowedHttpsUrl(splash.desktop.lightUrl) ? splash.desktop.lightUrl : null;
  const darkUrl = isAllowedHttpsUrl(splash.desktop.darkUrl) ? splash.desktop.darkUrl : null;
  if (!lightUrl && !darkUrl) {
    clearActiveDesktopOrgSplash(userDataPath);
    return;
  }

  const bgLight = normalizeHex(splash.desktop.bgLight);
  const bgDark = normalizeHex(splash.desktop.bgDark);
  const fitMode: DesktopOrgSplashFitMode = splash.fitMode === 'contain' ? 'contain' : 'cover';

  const signature = JSON.stringify([
    membership.orgId,
    splash.version,
    fitMode,
    lightUrl,
    darkUrl,
    bgLight,
    bgDark,
  ]);
  if (
    state.inFlight
    && state.inFlight.signature === signature
    && state.inFlight.generation === state.generation
  ) {
    return state.inFlight.promise;
  }

  const myGen = advanceScopeGeneration(state);
  const isCurrent = () => state.generation === myGen;

  const existing = readManifestSync(userDataPath);
  const dir = cacheDirPath(userDataPath);
  const lightStillCached = Boolean(
    existing
    && existing.lightUrl === lightUrl
    && existing.lightFile
    && fs.existsSync(path.join(dir, existing.lightFile)),
  );
  const darkStillCached = Boolean(
    existing
    && existing.darkUrl === darkUrl
    && existing.darkFile
    && fs.existsSync(path.join(dir, existing.darkFile)),
  );

  // 版本、URL 与展示参数完全一致且文件都在 → 零网络直接返回
  if (
    existing
    && existing.orgId === membership.orgId
    && existing.version === splash.version
    && existing.fitMode === fitMode
    && existing.bgLight === bgLight
    && existing.bgDark === bgDark
    && (lightUrl === null ? existing.lightFile === null : lightStillCached)
    && (darkUrl === null ? existing.darkFile === null : darkStillCached)
  ) {
    return;
  }

  const controller = new AbortController();
  const promise = (async () => {
    try {
      const [lightFile, darkFile] = await Promise.all([
        lightUrl === null
          ? Promise.resolve(null)
          : lightStillCached
            ? Promise.resolve(existing!.lightFile)
            : downloadAndCacheSplashImage(userDataPath, lightUrl, fetchImpl, controller.signal, isCurrent),
        darkUrl === null
          ? Promise.resolve(null)
          : darkStillCached
            ? Promise.resolve(existing!.darkFile)
            : darkUrl === lightUrl
              ? Promise.resolve(null)
              : downloadAndCacheSplashImage(userDataPath, darkUrl, fetchImpl, controller.signal, isCurrent),
      ]);

      if (!isCurrent()) return;

      const resolvedDarkFile = darkUrl && darkUrl === lightUrl ? lightFile : darkFile;
      if (!lightFile && !resolvedDarkFile) {
        // 下载失败时不写入坏清单；若当前已切换到了新组织则清理旧组织缓存
        const latestExisting = readManifestSync(userDataPath);
        if (latestExisting && latestExisting.orgId !== membership.orgId) {
          try {
            fs.unlinkSync(manifestPath(userDataPath));
          } catch {
            // ignore
          }
        }
        return;
      }

      const nextManifest: PersistedDesktopOrgSplashManifest = {
        orgId: membership.orgId!,
        version: splash.version,
        fitMode,
        lightUrl,
        darkUrl,
        lightFile,
        darkFile: resolvedDarkFile,
        bgLight,
        bgDark,
      };
      try {
        if (!isCurrent()) return;
        writeFileAtomicSync(manifestPath(userDataPath), JSON.stringify(nextManifest));
        if (!isCurrent()) return;
        const keep = new Set<string>();
        if (lightFile) keep.add(lightFile);
        if (resolvedDarkFile) keep.add(resolvedDarkFile);
        pruneUnreferencedCacheFiles(userDataPath, keep);
      } catch {
        // 写入异常静默回退
      }
    } finally {
      if (state.inFlight?.generation === myGen) {
        state.inFlight = null;
      }
    }
  })();

  state.inFlight = {
    generation: myGen,
    signature,
    orgId: membership.orgId,
    controller,
    promise,
  };
  return promise;
}
