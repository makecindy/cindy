import { localMediaUrlOptions, localMediaUrlPaths } from '../../shared/localMediaUrl';
import { isOutsideWorkingShare, NETWORK_FILE_KEY_PARAM, NETWORK_PREFIX_RE, windowsNetworkShare } from '../../shared/networkPath';
import { stripTrailingPathSeparators, stripWindowsDriveUriSlash } from '../../shared/pathText';
import { isWindowsPathLike } from '../../shared/workingDir';
import { isSshRewritableMediaUrl, type RemoteMediaOrigin } from '../../shared/remoteMediaUrl';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)(\?.*)?$/i;
export const MODEL_EXT_RE = /\.(glb|gltf|fbx)(\?.*)?$/i;
const HAS_EXT_RE = /\.[a-z0-9]{1,10}(\?.*)?$/i;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const POSIX_ABS_PATH_RE = /^\/[^/\s][^\s]*\.[a-z0-9]{1,10}(\?[^\s]*)?$/i;
const REL_PATH_WITH_SEP_AND_EXT_RE = /^[^\s:]*[\\/][^\s:]+\.[a-z0-9]{1,10}(\?[^\s]*)?$/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const TRAILING_SEP_RE = /[\\/]$/;

export type LocalHrefKind =
  | 'image-local'
  | 'model-local'
  | 'text-local'
  | 'external'
  | 'directory';
export interface KnownLocalFileRef {
  name: string;
  path: string;
}

export function looksLikeDirectoryPath(text: string): boolean {
  if (!text) return false;
  return TRAILING_SEP_RE.test(text);
}

export function looksLikeFilePath(text: string): boolean {
  if (!text) return false;
  if (text.includes('\n')) return false;
  if (URL_SCHEME_RE.test(text)) return false;
  if (looksLikeDirectoryPath(text)) return false;
  if (WIN_ABS_RE.test(text)) return true;
  if (POSIX_ABS_PATH_RE.test(text)) return true;
  if (REL_PATH_WITH_SEP_AND_EXT_RE.test(text)) return true;
  return false;
}

