import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { SupportedLocale } from '../shared/locale.js';

export const ENDPOINT_MANIFEST_CACHE_FILE_NAME = 'endpoint-manifest-cache.json';

const MAX_CACHE_FILE_BYTES = 128 * 1024;

export interface CachedEndpointManifest {
  savedAt: string;
  sourceUrl: string;
  manifestText: string;
}

function cacheFilePath(userDataDir: string, region?: 'cn' | 'global'): string {
  return path.join(
    userDataDir,
    region ? `endpoint-manifest-cache.${region}.json` : ENDPOINT_MANIFEST_CACHE_FILE_NAME,
  );
}

function openReadOnlyNonBlocking(file: string): number {
  const nonBlock = fs.constants.O_NONBLOCK;
  if (typeof nonBlock === 'number' && nonBlock !== 0) {
    return fs.openSync(file, fs.constants.O_RDONLY | nonBlock);
  }
  return fs.openSync(file, 'r');
}

function readRegularFileWithin(file: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const pre = fs.lstatSync(file);
    if (!pre.isFile() || pre.size > maxBytes) return null;
    fd = openReadOnlyNonBlocking(file);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    if (pre.ino && stat.ino && (pre.ino !== stat.ino || pre.dev !== stat.dev)) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    const read = fs.readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, read).toString('utf8');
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

export function readEndpointManifestCache(
  userDataDir: string,
  region?: 'cn' | 'global',
): CachedEndpointManifest | null {
  const file = cacheFilePath(userDataDir, region);
  const raw = readRegularFileWithin(file, MAX_CACHE_FILE_BYTES);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const { savedAt, sourceUrl, manifestText } = record;
  if (
    typeof savedAt !== 'string' ||
    typeof sourceUrl !== 'string' ||
    typeof manifestText !== 'string' ||
    !savedAt.trim() ||
    !sourceUrl.trim() ||
    !manifestText.trim() ||
    Number.isNaN(Date.parse(savedAt))
  ) {
    return null;
  }
  return { savedAt, sourceUrl, manifestText };
}

export function writeEndpointManifestCache(
  userDataDir: string,
  entry: CachedEndpointManifest,
  region?: 'cn' | 'global',
): boolean {
  const payload = JSON.stringify(entry, null, 2);
  if (Buffer.byteLength(payload, 'utf8') > MAX_CACHE_FILE_BYTES) return false;
  const target = cacheFilePath(userDataDir, region);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    return true;
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
    }
    return false;
  }
}

export {
  REGION_ENDPOINT_DOMAIN,
  CROSS_REGION_ENDPOINT_KEYS,
  findBootstrapHostOutsideTrustedDomains,
  findUntrustedCachedEndpoint,
  type CachedEndpointOriginPolicy,
} from '@cindy/maker-shared/client-endpoints';

export function formatCacheSavedAt(savedAt: string, locale: SupportedLocale): string {
  const timestamp = Date.parse(savedAt);
  if (Number.isNaN(timestamp)) return savedAt;
  try {
    return new Date(timestamp).toLocaleString(locale);
  } catch {
    return new Date(timestamp).toISOString();
  }
}
