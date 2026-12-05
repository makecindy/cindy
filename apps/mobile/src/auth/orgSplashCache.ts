/**
 * orgSplashCache.ts — Mobile（iOS / Android，含平板）企业启动图预缓存与冷启动首帧同步读取。
 *
 * - 利用 Expo SDK 58 `expo-file-system` 的同步读取 API（`File.exists` / `File.textSync`），
 *   让 `StartupSplashOverlay` 在 `AuthProvider` 挂载前即可同步拿到本地 `file://` 启动图，
 *   消除“先闪一帧 Cindy 默认页再跳企业图”的接缝。
 * - 所有文件读写与下载逻辑均可注入 fs/fetch 依赖，支持在纯 Node 单测中完整验证。
 */
import type { AuthMembership, OrgSplashFitMode, OrgSplashStatusBarStyle } from '@cindy/auth-client';

export const MOBILE_ORG_SPLASH_DIR_NAME = 'org-splash';
export const MOBILE_ORG_SPLASH_MANIFEST_NAME = 'active.json';
export const MOBILE_ORG_SPLASH_MAX_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const SAFE_FILENAME_RE = /^[a-z0-9_-]{8,96}\.(png|jpg|webp)$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface MobileCachedSlot {
  lightUri: string | null;
  darkUri: string | null;
  bgLight: string | null;
  bgDark: string | null;
}

export interface MobileCachedPhoneSlot extends MobileCachedSlot {
  statusBarLight: OrgSplashStatusBarStyle | null;
  statusBarDark: OrgSplashStatusBarStyle | null;
}

export interface MobileActiveOrgSplash {
  orgId: string;
  version: number;
  fitMode: OrgSplashFitMode;
  mobile: MobileCachedPhoneSlot;
  tablet: MobileCachedSlot;
  desktopFallback: MobileCachedSlot;
}

interface PersistedSlot {
  lightUrl: string | null;
  darkUrl: string | null;
  lightFile: string | null;
  darkFile: string | null;
  bgLight: string | null;
  bgDark: string | null;
}

interface PersistedMobileOrgSplashManifest {
  orgId: string;
  version: number;
  fitMode: OrgSplashFitMode;
  mobile: PersistedSlot & {
    statusBarLight: OrgSplashStatusBarStyle | null;
    statusBarDark: OrgSplashStatusBarStyle | null;
  };
  tablet: PersistedSlot;
  desktopFallback: PersistedSlot;
}

export interface MobileOrgSplashFsAdapter {
  readTextSync(filename: string): string | null;
  fileExistsSync(filename: string): boolean;
  fileUri(filename: string): string;
  writeText(filename: string, text: string): Promise<void>;
  writeBytes(filename: string, bytes: Uint8Array): Promise<void>;
  deleteFile(filename: string): void;
  listFiles(): string[];
}

function isAllowedHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeHex(raw: unknown): string | null {
  return typeof raw === 'string' && HEX_COLOR_RE.test(raw) ? raw.toUpperCase() : null;
}

function normalizeStatusBar(raw: unknown): OrgSplashStatusBarStyle | null {
  return raw === 'dark' || raw === 'light' ? raw : null;
}

function isSafeFilename(raw: unknown): raw is string {
  return typeof raw === 'string' && SAFE_FILENAME_RE.test(raw);
}

/** 按文件魔数判定图片格式，拒绝非图片或伪装扩展名内容。 */
export function sniffMobileSplashImageExt(bytes: Uint8Array): 'png' | 'jpg' | 'webp' | null {
  if (bytes.length < 12) return null;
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
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg';
  }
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

