import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RealtimeVoiceGuide } from '../../shared/realtimeVoice.js';

export const OPENING_GREETING_CACHE_MAX_ENTRIES = 8;
export const OPENING_GREETING_CACHE_MIN_BYTES = 4_800;
export const OPENING_GREETING_CACHE_MAX_BYTES = 512 * 1024;
const OPENING_GREETING_CACHE_VERSION = 1;
const OPENING_GREETING_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INDEX_FILE_NAME = 'index.json';
const GUIDE_SIGNATURE_FILE_NAME = 'guide-signature';
const ENTRY_ID_RE = /^[a-f0-9]{64}$/;

type DiskCacheEntry = {
  id: string;
  bytes: number;
  sha256: string;
  updatedAt: number;
};

type DiskCacheIndex = {
  version: number;
  entries: DiskCacheEntry[];
};

const openingGreetingAudioCache = new Map<string, Buffer>();
let diskCacheDirResolver: (() => string | null) | null = null;
let lastResolvedDiskDir: string | null = null;

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function resolveDiskCacheDir(): string | null {
  let dir: string | null = null;
  try {
    const candidate = diskCacheDirResolver?.() ?? null;
    if (typeof candidate === 'string' && candidate.trim()) {
      dir = path.resolve(candidate);
    }
  } catch {
    dir = null;
  }
  if (dir !== lastResolvedDiskDir) {
    if (lastResolvedDiskDir !== null || dir !== null) {
      openingGreetingAudioCache.clear();
    }
    lastResolvedDiskDir = dir;
  }
  return dir;
}

function entryFilePath(dir: string, id: string): string {
  return path.join(dir, `${id}.pcm`);
}

function indexFilePath(dir: string): string {
  return path.join(dir, INDEX_FILE_NAME);
}

function guideSignaturePath(dir: string): string {
  return path.join(dir, GUIDE_SIGNATURE_FILE_NAME);
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
  }
}

