import fs from 'node:fs';
import path from 'node:path';

import { authorDeclaredNamespaceReason } from '@cindy/plugin-protocol';
import { validateGhostManifest, type GhostManifest } from '../../../shared/ghost.js';
import { createLogger } from '../../logger.js';
import {
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileFollowLinks,
  readBoundedFileNoFollow,
} from '../../utils/readBoundedFile.js';
import { redactAbsolutePaths } from './git.js';

const log = createLogger('plugin-market-discover');

export const MARKETPLACE_MANIFEST_PATHS = [
  '.agents/plugins/marketplace.json',
  '.agents/plugins/api_marketplace.json',
  '.claude-plugin/marketplace.json',
  '.cursor-plugin/marketplace.json',
] as const;

const MARKETPLACE_MANIFEST_MAX_BYTES = 1024 * 1024;

const MARKETPLACE_MAX_PLUGIN_ENTRIES = 512;

const MARKET_NAME_MAX_CHARS = 128;

const SKIP_LOG_DETAIL_LIMIT = 20;

const SKIP_LOG_TEXT_MAX_CHARS = 200;

// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

async function readBoundedJsonFile(
  filePath: string,
  maxBytes: number,
  realRoot: string,
): Promise<unknown | null> {
  const bytes = await readBoundedFileNoFollow(filePath, maxBytes, {
    containWithin: realRoot,
  });
  if (bytes === null) return null;
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

async function readBoundedManifest(
  filePath: string,
  realRoot: string,
): Promise<unknown | null> {
  const bytes = await readBoundedFileFollowLinks(filePath, MARKETPLACE_MANIFEST_MAX_BYTES, {
    containWithin: realRoot,
  });
  if (bytes === null) return null;
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

function sanitizedDetail(error: unknown): string {
  return redactAbsolutePaths(error instanceof Error ? error.message : String(error)).slice(0, 256);
}

export type DiscoverError =
  | 'MARKET_MANIFEST_MISSING'
  | 'MARKET_SOURCE_INVALID';

export interface DiscoveredMarketPlugin {
  ghostId: string;
  version: string;
  dir: string;
  manifest: GhostManifest;
}

export const discoveredPackageReads = new WeakMap<DiscoveredMarketPlugin, MarketDiscoveryReads>();

export interface DiscoveredMarketplace {
  name: string;
  displayName: string | null;
  plugins: DiscoveredMarketPlugin[];
  skippedCount: number;
  unreadableCount: number;
}

export type DiscoverResult =
  | { ok: true; marketplace: DiscoveredMarketplace }
  | { ok: false; code: DiscoverError; detail?: string };

interface RawMarketplaceManifest {
  name?: unknown;
  interface?: unknown;
  plugins?: unknown;
}

function pluginEntryRelativePath(source: unknown): string | null {
  if (typeof source === 'string') return source;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const record = source as Record<string, unknown>;
    if (record.source === 'local' && typeof record.path === 'string') return record.path;
    return null;
  }
  return null;
}

type PluginDirResolution =
  | { kind: 'ok'; plugin: DiscoveredMarketPlugin }
  | ({ kind: 'invalid' } & PluginSkipInfo)
  | ({ kind: 'unreadable' } & PluginSkipInfo);

type PluginSkipReason =
  | 'entry-not-object'
  | 'source-unsupported'
  | 'path-not-relative'
  | 'escapes-root'
  | 'dir-missing'
  | 'dir-unresolvable'
  | 'manifest-missing'
  | 'manifest-symlink-rejected'
  | 'manifest-bounded-read-rejected'
  | 'manifest-open-failed'
  | 'manifest-unreadable'
  | 'manifest-unparsable'
  | 'manifest-invalid'
  | 'duplicate-ghost-id';

interface PluginSkipInfo {
  reason: PluginSkipReason;
  errno?: string;
}

const TRANSIENT_FS_CODES = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'EAGAIN',
  'ETIMEDOUT',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'ESTALE',
]);

function classifyFsFailure(error: unknown): 'invalid' | 'unreadable' {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code && TRANSIENT_FS_CODES.has(code) ? 'unreadable' : 'invalid';
}

function errnoOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function manifestReadReason(
  kind: 'invalid' | 'unreadable',
  errno: string | undefined,
): PluginSkipReason {
  if (kind === 'unreadable') return 'manifest-unreadable';
  if (errno === 'ENOENT') return 'manifest-missing';
  if (errno === 'ELOOP') return 'manifest-symlink-rejected';
  return 'manifest-open-failed';
}

const LOG_UNSAFE_LINE_BREAKS = '\\u0085\\u2028\\u2029';