/** FNV-1a 64-bit 轻量指纹（纯 JS，零原生 crypto 依赖，供本地缓存文件命名）。 */
function stableBytesKey(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}_${bytes.length.toString(16)}`;
}

let cachedExpoFsAdapter: MobileOrgSplashFsAdapter | null | undefined;

function getDefaultFsAdapter(): MobileOrgSplashFsAdapter | null {
  if (cachedExpoFsAdapter !== undefined) return cachedExpoFsAdapter;
  try {
    // 延迟 require 保证在无 Expo 原生模块的纯 jsdom/node 单测中安全回退为 null
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const expoFs = require('expo-file-system') as {
      Directory: new (...uris: unknown[]) => {
        exists: boolean;
        create(options?: { idempotent?: boolean; intermediates?: boolean }): void;
        list(): Array<{ name: string }>;
      };
      File: new (...uris: unknown[]) => {
        exists: boolean;
        uri: string;
        textSync(): string;
        write(content: Uint8Array): Promise<void>;
        writeSync(content: string): void;
        delete(): void;
      };
      Paths: { document: unknown };
    };
    if (!expoFs?.Paths?.document || !expoFs.Directory || !expoFs.File) {
      cachedExpoFsAdapter = null;
      return null;
    }
    const ensureDir = () => {
      const dir = new expoFs.Directory(expoFs.Paths.document, MOBILE_ORG_SPLASH_DIR_NAME);
      if (!dir.exists) dir.create({ idempotent: true, intermediates: true });
      return dir;
    };
    const fileOf = (filename: string) =>
      new expoFs.File(expoFs.Paths.document, MOBILE_ORG_SPLASH_DIR_NAME, filename);

    cachedExpoFsAdapter = {
      readTextSync(filename) {
        try {
          const file = fileOf(filename);
          if (!file.exists) return null;
          return file.textSync();
        } catch {
          return null;
        }
      },
      fileExistsSync(filename) {
        try {
          return fileOf(filename).exists;
        } catch {
          return false;
        }
      },
      fileUri(filename) {
        return fileOf(filename).uri;
      },
      async writeText(filename, text) {
        ensureDir();
        // Publish within the current sync generation, without yielding to
        // logout or an account switch during the manifest write.
        fileOf(filename).writeSync(text);
      },
      async writeBytes(filename, bytes) {
        ensureDir();
        await fileOf(filename).write(bytes);
      },
      deleteFile(filename) {
        try {
          const file = fileOf(filename);
          if (file.exists) file.delete();
        } catch {
          // ignore
        }
      },
      listFiles() {
        try {
          const dir = new expoFs.Directory(expoFs.Paths.document, MOBILE_ORG_SPLASH_DIR_NAME);
          if (!dir.exists) return [];
          return dir.list().map((entry) => entry.name);
        } catch {
          return [];
        }
      },
    };
    return cachedExpoFsAdapter;
  } catch {
    cachedExpoFsAdapter = null;
    return null;
  }
}

function emptyPersistedSlot(): PersistedSlot {
  return { lightUrl: null, darkUrl: null, lightFile: null, darkFile: null, bgLight: null, bgDark: null };
}

function parsePersistedSlot(raw: unknown): PersistedSlot {
  if (!raw || typeof raw !== 'object') return emptyPersistedSlot();
  const s = raw as Partial<PersistedSlot>;
  return {
    lightUrl: typeof s.lightUrl === 'string' ? s.lightUrl : null,
    darkUrl: typeof s.darkUrl === 'string' ? s.darkUrl : null,
    lightFile: isSafeFilename(s.lightFile) ? s.lightFile : null,
    darkFile: isSafeFilename(s.darkFile) ? s.darkFile : null,
    bgLight: normalizeHex(s.bgLight),
    bgDark: normalizeHex(s.bgDark),
  };
}

function readManifestSync(fsAdapter: MobileOrgSplashFsAdapter): PersistedMobileOrgSplashManifest | null {
  try {
    const raw = fsAdapter.readTextSync(MOBILE_ORG_SPLASH_MANIFEST_NAME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedMobileOrgSplashManifest>;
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
    const mobileBase = parsePersistedSlot(parsed.mobile);
    const mobileRaw = (parsed.mobile ?? {}) as Partial<PersistedMobileOrgSplashManifest['mobile']>;
    return {
      orgId: parsed.orgId,
      version: parsed.version,
      fitMode: parsed.fitMode === 'contain' ? 'contain' : 'cover',
      mobile: {
        ...mobileBase,
        statusBarLight: normalizeStatusBar(mobileRaw.statusBarLight),
        statusBarDark: normalizeStatusBar(mobileRaw.statusBarDark),
      },
      tablet: parsePersistedSlot(parsed.tablet),
      desktopFallback: parsePersistedSlot(parsed.desktopFallback),
    };
  } catch {
    return null;
  }
}

function materializeSlot(slot: PersistedSlot, fsAdapter: MobileOrgSplashFsAdapter): MobileCachedSlot {
  const lightUri = slot.lightFile && fsAdapter.fileExistsSync(slot.lightFile)
    ? fsAdapter.fileUri(slot.lightFile)
    : null;
  const darkUri = slot.darkFile && fsAdapter.fileExistsSync(slot.darkFile)
    ? fsAdapter.fileUri(slot.darkFile)
    : null;
  return {
    lightUri,
    darkUri,
    bgLight: slot.bgLight,
    bgDark: slot.bgDark,
  };
}

/** 冷启动首帧同步读取本地已缓存的企业启动图（文件缺失/损坏时返回 null）。 */
export function readActiveMobileOrgSplashSync(
  fsAdapter: MobileOrgSplashFsAdapter | null = getDefaultFsAdapter(),
): MobileActiveOrgSplash | null {
  if (!fsAdapter) return null;
  const manifest = readManifestSync(fsAdapter);
  if (!manifest) return null;

  const mobileBase = materializeSlot(manifest.mobile, fsAdapter);
  const tablet = materializeSlot(manifest.tablet, fsAdapter);
  const desktopFallback = materializeSlot(manifest.desktopFallback, fsAdapter);
  const hasAny = Boolean(
    mobileBase.lightUri
      || mobileBase.darkUri
      || tablet.lightUri
      || tablet.darkUri
      || desktopFallback.lightUri
      || desktopFallback.darkUri,
  );
  if (!hasAny) return null;

  return {
    orgId: manifest.orgId,
    version: manifest.version,
    fitMode: manifest.fitMode,
    mobile: {
      ...mobileBase,
      statusBarLight: manifest.mobile.statusBarLight,
      statusBarDark: manifest.mobile.statusBarDark,
    },
    tablet,
    desktopFallback,
  };
}

export interface MobileOrgSplashPresentation {
  uri: string;
  backgroundColor: string | null;
  fitMode: OrgSplashFitMode;
  statusBarStyle: OrgSplashStatusBarStyle;
}

/** 按当前设备形态（手机 / 平板横竖屏）与浅深模式解析最终展示素材。 */
export function resolveMobileOrgSplashPresentation(
  splash: MobileActiveOrgSplash | null,
  options: { theme: 'light' | 'dark'; isTablet: boolean; isLandscape: boolean },
): MobileOrgSplashPresentation | null {
  if (!splash) return null;
  const { theme, isTablet, isLandscape } = options;
  const dark = theme === 'dark';
  const pickFromSlot = (slot: MobileCachedSlot) => {
    const themedUri = dark ? slot.darkUri : slot.lightUri;
    const themedBg = dark ? slot.bgDark : slot.bgLight;
    const uri = themedUri ?? (dark ? slot.lightUri : slot.darkUri);
    if (!uri) return null;
    return {
      uri,
      bg: themedBg ?? (!themedUri ? (dark ? slot.bgLight : slot.bgDark) : null),
      inheritsMobileStyle: slot === splash.mobile && !themedUri && !themedBg,
    };
  };

  let chosen: ReturnType<typeof pickFromSlot>;
  if (isTablet) {
    chosen = pickFromSlot(splash.tablet)
      ?? (isLandscape ? pickFromSlot(splash.desktopFallback) : null)
      ?? pickFromSlot(splash.mobile)
      ?? pickFromSlot(splash.desktopFallback);
  } else {
    chosen = pickFromSlot(splash.mobile);
  }
  if (!chosen) return null;

  const themedStyle = dark ? splash.mobile.statusBarDark : splash.mobile.statusBarLight;
  const fallbackStyle = dark ? splash.mobile.statusBarLight : splash.mobile.statusBarDark;
  const statusBarStyle = themedStyle
    ?? (chosen.inheritsMobileStyle ? fallbackStyle : null)
    ?? (dark ? 'light' : 'dark');

  return {
    uri: chosen.uri,
    backgroundColor: chosen.bg,
    fitMode: splash.fitMode,
    statusBarStyle,
  };
}

interface MobileSplashScopeState {
  generation: number;
  inFlight: {
    generation: number;
    signature: string;
    orgId: string;
    controller: AbortController;
    promise: Promise<void>;
  } | null;
}

const mobileScopeStates = new WeakMap<MobileOrgSplashFsAdapter, MobileSplashScopeState>();

function getScopeState(fsAdapter: MobileOrgSplashFsAdapter): MobileSplashScopeState {
  let state = mobileScopeStates.get(fsAdapter);
  if (!state) {
    state = { generation: 0, inFlight: null };
    mobileScopeStates.set(fsAdapter, state);
  }
  return state;
}

function advanceScopeGeneration(state: MobileSplashScopeState): number {
  state.generation += 1;
  if (state.inFlight) {
    state.inFlight.controller.abort();
    state.inFlight = null;
  }
  return state.generation;
}

export function clearActiveMobileOrgSplash(
  fsAdapter: MobileOrgSplashFsAdapter | null = getDefaultFsAdapter(),
): void {
  if (!fsAdapter) return;
  const state = getScopeState(fsAdapter);
  advanceScopeGeneration(state);
  fsAdapter.deleteFile(MOBILE_ORG_SPLASH_MANIFEST_NAME);
}

async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Uint8Array | null> {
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
      if (chunks.length === 1) return chunks[0]!;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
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
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
  return bytes;
}

async function downloadAndCacheImage(
  url: string | null,
  fsAdapter: MobileOrgSplashFsAdapter,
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
    if (Number.isFinite(contentLength) && contentLength > MOBILE_ORG_SPLASH_MAX_BYTES) {
      controller.abort();
      void res.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readResponseBytesWithLimit(res, MOBILE_ORG_SPLASH_MAX_BYTES, controller);
    if (!bytes || !isCurrent()) return null;
    const ext = sniffMobileSplashImageExt(bytes);
    if (!ext) return null;
    const filename = `${stableBytesKey(bytes)}.${ext}`;
    if (!isCurrent()) return null;
    if (!fsAdapter.fileExistsSync(filename)) {
      await fsAdapter.writeBytes(filename, bytes);
    }
    return isCurrent() ? filename : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function slotMatchesExisting(
  slot: PersistedSlot | undefined,
  lightUrl: string | null,
  darkUrl: string | null,
  bgLight: string | null,
  bgDark: string | null,
  fsAdapter: MobileOrgSplashFsAdapter,
): boolean {
  if (!slot) return false;
  if (slot.lightUrl !== lightUrl || slot.darkUrl !== darkUrl) return false;
  if (slot.bgLight !== bgLight || slot.bgDark !== bgDark) return false;
  const lightOk = lightUrl === null
    ? slot.lightFile === null
    : Boolean(slot.lightFile && fsAdapter.fileExistsSync(slot.lightFile));
  const darkOk = darkUrl === null
    ? slot.darkFile === null
    : Boolean(slot.darkFile && fsAdapter.fileExistsSync(slot.darkFile));
  return lightOk && darkOk;
}

/**
 * 后台同步 Mobile 企业启动图缓存；永不抛错，不影响登录或刷新主链路。
 */
export async function syncMobileOrgSplashCache(
  membership: AuthMembership | null,
  options: {
    fsAdapter?: MobileOrgSplashFsAdapter | null;
    fetchImpl?: typeof fetch;
    isTablet?: boolean;
  } = {},
): Promise<void> {
  const fsAdapter = options.fsAdapter !== undefined ? options.fsAdapter : getDefaultFsAdapter();
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!fsAdapter) return;
  const state = getScopeState(fsAdapter);

  if (!membership || membership.kind !== 'org' || !membership.orgId) {
    clearActiveMobileOrgSplash(fsAdapter);
    return;
  }

  if (membership.orgSplash === undefined) {
    if (state.inFlight && state.inFlight.orgId !== membership.orgId) {
      advanceScopeGeneration(state);
    }
    const existing = readManifestSync(fsAdapter);
    if (existing && existing.orgId !== membership.orgId) {
      clearActiveMobileOrgSplash(fsAdapter);
    }
    return;
  }

  if (membership.orgSplash === null) {
    clearActiveMobileOrgSplash(fsAdapter);
    for (const name of fsAdapter.listFiles()) {
      if (name !== MOBILE_ORG_SPLASH_MANIFEST_NAME) fsAdapter.deleteFile(name);
    }
    return;
  }

  const splash = membership.orgSplash;
  const wantTabletAssets = options.isTablet === true;

  const mobileLightUrl = isAllowedHttpsUrl(splash.mobile.lightUrl) ? splash.mobile.lightUrl : null;
  const mobileDarkUrl = isAllowedHttpsUrl(splash.mobile.darkUrl) ? splash.mobile.darkUrl : null;
  const tabletLightUrl = wantTabletAssets && isAllowedHttpsUrl(splash.tablet.lightUrl) ? splash.tablet.lightUrl : null;
  const tabletDarkUrl = wantTabletAssets && isAllowedHttpsUrl(splash.tablet.darkUrl) ? splash.tablet.darkUrl : null;
  const desktopFallbackLightUrl = wantTabletAssets && isAllowedHttpsUrl(splash.desktop.lightUrl)
    ? splash.desktop.lightUrl
    : null;
  const desktopFallbackDarkUrl = wantTabletAssets && isAllowedHttpsUrl(splash.desktop.darkUrl)
    ? splash.desktop.darkUrl
    : null;

  if (
    !mobileLightUrl
    && !mobileDarkUrl
    && !tabletLightUrl
    && !tabletDarkUrl
    && !desktopFallbackLightUrl
    && !desktopFallbackDarkUrl
  ) {
    clearActiveMobileOrgSplash(fsAdapter);
    return;
  }

  const fitMode: OrgSplashFitMode = splash.fitMode === 'contain' ? 'contain' : 'cover';
  const mobileBgLight = normalizeHex(splash.mobile.bgLight);
  const mobileBgDark = normalizeHex(splash.mobile.bgDark);
  const mobileStatusBarLight = normalizeStatusBar(splash.mobile.statusBarLight);
  const mobileStatusBarDark = normalizeStatusBar(splash.mobile.statusBarDark);
  const tabletBgLight = normalizeHex(splash.tablet.bgLight);
  const tabletBgDark = normalizeHex(splash.tablet.bgDark);
  const desktopBgLight = normalizeHex(splash.desktop.bgLight);
  const desktopBgDark = normalizeHex(splash.desktop.bgDark);

  const signature = JSON.stringify([
    membership.orgId,
    splash.version,
    fitMode,
    mobileLightUrl,
    mobileDarkUrl,
    mobileBgLight,
    mobileBgDark,
    mobileStatusBarLight,
    mobileStatusBarDark,
    tabletLightUrl,
    tabletDarkUrl,
    tabletBgLight,
    tabletBgDark,
    desktopFallbackLightUrl,
    desktopFallbackDarkUrl,
    desktopBgLight,
    desktopBgDark,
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

  const existing = readManifestSync(fsAdapter);
  if (
    existing
    && existing.orgId === membership.orgId
    && existing.version === splash.version
    && existing.fitMode === fitMode
    && existing.mobile.statusBarLight === mobileStatusBarLight
    && existing.mobile.statusBarDark === mobileStatusBarDark
    && slotMatchesExisting(existing.mobile, mobileLightUrl, mobileDarkUrl, mobileBgLight, mobileBgDark, fsAdapter)
    && slotMatchesExisting(existing.tablet, tabletLightUrl, tabletDarkUrl, tabletBgLight, tabletBgDark, fsAdapter)
    && slotMatchesExisting(
      existing.desktopFallback,
      existing.tablet.lightFile || existing.tablet.darkFile ? null : desktopFallbackLightUrl,
      existing.tablet.lightFile || existing.tablet.darkFile ? null : desktopFallbackDarkUrl,
      desktopBgLight,
      desktopBgDark,
      fsAdapter,
    )
  ) {
    return;
  }

  const controller = new AbortController();
  const promise = (async () => {
    try {
      const cachedByUrl = new Map<string, string>();
      if (existing) {
        for (const slot of [existing.mobile, existing.tablet, existing.desktopFallback]) {
          if (slot.lightUrl && slot.lightFile && fsAdapter.fileExistsSync(slot.lightFile)) {
            cachedByUrl.set(slot.lightUrl, slot.lightFile);
          }
          if (slot.darkUrl && slot.darkFile && fsAdapter.fileExistsSync(slot.darkFile)) {
            cachedByUrl.set(slot.darkUrl, slot.darkFile);
          }
        }
      }
      // 同一轮同步内按 URL 合并下载 Promise，避免平板跨槽位复用同图时发起重复 fetch。
      const downloadsByUrl = new Map<string, Promise<string | null>>();
      const resolveSlotFile = (url: string | null): Promise<string | null> => {
        if (!url) return Promise.resolve(null);
        const cached = cachedByUrl.get(url);
        if (cached) return Promise.resolve(cached);
        let pending = downloadsByUrl.get(url);
        if (!pending) {
          pending = downloadAndCacheImage(url, fsAdapter, fetchImpl, controller.signal, isCurrent);
          downloadsByUrl.set(url, pending);
        }
        return pending;
      };

      const [
        mobileLightFile,
        mobileDarkFile,
        tabletLightFile,
        tabletDarkFile,
      ] = await Promise.all([
        resolveSlotFile(mobileLightUrl),
        resolveSlotFile(mobileDarkUrl),
        resolveSlotFile(tabletLightUrl),
        resolveSlotFile(tabletDarkUrl),
      ]);

      if (!isCurrent()) return;
      // Either tablet image covers both themes and orientations. Only request
      // desktop art when neither tablet image is available.
      const useDesktopFallback = !tabletLightFile && !tabletDarkFile;
      const [desktopLightFile, desktopDarkFile] = useDesktopFallback
        ? await Promise.all([resolveSlotFile(desktopFallbackLightUrl), resolveSlotFile(desktopFallbackDarkUrl)])
        : [null, null];
      if (!isCurrent()) return;

      const keep = new Set<string>([MOBILE_ORG_SPLASH_MANIFEST_NAME]);
      for (const f of [
        mobileLightFile,
        mobileDarkFile,
        tabletLightFile,
        tabletDarkFile,
        desktopLightFile,
        desktopDarkFile,
      ]) {
        if (f) keep.add(f);
      }

      if (keep.size === 1) {
        const latestExisting = readManifestSync(fsAdapter);
        if (latestExisting && latestExisting.orgId !== membership.orgId && isCurrent()) {
          fsAdapter.deleteFile(MOBILE_ORG_SPLASH_MANIFEST_NAME);
        }
        return;
      }

      const nextManifest: PersistedMobileOrgSplashManifest = {
        orgId: membership.orgId!,
        version: splash.version,
        fitMode,
        mobile: {
          lightUrl: mobileLightUrl,
          darkUrl: mobileDarkUrl,
          lightFile: mobileLightFile,
          darkFile: mobileDarkFile,
          bgLight: mobileBgLight,
          bgDark: mobileBgDark,
          statusBarLight: mobileStatusBarLight,
          statusBarDark: mobileStatusBarDark,
        },
        tablet: {
          lightUrl: tabletLightUrl,
          darkUrl: tabletDarkUrl,
          lightFile: tabletLightFile,
          darkFile: tabletDarkFile,
          bgLight: tabletBgLight,
          bgDark: tabletBgDark,
        },
        desktopFallback: {
          lightUrl: useDesktopFallback ? desktopFallbackLightUrl : null,
          darkUrl: useDesktopFallback ? desktopFallbackDarkUrl : null,
          lightFile: desktopLightFile,
          darkFile: desktopDarkFile,
          bgLight: desktopBgLight,
          bgDark: desktopBgDark,
        },
      };

      try {
        if (!isCurrent()) return;
        await fsAdapter.writeText(MOBILE_ORG_SPLASH_MANIFEST_NAME, JSON.stringify(nextManifest));
        if (!isCurrent()) return;
        for (const name of fsAdapter.listFiles()) {
          if (!keep.has(name)) fsAdapter.deleteFile(name);
        }
      } catch {
        // 忽略落盘异常，保留回退能力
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