export function classifyMarkdownHref(href: string | undefined): LocalHrefKind {
  if (!href) return 'external';
  if (/^https?:\/\//i.test(href)) return 'external';
  if (href.startsWith('#')) return 'external';
  if (URL_SCHEME_RE.test(href) && !href.startsWith('file://')) return 'external';

  let probe = href;
  if (probe.startsWith('file://')) probe = probe.slice(7);

  const looksLocal =
    probe.startsWith('/') ||
    WIN_ABS_RE.test(probe) ||
    probe.includes('/') ||
    probe.includes('\\') ||
    HAS_EXT_RE.test(probe);

  if (!looksLocal) return 'external';
  if (looksLikeDirectoryPath(probe)) return 'directory';
  if (IMAGE_EXT_RE.test(probe)) return 'image-local';
  if (MODEL_EXT_RE.test(probe)) return 'model-local';
  return 'text-local';
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripQueryAndHash(value: string): string {
  const hashIdx = value.indexOf('#');
  const beforeHash = hashIdx >= 0 ? value.slice(0, hashIdx) : value;
  const queryIdx = beforeHash.indexOf('?');
  return queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
}

function basenameFromPathLike(value: string): string {
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return slash >= 0 ? value.slice(slash + 1) : value;
}

export function resolveKnownLocalFileHref(
  href: string,
  files: readonly KnownLocalFileRef[] | undefined,
): string | null {
  if (!href || !files || files.length === 0) return null;
  const decoded = safeDecodeURIComponent(stripQueryAndHash(href.trim()));
  if (/^(?:file:\/\/|[\\/]|[a-z]:[\\/]|~[\\/])/i.test(decoded)) return null;
  const wanted = basenameFromPathLike(decoded).toLowerCase();
  if (!wanted) return null;

  const matches = files.filter((file) => {
    const name = basenameFromPathLike(file.name).toLowerCase();
    const pathName = basenameFromPathLike(file.path).toLowerCase();
    return wanted === name || wanted === pathName;
  });

  if (matches.length !== 1) return null;
  return matches[0].path;
}

function stripFileUrlDriveSlashes(decoded: string, windowsOwner: boolean): string {
  if (windowsOwner) {
    if (/^[\\/]+[A-Za-z]:$/.test(decoded)) return `${decoded.replace(/^[\\/]+/, '')}/`;
    if (/^[\\/]+[A-Za-z]:[\\/]/.test(decoded)) return decoded.replace(/^[\\/]+/, '');
  }
  return stripWindowsDriveUriSlash(decoded);
}

function fileUrlToPath(href: string, windowsOwner = false): string {
  const rest = href.slice('file://'.length);
  const authorityEnd = rest.search(/[\\/]/);
  const host = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  const decodedHost = safeDecodeURIComponent(host);
  if (!host) {
    return stripFileUrlDriveSlashes(safeDecodeURIComponent(rest), windowsOwner);
  }
  if (/^(?:\.\.?|\?)$/.test(decodedHost)) {
    return stripWindowsDriveUriSlash(safeDecodeURIComponent(rest));
  }
  if (/^[A-Za-z]:$/.test(host)) return safeDecodeURIComponent(rest);
  if (host.toLowerCase() === 'localhost') {
    const localPath = safeDecodeURIComponent(rest.slice(host.length) || '/').replace(/^[\\/]+/, '/');
    return stripWindowsDriveUriSlash(localPath);
  }
  const uncHost = /[\\/]/.test(decodedHost) ? host : decodedHost;
  const sharePath = safeDecodeURIComponent(rest.slice(host.length)).replace(/\//g, '\\');
  return `\\\\${uncHost}${sharePath}`;
}

export function resolveLocalPath(href: string, cwd: string): string {
  if (href.startsWith('file://')) {
    const localPath = fileUrlToPath(href, isWindowsPathLike(cwd));
    return /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(cwd) && /^[\\/]{2}/.test(localPath)
      ? localPath.replace(/\//g, '\\') : localPath;
  }
  href = normalizeWindowsDriveHref(href, cwd);
  if (href.startsWith('/')) return href;
  if (WIN_ABS_RE.test(href)) return href;
  if (href.startsWith('\\\\')) return href;

  const isWin = cwd.includes('\\');
  const sep = isWin ? '\\' : '/';
  const trimmedCwd = stripTrailingPathSeparators(cwd);
  const normalizedHref = isWin ? href.replace(/\//g, '\\') : href;
  return `${trimmedCwd}${sep}${normalizedHref}`;
}

export function resolveToolFilePath(rawPath: string, workingDir: string): string {
  if (!rawPath || !workingDir) return rawPath;
  if (rawPath.startsWith('/')) return rawPath;
  return resolveLocalPath(rawPath.replace(/^(?:\.[\\/]+)+/, ''), workingDir);
}

export type SmartResolveResult =
  | { status: 'unique'; absPath: string; kind?: 'file' | 'directory' }
  | { status: 'multiple'; candidates: string[] }
  | { status: 'none'; fallbackAbsPath: string };

function normalizeWindowsDriveHref(href: string, workingDir: string): string {
  if (!isWindowsPathLike(workingDir)) return href;
  return stripWindowsDriveUriSlash(href);
}

function toMainLookupHref(href: string, workingDir: string): string {
  if (!href.startsWith('file://')) return normalizeWindowsDriveHref(href, workingDir);
  return resolveLocalPath(href, workingDir).replace(/%/g, '%25');
}

export async function resolveLocalPathSmart(
  href: string,
  workingDir: string,
  options: { refresh?: boolean } = {},
): Promise<SmartResolveResult> {
  const fallback = resolveLocalPath(href, workingDir);
  const lookupHref = toMainLookupHref(href, workingDir);
  const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as
    | { resolvePath?: typeof window.electronAPI.resolvePath }
    | undefined;
  if (!api?.resolvePath) {
    return { status: 'none', fallbackAbsPath: fallback };
  }
  try {
    const r = await api.resolvePath({ href: lookupHref, workingDir, ...(options.refresh ? { refresh: true } : {}) });
    if (r.status === 'unique' && r.candidates[0]) {
      return { status: 'unique', absPath: r.candidates[0], ...(r.kind ? { kind: r.kind } : {}) };
    }
    if (r.status === 'multiple') {
      return { status: 'multiple', candidates: r.candidates };
    }
    return { status: 'none', fallbackAbsPath: fallback };
  } catch {
    return { status: 'none', fallbackAbsPath: fallback };
  }
}

const SMART_RESOLVE_CACHE_CAP = 500;
const smartResolveCache = new Map<string, SmartResolveResult>();
const smartResolveInflight = new Map<string, Promise<SmartResolveResult>>();
const smartResolveCheckedAt = new Map<string, number>();
const smartRevalidateInflight = new Map<string, Promise<SmartResolveResult>>();
const smartLookupSentAt = new Map<string, number>();
const NEGATIVE_RECHECK_MIN_MS = 2_000;

function smartResolveCacheKey(workingDir: string, href: string): string {
  return `${workingDir}::${href}`;
}

export function peekResolveLocalPathSmart(
  href: string,
  workingDir: string,
): SmartResolveResult | undefined {
  return smartResolveCache.get(smartResolveCacheKey(workingDir, href));
}

interface PendingBatchEntry {
  resolvers: Array<(result: SmartResolveResult) => void>;
}
let pendingBatch = new Map<string, Map<string, PendingBatchEntry>>();
let pendingRevalidateBatch = new Map<string, Map<string, PendingBatchEntry>>();
let flushScheduled = false;

function enqueueBatch(
  batches: Map<string, Map<string, PendingBatchEntry>>,
  workingDir: string,
  href: string,
  resolve: (result: SmartResolveResult) => void,
): void {
  let hrefMap = batches.get(workingDir);
  if (!hrefMap) {
    hrefMap = new Map();
    batches.set(workingDir, hrefMap);
  }
  let entry = hrefMap.get(href);
  if (!entry) {
    entry = { resolvers: [] };
    hrefMap.set(href, entry);
  }
  entry.resolvers.push(resolve);
}

function smartResultFromBatch(
  href: string,
  workingDir: string,
  raw:
    | { status: 'unique' | 'multiple' | 'none'; candidates: string[]; kind?: 'file' | 'directory' }
    | undefined,
): SmartResolveResult {
  if (raw?.status === 'unique' && raw.candidates[0]) {
    return { status: 'unique', absPath: raw.candidates[0], ...(raw.kind ? { kind: raw.kind } : {}) };
  }
  if (raw?.status === 'multiple') {
    return { status: 'multiple', candidates: raw.candidates };
  }
  return { status: 'none', fallbackAbsPath: resolveLocalPath(href, workingDir) };
}

function storeSmartResult(key: string, result: SmartResolveResult): void {
  if (!smartResolveCache.has(key) && smartResolveCache.size >= SMART_RESOLVE_CACHE_CAP) {
    const oldest = smartResolveCache.keys().next().value;
    if (oldest !== undefined) {
      smartResolveCache.delete(oldest);
      smartResolveCheckedAt.delete(oldest);
    }
  }
  smartResolveCache.set(key, result);
  smartResolveCheckedAt.set(key, Date.now());
}

function settleSmartResult(
  workingDir: string,
  href: string,
  hrefMap: Map<string, PendingBatchEntry>,
  result: SmartResolveResult,
): void {
  const key = smartResolveCacheKey(workingDir, href);
  storeSmartResult(key, result);
  smartResolveInflight.delete(key);
  smartRevalidateInflight.delete(key);
  smartLookupSentAt.delete(key);
  const entry = hrefMap.get(href);
  if (entry) for (const resolve of entry.resolvers) resolve(result);
}

export function isFileUrlHostHref(href: string, workingDir = ''): boolean {
  if (!href.startsWith('file://') || !/^[\\/]{2}/.test(fileUrlToPath(href, isWindowsPathLike(workingDir)))) {
    return false;
  }
  return /^file:\/\/[^\\/]/.test(href) || /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(workingDir);
}

function onWindows(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.platform === 'win32';
}

export function isUnrequestedShareHref(href: string, workingDir: string): boolean {
  if (!onWindows()) return false;
  const lookupPath = safeDecodeURIComponent(toMainLookupHref(href, workingDir));
  return [resolveLocalPath(lookupPath, workingDir), lookupPath]
    .some((candidate) => isOutsideWorkingShare(candidate, workingDir));
}

export function isUnrequestedShareFile(filePath: string, workingDir: string): boolean {
  return onWindows() && isOutsideWorkingShare(filePath.trim(), workingDir);
}

async function runBatchForDir(
  workingDir: string,
  hrefMap: Map<string, PendingBatchEntry>,
  revalidateNegative = false,
): Promise<void> {
  const hrefs: string[] = [];
  for (const href of hrefMap.keys()) {
    if (!isFileUrlHostHref(href, workingDir) && !isUnrequestedShareHref(href, workingDir)) {
      hrefs.push(href);
      continue;
    }
    settleSmartResult(workingDir, href, hrefMap, {
      status: 'none',
      fallbackAbsPath: resolveLocalPath(href, workingDir),
    });
  }
  if (hrefs.length === 0) return;
  const sentAt = Date.now();
  for (const href of hrefs) smartLookupSentAt.set(smartResolveCacheKey(workingDir, href), sentAt);
  const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as
    | { resolvePathBatch?: typeof window.electronAPI.resolvePathBatch }
    | undefined;

  if (!api?.resolvePathBatch) {
    for (const href of hrefs) {
      settleSmartResult(workingDir, href, hrefMap, {
        status: 'none',
        fallbackAbsPath: resolveLocalPath(href, workingDir),
      });
    }
    return;
  }

  const lookupOf = new Map<string, string>();
  for (const href of hrefs) {
    lookupOf.set(href, toMainLookupHref(href, workingDir));
  }
  const lookups = [...new Set(lookupOf.values())];

  try {
    const raw = await api.resolvePathBatch({
      hrefs: lookups,
      workingDir,
      ...(revalidateNegative ? { revalidateNegative: true } : {}),
    });
    for (const href of hrefs) {
      const result = smartResultFromBatch(href, workingDir, raw[lookupOf.get(href)!]);
      settleSmartResult(workingDir, href, hrefMap, result);
    }
  } catch {
    for (const href of hrefs) {
      const kept = revalidateNegative
        ? smartResolveCache.get(smartResolveCacheKey(workingDir, href))
        : undefined;
      settleSmartResult(
        workingDir,
        href,
        hrefMap,
        kept ?? { status: 'none', fallbackAbsPath: resolveLocalPath(href, workingDir) },
      );
    }
  }
}

function flushSmartResolveBatch(): void {
  flushScheduled = false;
  const batches = pendingBatch;
  const rechecks = pendingRevalidateBatch;
  pendingBatch = new Map();
  pendingRevalidateBatch = new Map();
  for (const [workingDir, hrefMap] of batches) {
    void runBatchForDir(workingDir, hrefMap);
  }
  for (const [workingDir, hrefMap] of rechecks) {
    void runBatchForDir(workingDir, hrefMap, true);
  }
}

function scheduleSmartResolveFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flushSmartResolveBatch);
}

export async function resolveLocalPathSmartCached(
  href: string,
  workingDir: string,
): Promise<SmartResolveResult> {
  const key = smartResolveCacheKey(workingDir, href);
  const cached = smartResolveCache.get(key);
  if (cached) return cached;
  const inflight = smartResolveInflight.get(key) ?? smartRevalidateInflight.get(key);
  if (inflight) return inflight;

  const promise = new Promise<SmartResolveResult>((resolve) => {
    enqueueBatch(pendingBatch, workingDir, href, resolve);
  });
  smartResolveInflight.set(key, promise);
  scheduleSmartResolveFlush();
  return promise;
}

export function revalidateNegativeLocalPathSmart(
  href: string,
  workingDir: string,
  boundaryAt?: number,
): Promise<SmartResolveResult> | null {
  const key = smartResolveCacheKey(workingDir, href);
  if (boundaryAt !== undefined) {
    const inflight = smartRevalidateInflight.get(key) ?? smartResolveInflight.get(key);
    if (inflight) {
      const sentAt = smartLookupSentAt.get(key);
      if (sentAt === undefined || sentAt > boundaryAt) return inflight;
      return inflight.then((result) =>
        result.status === 'unique' ? result : (queueNegativeRevalidation(key, href, workingDir) ?? result),
      );
    }
  }
  const cached = smartResolveCache.get(key);
  if (!cached || cached.status === 'unique') return null;
  const inflight = smartRevalidateInflight.get(key);
  if (inflight) return inflight;
  if (
    boundaryAt === undefined &&
    Date.now() - (smartResolveCheckedAt.get(key) ?? 0) < NEGATIVE_RECHECK_MIN_MS
  ) {
    return null;
  }
  return queueNegativeRevalidation(key, href, workingDir);
}

function queueNegativeRevalidation(
  key: string,
  href: string,
  workingDir: string,
): Promise<SmartResolveResult> | null {
  const queued = smartRevalidateInflight.get(key);
  if (queued) return queued;
  const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as
    | { resolvePathBatch?: typeof window.electronAPI.resolvePathBatch }
    | undefined;
  if (!api?.resolvePathBatch) return null;

  const promise = new Promise<SmartResolveResult>((resolve) => {
    enqueueBatch(pendingRevalidateBatch, workingDir, href, resolve);
  });
  smartRevalidateInflight.set(key, promise);
  scheduleSmartResolveFlush();
  return promise;
}

export function _clearSmartResolveCache(): void {
  smartResolveCache.clear();
  smartResolveInflight.clear();
  smartResolveCheckedAt.clear();
  smartRevalidateInflight.clear();
  smartLookupSentAt.clear();
  pendingBatch = new Map();
  pendingRevalidateBatch = new Map();
  flushScheduled = false;
}

export function toFileUrl(absPath: string): string {
  const slashes = absPath.replace(/\\/g, '/');
  const encoded = slashes.replace(/[ #?%]/g, (c) => encodeURIComponent(c));
  return slashes.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function buildLocalFileUrl(absPath: string, options = '', key?: string): string {
  return `xdt-file://local/?path=${encodeURIComponent(absPath)}${key ? `&${NETWORK_FILE_KEY_PARAM}=${key}` : ''}${options}`;
}

function networkKeyFor(absPath: string): string | undefined {
  return windowsNetworkShare(absPath) !== null && onWindows() ? window.electronAPI.networkFileKey : undefined;
}

export function toLocalFileUrl(absPath: string, revision?: string): string {
  const key = networkKeyFor(absPath);
  const options = revision ? `&v=${encodeURIComponent(revision)}` : '';
  return buildLocalFileUrl(key ? absPath.replace(/\\/g, '/') : absPath, options, key);
}

export function toDisplayedFileUrl(absPath: string, workingDir: string): string {
  return withWorkingShareKey(buildLocalFileUrl(absPath), workingDir);
}

export function withWorkingShareKey(url: string, workingDir: string): string {
  return localMediaUrlPaths(url).some((path) => isOutsideWorkingShare(path, workingDir)) ? url : withOpenedShareKey(url);
}

export function withOpenedShareKey(url: string): string {
  const [localPath, conflicting] = localMediaUrlPaths(url);
  const key = localPath && !conflicting ? networkKeyFor(localPath) : undefined;
  if (!key) return url;
  return buildLocalFileUrl(localPath.replace(/\\/g, '/'), localMediaUrlOptions(url), key)
    .replace(/^[^:]+/, url.split(':', 1)[0]);
}

export function unrequestedSharePath(
  src: string | undefined,
  workingDir: string,
  origin?: RemoteMediaOrigin | null,
): string | null {
  if (!src) return null;
  const windowsOwner = origin?.kind === 'device'
    ? !origin.ssh && isWindowsPathLike(workingDir)
    : origin?.kind !== 'ssh' && onWindows();
  if (!windowsOwner) return null;
  const isUrl = /^(?!file:)[a-z][a-z0-9+.-]+:/i.test(src);
  const trustedDir = origin === null ? '' : workingDir;
  const isOutside = (path: string) => isOutsideWorkingShare(path, trustedDir);
  if (isUrl) {
    const paths = localMediaUrlPaths(src);
    return paths.some(isOutside) ? paths[0] : null;
  }
  return [resolveLocalPath(src, workingDir), src, displayedFilePath(src, workingDir)].find(isOutside) ?? null;
}

export function normalizeXdtFileUrlForRenderer(url: string): string {
  if (!url.startsWith('xdt-file:///')) return url;
  const [absPath] = localMediaUrlPaths(url);
  return absPath ? buildLocalFileUrl(absPath, localMediaUrlOptions(url)) : url;
}

export function normalizeResolvedPathSegments(absPath: string): string {
  if (!/(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(absPath)) return absPath;
  if (absPath.startsWith('\\\\')) return absPath;
  if (absPath.startsWith('//') && onWindows()) {
    if (!windowsNetworkShare(absPath)) return absPath;
    return '/' + normalizeResolvedPathSegments(absPath.replace(/^\/+/, '/'));
  }
  const winDrive = /^([A-Za-z]:)([\\/])/.exec(absPath);
  const sep = winDrive ? winDrive[2] : '/';
  const prefix = winDrive ? `${winDrive[1]}${sep}` : absPath.startsWith('/') ? '/' : '';
  if (!prefix) return absPath;
  const rest = absPath.slice(prefix.length);
  const parts = rest.split(/[\\/]/);
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return `${prefix}${stack.join(sep)}`;
}

function displayedFilePath(src: string, workingDir: string): string {
  const localPath = src.startsWith('file://') ? resolveLocalPath(src, workingDir) : stripWindowsDriveUriSlash(src);
  return normalizeResolvedPathSegments(resolveLocalPath(localPath, workingDir));
}

export function normalizeMarkdownImageSrc(
  src: string | undefined,
  workingDir: string,
  allowPrivilegedLinks: boolean,
  origin?: RemoteMediaOrigin | null,
): string | undefined {
  if (!src) return src;
  if (!allowPrivilegedLinks) {
    return /^https?:\/\//i.test(src) ? src : undefined;
  }
  if (unrequestedSharePath(src, workingDir, origin) !== null) return undefined;
  if (src.startsWith('xdt-audio://')) {
    if (origin === null) return undefined;
    if (origin?.kind === 'ssh' && !isSshRewritableMediaUrl(src, origin.workdir)) return undefined;
    return withWorkingShareKey(src, workingDir);
  }
  const hostlessImage = src.startsWith('xdt-image:///');
  if (hostlessImage || src.startsWith('xdt-file:///')) {
    if (origin === null) return undefined;
    const normalized = normalizeXdtFileUrlForRenderer(src.replace(/^xdt-image:/, 'xdt-file:'));
    const localPath = localMediaUrlPaths(normalized)[0] ?? '';
    const onWorkingShare = Boolean(windowsNetworkShare(localPath)) && !isOutsideWorkingShare(localPath, workingDir);
    if (hostlessImage && NETWORK_PREFIX_RE.test(localPath) && !onWorkingShare) return undefined;
    if (origin?.kind === 'ssh' && !isSshRewritableMediaUrl(normalized, origin.workdir)) return undefined;
    return withWorkingShareKey(normalized, workingDir);
  }
  if (
    src.startsWith('data:') ||
    src.startsWith('http://') ||
    src.startsWith('https://') ||
    src.startsWith('xdt-image://') ||
    src.startsWith('xdt-video://') ||
    src.startsWith('cindy-media://') ||
    src.startsWith('cindy-remote-media://')
  ) {
    return src;
  }
  if (src.startsWith('xdt-file://')) {
    const normalized = normalizeXdtFileUrlForRenderer(src);
    if (origin?.kind === 'ssh' && !isSshRewritableMediaUrl(normalized, origin.workdir)) {
      return undefined;
    }
    return withWorkingShareKey(normalized, workingDir);
  }

  const displayedUrl = toDisplayedFileUrl(displayedFilePath(src, workingDir), workingDir);
  if (origin?.kind === 'ssh' && !isSshRewritableMediaUrl(displayedUrl, origin.workdir)) {
    return undefined;
  }
  return displayedUrl;
}