const LOG_UNSAFE_CHARS = new RegExp(
  `${FORBIDDEN_NAME_CHARS.source}|[${LOG_UNSAFE_LINE_BREAKS}]`,
  'g',
);

function logSafeText(value: string): string {
  return value.replace(LOG_UNSAFE_CHARS, '').slice(0, SKIP_LOG_TEXT_MAX_CHARS);
}

function skippedBy(
  kind: 'invalid' | 'unreadable',
  reason: PluginSkipReason,
  errno: string | undefined,
): PluginDirResolution {
  const info: PluginSkipInfo = { reason, ...(errno ? { errno } : {}) };
  return kind === 'invalid' ? { kind: 'invalid', ...info } : { kind: 'unreadable', ...info };
}

export interface MarketDiscoveryReads {
  directory(path: string): void;
  file(path: string): fs.BigIntStats;
  read(path: string, limit: number): Promise<{ bytes: Buffer; stat: fs.BigIntStats }>;
}

async function resolvePluginDir(
  marketRoot: string,
  relPath: string,
  reads?: MarketDiscoveryReads,
): Promise<PluginDirResolution> {
  const trimmed = relPath.trim();
  if (!trimmed || path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    return { kind: 'invalid', reason: 'path-not-relative' };
  }
  const dir = path.resolve(marketRoot, trimmed);
  const rootWithSep = marketRoot.endsWith(path.sep) ? marketRoot : `${marketRoot}${path.sep}`;
  if (dir !== marketRoot && !dir.startsWith(rootWithSep)) {
    return { kind: 'invalid', reason: 'escapes-root' };
  }

  let realRoot: string;
  let realDir: string;
  try {
    reads?.directory(dir);
    [realRoot, realDir] = await Promise.all([
      fs.promises.realpath(marketRoot),
      fs.promises.realpath(dir),
    ]);
  } catch (error) {
    const kind = classifyFsFailure(error);
    const errno = errnoOf(error);
    return skippedBy(
      kind,
      kind === 'invalid' && errno === 'ENOENT' ? 'dir-missing' : 'dir-unresolvable',
      errno,
    );
  }
  const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (realDir !== realRoot && !realDir.startsWith(realRootWithSep)) {
    return { kind: 'invalid', reason: 'escapes-root' };
  }

  let raw: unknown;
  try {
    raw = reads ? JSON.parse((await reads.read(path.join(dir, 'ghost.json'), GHOST_MANIFEST_MAX_BYTES)).bytes.toString('utf8')) : await readBoundedJsonFile(
      path.join(realDir, 'ghost.json'),
      GHOST_MANIFEST_MAX_BYTES,
      realRoot,
    );
    if (raw === null) return { kind: 'invalid', reason: 'manifest-bounded-read-rejected' };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: 'invalid', reason: 'manifest-unparsable' };
    const kind = classifyFsFailure(error);
    const errno = errnoOf(error);
    return skippedBy(kind, manifestReadReason(kind, errno), errno);
  }
  if (authorDeclaredNamespaceReason(raw)) return { kind: 'invalid', reason: 'manifest-invalid' };
  const validated = validateGhostManifest(raw);
  if (!validated.ok) return { kind: 'invalid', reason: 'manifest-invalid' };
  return {
    kind: 'ok',
    plugin: {
      ghostId: validated.manifest.id,
      version: validated.manifest.version,
      dir: reads ? dir : realDir,
      manifest: validated.manifest,
    },
  };
}

