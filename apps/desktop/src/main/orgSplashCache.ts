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

export function sniffSplashImageExt(bytes: Buffer): 'png' | 'jpg' | 'webp' | null {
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
    assertCurrent?: () => void;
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
  operationCurrent: () => boolean = () => true,
): Promise<void> {
  const isCurrent = () => state.generation === expectedGen && operationCurrent();
  const assertCurrent = () => { if (!isCurrent()) throw new Error('org-splash recycle superseded'); };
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
        await state.blobStore.deleteBlobFile(entry.hash, entry.ext, 'org-splash', assertCurrent);
      } catch {
      }
    }
    if (!isCurrent()) return;
    await state.blobStore.cleanupTmpFiles(TMP_FILE_MAX_AGE_MS, 'org-splash', assertCurrent);
  } catch {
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
    }
  }
  if (scheduleRecycle) {
    void recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen);
  }
  return myGen;
}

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

export async function syncDesktopOrgSplashCache(options: {
  userDataPath: string;
  membership: AuthMembership | null;
  fetchImpl?: typeof fetch;
  assertCurrent?: () => void;
}): Promise<void> {
  const { userDataPath, membership, fetchImpl = fetch, assertCurrent } = options;
  const operationCurrent = () => {
    try { assertCurrent?.(); return true; } catch { return false; }
  };
  if (!operationCurrent()) return;
  const state = getScopeState(userDataPath);

  if (!membership || membership.kind !== 'org' || !membership.orgId) {
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen, operationCurrent);
    return;
  }

  if (membership.orgSplash === undefined) {
    if (state.inFlight && state.inFlight.orgId !== membership.orgId) {
      advanceScopeGeneration(state);
    }
    const existing = readManifestSync(userDataPath);
    if (existing && existing.orgId !== membership.orgId) {
      const gen = clearActiveManifestAndAdvance(userDataPath, false);
      await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen, operationCurrent);
    }
    return;
  }

  if (membership.orgSplash === null) {
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen, operationCurrent);
    return;
  }

  const splash = membership.orgSplash;
  const lightUrl = isAllowedHttpsUrl(splash.desktop.lightUrl) ? splash.desktop.lightUrl : null;
  const darkUrl = isAllowedHttpsUrl(splash.desktop.darkUrl) ? splash.desktop.darkUrl : null;
  if (!lightUrl && !darkUrl) {
    const gen = clearActiveManifestAndAdvance(userDataPath, false);
    await recycleUnreferencedOrgSplashBlobs(userDataPath, state, gen, operationCurrent);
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
    && state.inFlight.assertCurrent === assertCurrent
    && state.inFlight.signature === signature
    && state.inFlight.generation === state.generation
  ) {
    return state.inFlight.promise;
  }

  const myGen = advanceScopeGeneration(state);
  const isCurrent = () => state.generation === myGen && operationCurrent();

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
        const latestExisting = readManifestSync(userDataPath);
        if (latestExisting && latestExisting.orgId !== membership.orgId) {
          try {
            fs.unlinkSync(manifestPath(userDataPath));
          } catch {
          }
          await recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen, operationCurrent);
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
        await recycleUnreferencedOrgSplashBlobs(userDataPath, state, myGen, operationCurrent);
      } catch {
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
    assertCurrent,
    orgId: membership.orgId,
    controller,
    promise,
  };
  return promise;
}
