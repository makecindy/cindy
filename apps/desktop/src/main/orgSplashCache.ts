/**
 * orgSplashCache.ts — Desktop 企业启动图后台预缓存与冷启动首帧同步读取。
 * ---------------------------------------------------------------------------
 * - 仅依赖 Node 原生 API 与 Electron-free 的 `cindy-media` 字节仓模块，可直接单测。
 * - 图片字节统一经 `cindy-media` 的 `org-splash` 作用域入仓、校验与回收
 *   （`userData/cindy-media/org-splash/<前2位>/<sha256>.<ext>`，经 `cindy-media://org-splash/` 读取）。
 * - 冷启动首帧仅单独保存轻量元数据指针 `userData/active-org-splash.json`，经
 *   `readActiveDesktopOrgSplashSync` 同步校验对应 `cindy-media` 字节文件存在，零网络、零 DB 阻塞；
 *   文件损坏、缺失或越界一律静默回退 null。
 * - 切回个人账号、登出或服务端关闭启动图时立即移除指针并回收未引用字节，下次启动秒回 Cindy 默认启动页。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthMembership } from '@cindy/auth-client';
import {
  AUTH_STARTUP_HINTS_SYNC_CHANNEL,
  type DesktopActiveOrgSplash,
  type DesktopAuthStartupHints,
  type DesktopOrgSplashFitMode,
} from '../shared/orgSplash.js';
import { createBlobStore } from './cindy-media/blobStore.js';
import { ingestOrgSplashBlob, type OrgSplashMimeType } from './cindy-media/ingestCore.js';

export const ORG_SPLASH_MANIFEST_FILE = 'active-org-splash.json';
export const ORG_SPLASH_MEDIA_ORIGIN = 'cindy-media://org-splash/';
export const ORG_SPLASH_MAX_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const TMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface AuthStartupHintsIpcEvent {
  returnValue: unknown;
}

interface AuthStartupHintsIpcRegistrar<TEvent extends AuthStartupHintsIpcEvent> {
  on(channel: string, listener: (event: TEvent, includeOrgSplash?: unknown) => void): unknown;
}

const SAFE_FILENAME_RE = /^([a-f0-9]{64})(\.(?:png|jpg|webp))$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const EXT_TO_MIME: Record<'png' | 'jpg' | 'webp', OrgSplashMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

function noFollowReadFlags(): number {
  return fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0));
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  if (left.ino !== right.ino) return false;
  if (left.dev === right.dev) return true;
  // Windows path-based stat can report dev=0 while fd-based stat reports a
  // real volume serial; treat either-side 0 as unknown device (matches blobStore).
  return process.platform === 'win32' && (left.dev === 0n || right.dev === 0n);
}

function assertRegularDirStats(st: fs.BigIntStats, label: string): void {
  if (st.isSymbolicLink()) {
    throw Object.assign(new Error(`cindy-media: ${label} is a symlink`), { code: 'ELOOP' });
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`cindy-media: ${label} is not a directory`), { code: 'ENOTDIR' });
  }
}

function resolvePhysicalUserDataSync(userDataPath: string): string {
  // Only the Host-selected userData root may redirect (e.g. macOS /var -> /private/var or
  // a Windows Junction); links inside userData remain rejected.
  const root = fs.realpathSync(userDataPath);
  assertRegularDirStats(fs.lstatSync(root, { bigint: true }), 'org-splash userData root');
  return root;
}

function assertRegularDirSync(dirPath: string, label: string): void {
  assertRegularDirStats(fs.lstatSync(dirPath, { bigint: true }), label);
}

function ensureContainedChildPath(parentDir: string, filename: string, label: string): string {
  const resolvedParent = path.resolve(parentDir);
  const fullPath = path.resolve(resolvedParent, filename);
  if (!fullPath.startsWith(resolvedParent + path.sep)) {
    throw new Error(`cindy-media: ${label} path out of bounds`);
  }
  return fullPath;
}

function parseSafeFilename(name: unknown): { filename: string; hash: string; ext: string } | null {
  if (typeof name !== 'string') return null;
  const match = SAFE_FILENAME_RE.exec(name);
  return match ? { filename: name, hash: match[1], ext: match[2] } : null;
}

function hasContainedSplashBlobSync(
  store: ReturnType<typeof createBlobStore>,
  filename: string | null,
): boolean {
  const parsed = parseSafeFilename(filename);
  if (!parsed) return false;
  return store.hasContainedBlobSync(parsed.hash, parsed.ext, 'org-splash');
}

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

function manifestPath(userDataPath: string): string {
  return path.join(userDataPath, ORG_SPLASH_MANIFEST_FILE);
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
  let fd: number | null = null;
  try {
    const physicalUserData = resolvePhysicalUserDataSync(userDataPath);
    const mPath = ensureContainedChildPath(physicalUserData, ORG_SPLASH_MANIFEST_FILE, 'org-splash manifest');
    const pathStat = fs.lstatSync(mPath, { bigint: true });
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) return null;
    fd = fs.openSync(mPath, noFollowReadFlags());
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (!fdStat.isFile() || !sameFileIdentity(pathStat, fdStat)) return null;
    const raw = fs.readFileSync(fd, 'utf-8');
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
    const lightFile = parseSafeFilename(parsed.lightFile)?.filename ?? null;
    const darkFile = parseSafeFilename(parsed.darkFile)?.filename ?? null;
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
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

interface DesktopSplashScopeState {
  generation: number;
  blobStore: ReturnType<typeof createBlobStore>;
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
    state = {
      generation: 0,
      blobStore: createBlobStore({ getUserDataDir: () => key }),
      inFlight: null,
    };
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

/**
 * 冷启动同步读取当前激活的企业启动图元数据（供 preload sync IPC 首帧消费）。
 * 经统一媒体仓同步校验对应字节文件存在且受检后才返回协议地址；任意缺失、损坏或符号链接静默返回 null。
 */