export async function discoverMarketplace(marketRoot: string, reads?: MarketDiscoveryReads): Promise<DiscoverResult> {
  let manifestPath: string | null = null;
  for (const relPath of MARKETPLACE_MANIFEST_PATHS) {
    const candidate = path.join(marketRoot, ...relPath.split('/'));
    if (fs.existsSync(candidate)) {
      manifestPath = candidate;
      break;
    }
  }
  if (!manifestPath) return { ok: false, code: 'MARKET_MANIFEST_MISSING' };

  let realManifestPath: string;
  let realMarketRoot: string;
  try {
    reads?.file(manifestPath);
    const [realRoot, realManifest] = await Promise.all([
      fs.promises.realpath(marketRoot),
      fs.promises.realpath(manifestPath),
    ]);
    const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (!realManifest.startsWith(realRootWithSep)) {
      return {
        ok: false,
        code: 'MARKET_SOURCE_INVALID',
        detail: 'marketplace manifest escapes the marketplace root',
      };
    }
    realManifestPath = realManifest;
    realMarketRoot = realRoot;
  } catch (error) {
    return { ok: false, code: 'MARKET_SOURCE_INVALID', detail: sanitizedDetail(error) };
  }

  let raw: RawMarketplaceManifest;
  try {
    const parsed = reads ? JSON.parse((await reads.read(manifestPath, MARKETPLACE_MANIFEST_MAX_BYTES)).bytes.toString('utf8')) : await readBoundedManifest(realManifestPath, realMarketRoot);
    if (parsed === null) {
      return {
        ok: false,
        code: 'MARKET_SOURCE_INVALID',
        detail: `marketplace manifest must be a regular file within ${MARKETPLACE_MANIFEST_MAX_BYTES} bytes`,
      };
    }
    raw = parsed as RawMarketplaceManifest;
  } catch (error) {
    return { ok: false, code: 'MARKET_SOURCE_INVALID', detail: sanitizedDetail(error) };
  }
  if (!raw || typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    return { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'marketplace.json missing name' };
  }
  const name = raw.name.trim();
  if (name.length > MARKET_NAME_MAX_CHARS || FORBIDDEN_NAME_CHARS.test(name)) {
    return { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'marketplace name is invalid' };
  }
  if (!Array.isArray(raw.plugins)) {
    return { ok: false, code: 'MARKET_SOURCE_INVALID', detail: 'marketplace.json plugins must be an array' };
  }
  if (raw.plugins.length > MARKETPLACE_MAX_PLUGIN_ENTRIES) {
    return {
      ok: false,
      code: 'MARKET_SOURCE_INVALID',
      detail: `marketplace lists more than ${MARKETPLACE_MAX_PLUGIN_ENTRIES} plugins`,
    };
  }

  const rawDisplayName =
    raw.interface &&
    typeof raw.interface === 'object' &&
    !Array.isArray(raw.interface) &&
    typeof (raw.interface as Record<string, unknown>).displayName === 'string'
      ? ((raw.interface as Record<string, unknown>).displayName as string).trim()
      : null;
  const displayName =
    rawDisplayName &&
    rawDisplayName.length <= MARKET_NAME_MAX_CHARS &&
    !FORBIDDEN_NAME_CHARS.test(rawDisplayName)
      ? rawDisplayName
      : null;

  const plugins: DiscoveredMarketPlugin[] = [];
  const seenGhostIds = new Set<string>();
  let skippedCount = 0;
  let unreadableCount = 0;
  const skippedDetails: Array<{ index: number; path?: string } & PluginSkipInfo> = [];
  const noteSkip = (index: number, relPath: string | null, info: PluginSkipInfo): void => {
    if (skippedDetails.length >= SKIP_LOG_DETAIL_LIMIT) return;
    skippedDetails.push({
      index,
      ...(relPath === null ? {} : { path: logSafeText(relPath) }),
      reason: info.reason,
      ...(info.errno ? { errno: info.errno } : {}),
    });
  };
  for (const [index, entry] of raw.plugins.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      skippedCount += 1;
      noteSkip(index, null, { reason: 'entry-not-object' });
      continue;
    }
    const relPath = pluginEntryRelativePath((entry as Record<string, unknown>).source);
    if (!relPath) {
      skippedCount += 1;
      noteSkip(index, null, { reason: 'source-unsupported' });
      continue;
    }
    const resolved = await resolvePluginDir(marketRoot, relPath, reads);
    if (resolved.kind === 'unreadable') {
      unreadableCount += 1;
      noteSkip(index, relPath, resolved);
      continue;
    }
    if (resolved.kind === 'invalid') {
      skippedCount += 1;
      noteSkip(index, relPath, resolved);
      continue;
    }
    if (seenGhostIds.has(resolved.plugin.ghostId)) {
      skippedCount += 1;
      noteSkip(index, relPath, { reason: 'duplicate-ghost-id' });
      continue;
    }
    seenGhostIds.add(resolved.plugin.ghostId);
    if (reads) discoveredPackageReads.set(resolved.plugin, reads);
    plugins.push(resolved.plugin);
  }
  if (skippedCount > 0 || unreadableCount > 0) {
    const detailsTruncated = skippedCount + unreadableCount - skippedDetails.length;
    log.warn(
      'marketplace skipped plugin entries',
      JSON.stringify({
        market: logSafeText(name),
        declared: raw.plugins.length,
        accepted: plugins.length,
        skippedCount,
        unreadableCount,
        entries: skippedDetails,
        ...(detailsTruncated > 0 ? { detailsTruncated } : {}),
      }),
    );
  }

  return {
    ok: true,
    marketplace: { name, displayName, plugins, skippedCount, unreadableCount },
  };
}