function atomicWriteFile(filePath: string, data: string | Buffer): boolean {
  const tempPath = `${filePath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, data, { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
    return true;
  } catch {
    safeUnlink(tempPath);
    return false;
  }
}

function readDiskIndex(dir: string): DiskCacheIndex {
  try {
    const raw = fs.readFileSync(indexFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<DiskCacheIndex>;
    if (parsed?.version !== OPENING_GREETING_CACHE_VERSION || !Array.isArray(parsed.entries)) {
      return { version: OPENING_GREETING_CACHE_VERSION, entries: [] };
    }
    const seen = new Set<string>();
    const entries: DiskCacheEntry[] = [];
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.id !== 'string' ||
        !ENTRY_ID_RE.test(entry.id) ||
        seen.has(entry.id) ||
        typeof entry.bytes !== 'number' ||
        !Number.isInteger(entry.bytes) ||
        entry.bytes < OPENING_GREETING_CACHE_MIN_BYTES ||
        entry.bytes > OPENING_GREETING_CACHE_MAX_BYTES ||
        entry.bytes % 2 !== 0 ||
        typeof entry.sha256 !== 'string' ||
        !ENTRY_ID_RE.test(entry.sha256) ||
        typeof entry.updatedAt !== 'number' ||
        !Number.isFinite(entry.updatedAt)
      ) {
        continue;
      }
      seen.add(entry.id);
      entries.push({
        id: entry.id,
        bytes: entry.bytes,
        sha256: entry.sha256,
        updatedAt: entry.updatedAt,
      });
    }
    return { version: OPENING_GREETING_CACHE_VERSION, entries };
  } catch {
    return { version: OPENING_GREETING_CACHE_VERSION, entries: [] };
  }
}

function writeDiskIndex(dir: string, index: DiskCacheIndex): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(indexFilePath(dir), JSON.stringify(index));
  } catch {
  }
}

function sweepOrphanedDiskFiles(dir: string, activeIds: ReadonlySet<string>): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === INDEX_FILE_NAME) continue;
      if (name.endsWith('.pcm')) {
        const id = name.slice(0, -4);
        if (!activeIds.has(id)) {
          safeUnlink(path.join(dir, name));
        }
      } else if (name.includes('.tmp-')) {
        safeUnlink(path.join(dir, name));
      }
    }
  } catch {
  }
}

function rememberInMemory(key: string, pcm: Buffer): void {
  openingGreetingAudioCache.delete(key);
  openingGreetingAudioCache.set(key, pcm);
  while (openingGreetingAudioCache.size > OPENING_GREETING_CACHE_MAX_ENTRIES) {
    const oldestKey = openingGreetingAudioCache.keys().next().value;
    if (oldestKey === undefined) break;
    openingGreetingAudioCache.delete(oldestKey);
  }
}

function readFromDisk(dir: string, key: string, now: number): Buffer | undefined {
  const id = sha256Hex(key);
  const index = readDiskIndex(dir);
  const idx = index.entries.findIndex((entry) => entry.id === id);
  if (idx < 0) return undefined;
  const entry = index.entries[idx]!;
  if (now - entry.updatedAt > OPENING_GREETING_CACHE_TTL_MS) {
    index.entries.splice(idx, 1);
    safeUnlink(entryFilePath(dir, id));
    writeDiskIndex(dir, index);
    return undefined;
  }
  let pcm: Buffer;
  try {
    pcm = fs.readFileSync(entryFilePath(dir, id));
  } catch {
    index.entries.splice(idx, 1);
    writeDiskIndex(dir, index);
    return undefined;
  }
  if (
    pcm.byteLength !== entry.bytes ||
    pcm.byteLength < OPENING_GREETING_CACHE_MIN_BYTES ||
    pcm.byteLength > OPENING_GREETING_CACHE_MAX_BYTES ||
    pcm.byteLength % 2 !== 0 ||
    sha256Hex(pcm) !== entry.sha256
  ) {
    index.entries.splice(idx, 1);
    safeUnlink(entryFilePath(dir, id));
    writeDiskIndex(dir, index);
    return undefined;
  }
  index.entries.splice(idx, 1);
  index.entries.push({ ...entry, updatedAt: now });
  writeDiskIndex(dir, index);
  return pcm;
}

function writeToDisk(dir: string, key: string, pcm: Buffer, now: number): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = sha256Hex(key);
    const index = readDiskIndex(dir);
    const remaining = index.entries.filter(
      (entry) => entry.id !== id && now - entry.updatedAt <= OPENING_GREETING_CACHE_TTL_MS,
    );
    const nextEntry: DiskCacheEntry = {
      id,
      bytes: pcm.byteLength,
      sha256: sha256Hex(pcm),
      updatedAt: now,
    };
    if (!atomicWriteFile(entryFilePath(dir, id), pcm)) return;
    remaining.push(nextEntry);
    while (remaining.length > OPENING_GREETING_CACHE_MAX_ENTRIES) {
      const evicted = remaining.shift();
      if (evicted) safeUnlink(entryFilePath(dir, evicted.id));
    }
    writeDiskIndex(dir, { version: OPENING_GREETING_CACHE_VERSION, entries: remaining });
    sweepOrphanedDiskFiles(dir, new Set(remaining.map((entry) => entry.id)));
  } catch {
  }
}

export function openingGreetingGuideSignature(guide: RealtimeVoiceGuide | undefined): string {
  if (!guide) return '';
  const revision = guide.revision?.trim();
  if (revision) return `rev:${revision}`;
  const fingerprint = JSON.stringify({
    defaultVoiceId: guide.defaultVoiceId,
    speed: guide.speed ?? null,
    voices: guide.voices.map((voice) => voice.id),
  });
  return `sig:${sha256Hex(fingerprint).slice(0, 16)}`;
}

export function configureOpeningGreetingAudioCacheDir(
  resolver: (() => string | null) | null,
): void {
  diskCacheDirResolver = resolver;
  lastResolvedDiskDir = null;
  openingGreetingAudioCache.clear();
}

export function clearOpeningGreetingAudioCache(options?: { includeDisk?: boolean }): void {
  openingGreetingAudioCache.clear();
  if (options?.includeDisk === false) return;
  const dir = resolveDiskCacheDir();
  if (!dir) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (
        name === INDEX_FILE_NAME ||
        name === GUIDE_SIGNATURE_FILE_NAME ||
        name.endsWith('.pcm') ||
        name.includes('.tmp-')
      ) {
        safeUnlink(path.join(dir, name));
      }
    }
  } catch {
  }
}

export function syncOpeningGreetingAudioCacheSignature(signature: string): void {
  const dir = resolveDiskCacheDir();
  if (!dir) {
    openingGreetingAudioCache.clear();
    return;
  }
  let stored: string | null = null;
  try {
    stored = fs.readFileSync(guideSignaturePath(dir), 'utf8').trim() || null;
  } catch {
    stored = null;
  }
  if (stored === signature) return;
  if (stored !== null) {
    clearOpeningGreetingAudioCache();
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(guideSignaturePath(dir), signature);
  } catch {
  }
}

export function getCachedOpeningGreetingAudio(key: string, now = Date.now()): Buffer | undefined {
  const dir = resolveDiskCacheDir();
  const hit = openingGreetingAudioCache.get(key);
  if (hit) {
    rememberInMemory(key, hit);
    return hit;
  }
  if (!dir) return undefined;
  const diskHit = readFromDisk(dir, key, now);
  if (!diskHit) return undefined;
  rememberInMemory(key, diskHit);
  return diskHit;
}

export function storeCachedOpeningGreetingAudio(
  key: string,
  pcm: Buffer,
  now = Date.now(),
): void {
  if (
    pcm.byteLength < OPENING_GREETING_CACHE_MIN_BYTES ||
    pcm.byteLength > OPENING_GREETING_CACHE_MAX_BYTES ||
    pcm.byteLength % 2 !== 0
  ) {
    return;
  }
  const dir = resolveDiskCacheDir();
  rememberInMemory(key, pcm);
  if (dir) {
    writeToDisk(dir, key, pcm, now);
  }
}