export function readActiveDesktopOrgSplashSync(userDataPath: string): DesktopActiveOrgSplash | null {
  const manifest = readManifestSync(userDataPath);
  if (!manifest) return null;

  const store = getScopeState(userDataPath).blobStore;
  const lightParsed = parseSafeFilename(manifest.lightFile);
  const darkParsed = parseSafeFilename(manifest.darkFile);
  const lightSrc = lightParsed && store.hasContainedBlobSync(lightParsed.hash, lightParsed.ext, 'org-splash')
    ? store.blobUrl(lightParsed.hash, lightParsed.ext, 'org-splash')
    : null;
  const darkSrc = darkParsed && store.hasContainedBlobSync(darkParsed.hash, darkParsed.ext, 'org-splash')
    ? store.blobUrl(darkParsed.hash, darkParsed.ext, 'org-splash')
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

/**
 * 首帧共用一次同步读取。辅助窗口继续通过无参数调用获取布尔会话线索，
 * 只有受信任的顶层页面显式请求时才读取并返回企业启动图。
 */
export function registerAuthStartupHintsIpc<TEvent extends AuthStartupHintsIpcEvent>(options: {
  ipcMain: AuthStartupHintsIpcRegistrar<TEvent>;
  getUserDataPath: () => string;
  hasPersistedSession: (userDataPath: string) => boolean;
  isTrustedEvent: (event: TEvent) => boolean;
}): void {
  const { ipcMain, getUserDataPath, hasPersistedSession, isTrustedEvent } = options;
  ipcMain.on(AUTH_STARTUP_HINTS_SYNC_CHANNEL, (event, includeOrgSplash) => {
    if (includeOrgSplash === undefined) {
      event.returnValue = hasPersistedSession(getUserDataPath());
      return;
    }
    if (includeOrgSplash !== true || !isTrustedEvent(event)) {
      // sendSync 必须同步回值，否则渲染进程永久阻塞；消费方对 null 静默回落默认启动页。
      event.returnValue = null;
      return;
    }
    const userDataPath = getUserDataPath();
    const hints: DesktopAuthStartupHints = {
      hasPersistedSession: hasPersistedSession(userDataPath),
      orgSplash: readActiveDesktopOrgSplashSync(userDataPath),
    };
    event.returnValue = hints;
  });
}

const urlParserStore = createBlobStore({ getUserDataDir: () => '' });

/** 解析 `cindy-media://org-splash/<sha256>.<ext>`，复用统一媒体仓的严格 URL 校验。 */
export function parseOrgSplashMediaUrl(
  rawUrl: string,
): { filename: string; hash: string; ext: string; mimeType: string } | null {
  const parsed = urlParserStore.parseOrgSplashUrl(rawUrl);
  if (!parsed) return null;
  const mimeType = urlParserStore.mimeForExt(parsed.ext);
  if (!mimeType) return null;
  return {
    filename: `${parsed.hash}${parsed.ext}`,
    hash: parsed.hash,
    ext: parsed.ext,
    mimeType,
  };
}

/** 复用统一媒体仓的 `org-splash` 作用域受检读取（拒绝内部符号链接、越界路径与打开期替换）。 */
export async function readOrgSplashMediaFile(
  userDataPath: string,
  rawUrl: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  return getScopeState(userDataPath).blobStore.readOrgSplashFile(rawUrl);
}

async function recycleUnreferencedOrgSplashBlobs(
  userDataPath: string,
  state: DesktopSplashScopeState,
  expectedGen: number,
): Promise<void> {
  const isCurrent = () => state.generation === expectedGen;
  if (!isCurrent()) return;
  try {
    const manifest = readManifestSync(userDataPath);
    const keep = new Set<string>();
    if (manifest?.lightFile) keep.add(manifest.lightFile);
    if (manifest?.darkFile) keep.add(manifest.darkFile);
    const { entries } = await state.blobStore.listBlobFiles('org-splash');
    for (const entry of entries) {
      if (!isCurrent()) return;
      if (keep.has(`${entry.hash}${entry.ext}`)) continue;
      try {
        await state.blobStore.deleteBlobFile(entry.hash, entry.ext, 'org-splash');
      } catch {
        // best-effort cleanup
      }
    }
    if (!isCurrent()) return;
    await state.blobStore.cleanupTmpFiles(TMP_FILE_MAX_AGE_MS, 'org-splash');
  } catch {
    // best-effort cleanup
  }
}

function clearActiveManifestAndAdvance(
  userDataPath: string,
  scheduleRecycle: boolean,
): number {
  const state = getScopeState(userDataPath);
  const myGen = advanceScopeGeneration(state);
  try {
    fs.unlinkSync(manifestPath(userDataPath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // 忽略清理异常，不影响主流程
    }
  }
  if (scheduleRecycle) {
    void recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen);
  }
  return myGen;
}

/** 立即移除激活指针并作废全部在途下载（切个人账号、登出或组织停用启动图时调用）。 */
export function clearActiveDesktopOrgSplash(userDataPath: string): void {
  clearActiveManifestAndAdvance(userDataPath, true);
}

function ensurePhysicalUserDataSync(userDataPath: string): string {
  fs.mkdirSync(userDataPath, { recursive: true });
  return resolvePhysicalUserDataSync(userDataPath);
}

function writeFileAtomicInDirSync(
  dir: string,
  filename: string,
  data: string | Buffer,
  label: string,
): void {
  assertRegularDirSync(dir, `${label} parent dir`);
  const targetPath = ensureContainedChildPath(dir, filename, label);
  try {
    const existingStat = fs.lstatSync(targetPath, { bigint: true });
    if (existingStat.isSymbolicLink()) {
      throw Object.assign(new Error(`cindy-media: ${label} is a symlink`), { code: 'ELOOP' });
    }
    if (!existingStat.isFile()) {
      throw new Error(`cindy-media: ${label} is not a regular file`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = ensureContainedChildPath(
    dir,
    `.tmp-${filename}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
    `${label} tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, data, { flag: 'wx' });
    assertRegularDirSync(dir, `${label} parent dir`);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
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
  state: DesktopSplashScopeState,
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
    const mimeType = EXT_TO_MIME[ext];
    if (!isCurrent()) return null;
    ensurePhysicalUserDataSync(userDataPath);
    const written = await ingestOrgSplashBlob(state.blobStore, {
      buffer: bytes,
      mimeType,
      assertStillValid: () => {
        if (!isCurrent()) {
          throw new Error('org-splash sync superseded');
        }
      },
    });
    return isCurrent() ? `${written.hash}${written.ext}` : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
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
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen);
    return;
  }

  // undefined = 旧版服务端未返回该字段：若在途下载或旧缓存属于别的组织则清理，同组织保持现状
  if (membership.orgSplash === undefined) {
    if (state.inFlight && state.inFlight.orgId !== membership.orgId) {
      advanceScopeGeneration(state);
    }
    const existing = readManifestSync(userDataPath);
    if (existing && existing.orgId !== membership.orgId) {
      const gen = clearActiveManifestAndAdvance(userDataPath, false);
      await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen);
    }
    return;
  }

  // 服务端明确返回 null（未配置或已关闭）→ 清除本地指针与旧图
  if (membership.orgSplash === null) {
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen);
    return;
  }

  const splash = membership.orgSplash;
  const lightUrl = isAllowedHttpsUrl(splash.desktop.lightUrl) ? splash.desktop.lightUrl : null;
  const darkUrl = isAllowedHttpsUrl(splash.desktop.darkUrl) ? splash.desktop.darkUrl : null;
  if (!lightUrl && !darkUrl) {
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen);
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
  const cachedFileForUrl = (url: string | null): string | null => {
    if (!url || !existing || existing.orgId !== membership.orgId) return null;
    if (existing.lightUrl === url && hasContainedSplashBlobSync(state.blobStore, existing.lightFile)) {
      return existing.lightFile;
    }
    if (existing.darkUrl === url && hasContainedSplashBlobSync(state.blobStore, existing.darkFile)) {
      return existing.darkFile;
    }
    return null;
  };
  const cachedLight = cachedFileForUrl(lightUrl);
  const cachedDark = darkUrl === lightUrl ? cachedLight : cachedFileForUrl(darkUrl);

  // 版本、URL 与展示参数完全一致且文件都在 → 零网络直接返回
  if (
    existing
    && existing.orgId === membership.orgId
    && existing.version === splash.version
    && existing.fitMode === fitMode
    && existing.bgLight === bgLight
    && existing.bgDark === bgDark
    && existing.lightUrl === lightUrl
    && existing.darkUrl === darkUrl
    && (lightUrl === null ? existing.lightFile === null : existing.lightFile === cachedLight && cachedLight !== null)
    && (darkUrl === null ? existing.darkFile === null : existing.darkFile === cachedDark && cachedDark !== null)
  ) {
    return;
  }

  const controller = new AbortController();
  const promise = (async () => {
    try {
      const [lightFile, darkFile] = await Promise.all([
        lightUrl === null
          ? Promise.resolve(null)
          : cachedLight
            ? Promise.resolve(cachedLight)
            : downloadAndCacheSplashImage(userDataPath, state, lightUrl, fetchImpl, controller.signal, isCurrent),
        darkUrl === null
          ? Promise.resolve(null)
          : cachedDark
            ? Promise.resolve(cachedDark)
            : darkUrl === lightUrl
              ? Promise.resolve(null)
              : downloadAndCacheSplashImage(userDataPath, state, darkUrl, fetchImpl, controller.signal, isCurrent),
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
          await recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen);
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
        const physicalUserData = ensurePhysicalUserDataSync(userDataPath);
        writeFileAtomicInDirSync(
          physicalUserData,
          ORG_SPLASH_MANIFEST_FILE,
          JSON.stringify(nextManifest),
          'org-splash manifest',
        );
        if (!isCurrent()) return;
        await recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen);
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
