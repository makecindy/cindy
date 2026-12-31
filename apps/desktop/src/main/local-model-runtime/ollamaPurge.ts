import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { samePersistedDigest } from '../restartStableIdentityCore.js';

const UNLINK_RETRIES = 5;
const UNLINK_RETRY_MS = 80;

export function resolveOllamaModelsDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const override = env.OLLAMA_MODELS?.trim();
  if (override) return override;
  return path.join(homedir(), '.ollama', 'models');
}

export function blobFileName(digest: string): string {
  return digest.replace(/^sha256:/, 'sha256-');
}

export function blobBaseName(file: string): string {
  if (!file.startsWith('sha256-')) return '';
  return file.replace(/-partial(?:-\d+)?(?:\.[^.]+)?$/, '').replace(/\.[^.]+$/, '');
}

export function isIncompleteBlobName(file: string): boolean {
  return file.endsWith('.tmp') || file.includes('-partial');
}

async function incompleteBlobSnapshot(
  modelsDir: string,
  digestBases?: ReadonlySet<string>,
): Promise<string> {
  const blobsDir = path.join(modelsDir, 'blobs');
  let entries: string[] = [];
  try {
    entries = (await readdir(blobsDir)).filter((file) => {
      if (!isIncompleteBlobName(file)) return false;
      if (!digestBases) return true;
      return digestBases.has(blobBaseName(file));
    }).sort();
  } catch {
    return '';
  }
  const parts: string[] = [];
  for (const file of entries) {
    try {
      const info = await stat(path.join(blobsDir, file), { bigint: true });
      parts.push(`${file}:${info.size}:${info.mtimeMs}`);
    } catch {
      parts.push(`${file}:missing`);
    }
  }
  return parts.join('|');
}

export async function waitForIncompleteBlobsToSettle(opts: {
  modelsDir: string;
  digests?: readonly string[];
  timeoutMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const intervalMs = opts.intervalMs ?? 150;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const digestBases = opts.digests
    ? new Set(opts.digests.map(blobFileName).filter((value) => value.startsWith('sha256-')))
    : undefined;
  const deadline = now() + timeoutMs;
  let last = '';
  let stable = 0;
  while (now() <= deadline) {
    const snapshot = await incompleteBlobSnapshot(opts.modelsDir, digestBases);
    if (snapshot === last) {
      stable += 1;
      if (stable >= 2) return;
    } else {
      last = snapshot;
      stable = 0;
    }
    await sleep(intervalMs);
  }
  throw new Error('Ollama blobs are still changing');
}

function collectDigestsFromManifest(value: unknown, into: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.digest === 'string' && record.digest.startsWith('sha256:')) {
    into.add(blobFileName(record.digest));
  }
  if (record.config) collectDigestsFromManifest(record.config, into);
  if (Array.isArray(record.layers)) {
    for (const layer of record.layers) collectDigestsFromManifest(layer, into);
  }
}

export async function collectReferencedBlobNames(modelsDir: string, strict = false): Promise<Set<string>> {
  const used = new Set<string>();
  const manifestsDir = path.join(modelsDir, 'manifests');
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (strict && (dir !== manifestsDir || (error as NodeJS.ErrnoException).code !== 'ENOENT')) throw error;
      return;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) files.push(next);
      else if (strict) throw new Error('Unknown Ollama manifest entry');
    }
  }
  await walk(manifestsDir);
  for (const file of files) {
    try {
      const manifest = JSON.parse(await readFile(file, 'utf8'));
      if (strict && !Array.isArray(manifest?.layers)) throw new Error('Invalid Ollama manifest');
      collectDigestsFromManifest(manifest, used);
    } catch (error) {
      if (strict) throw error;
    }
  }
  return used;
}

export function manifestRelPathForModel(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const colon = trimmed.lastIndexOf(':');
  const repo = colon >= 0 ? trimmed.slice(0, colon) : trimmed;
  const tag = colon >= 0 ? trimmed.slice(colon + 1) : 'latest';
  if (!repo || !tag) return null;
  const parts = repo.split('/').filter(Boolean);
  if (parts[0] === 'hf.co' && parts.length === 3) {
    return path.join('manifests', 'hf.co', parts[1]!, parts[2]!, tag);
  }
  if (parts.length === 2) {
    return path.join('manifests', 'registry.ollama.ai', parts[0]!, parts[1]!, tag);
  }
  if (parts.length === 1) {
    return path.join('manifests', 'registry.ollama.ai', 'library', parts[0]!, tag);
  }
  return null;
}

function isRetryableUnlink(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = String((error as { code?: unknown }).code);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

interface BlobIdentity {
  snapshot: string;
  identity: string;
  legacyIdentity: string;
}

function blobIdentity(dir: string, file: string): BlobIdentity | undefined {
  try {
    const root = lstatSync(dir, { bigint: true });
    const item = lstatSync(path.join(dir, file), { bigint: true });
    if (!root.isDirectory() || !root.ino || !item.isFile() || !item.ino || item.nlink !== 1n) return;
    if (process.platform !== 'win32' && root.dev !== item.dev) return;
    const snapshot = createHash('sha256')
      .update([root.dev, root.ino, file, item.dev, item.ino, item.ctimeNs, item.size].join('/')).digest('hex');
    const legacyIdentity = createHash('sha256')
      .update([root.dev, root.ino, blobBaseName(file), item.dev, item.ino, item.birthtimeNs].join('/')).digest('hex');
    const identity = process.platform === 'win32' || item.birthtimeNs <= 0n
      ? legacyIdentity
      : createHash('sha256')
        .update([root.ino, blobBaseName(file), item.ino, item.birthtimeNs].join('/')).digest('hex');
    return { snapshot, identity, legacyIdentity };
  } catch {
    return;
  }
}

function isOwnedBlob(
  owned: ReadonlySet<string>,
  item: BlobIdentity,
  allowSnapshot: boolean,
): boolean {
  for (const recorded of owned) {
    if (samePersistedDigest(item.identity, item.legacyIdentity, recorded)) return true;
  }
  return allowSnapshot && owned.has(item.snapshot);
}

export function trackPullPartials(modelsDir: string, previous: readonly string[] = []) {
  const dir = path.join(modelsDir, 'blobs');
  const before = new Set<string>();
  const complete = new Set<string>();
  const owned = new Set(previous);
  try {
    for (const file of readdirSync(dir)) {
      if (!isIncompleteBlobName(file)) {
        complete.add(file);
        continue;
      }
      const item = blobIdentity(dir, file);
      if (!item) return () => [];
      if (!isOwnedBlob(owned, item, true)) before.add(item.snapshot);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return () => [];
  }
  return (digests: readonly string[]) => {
    const names = new Set(digests.filter(digest => /^sha256:[a-f0-9]{64}$/.test(digest)).map(blobFileName));
    if (!names.size) return [];
    try {
      return readdirSync(dir).flatMap(file => {
        if (!names.has(blobBaseName(file)) || (!isIncompleteBlobName(file) && !names.has(file))) return [];
        const item = blobIdentity(dir, file);
        if (!item || before.has(item.snapshot) || (complete.has(file) && !isOwnedBlob(owned, item, false))) return [];
        return [item.identity];
      });
    } catch {
      return [];
    }
  };
}

async function unlinkRetry(filePath: string, verify?: () => void, eligible?: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < UNLINK_RETRIES; attempt += 1) {
    verify?.();
    if (eligible && !eligible()) return false;
    try {
      await unlink(filePath);
      return true;
    } catch (error) {
      if (!isRetryableUnlink(error) || attempt === UNLINK_RETRIES - 1) return false;
      await new Promise((resolve) => setTimeout(resolve, UNLINK_RETRY_MS * (attempt + 1)));
    }
  }
  return false;
}

export async function purgeCancelledOllamaPull(opts: {
  modelsDir: string;
  name: string;
  digests: readonly string[];
  verify?: () => void;
  partials?: readonly string[];
  inUse?: (base: string) => boolean;
  deleteAllIncomplete?: boolean;
  pruneUnreferenced?: boolean;
  deleteManifest?: boolean;
  keepDigests?: readonly string[];
  touchedSinceMs?: number;
}): Promise<{ deleted: string[] }> {
  const deleted: string[] = [];
  const names = new Set(opts.digests.map(blobFileName).filter((value) => value.startsWith('sha256-')));
  const manifestRel = manifestRelPathForModel(opts.name);
  if (manifestRel && !opts.partials) {
    const manifestPath = path.join(opts.modelsDir, manifestRel);
    try {
      collectDigestsFromManifest(JSON.parse(await readFile(manifestPath, 'utf8')), names);
    } catch {
    }
    if (opts.deleteManifest !== false && (await unlinkRetry(manifestPath, opts.verify))) {
      deleted.push(manifestPath);
    }
  }
  const used = await collectReferencedBlobNames(opts.modelsDir, !!opts.partials);
  const owned = opts.partials && new Set(opts.partials);
  const blobsDir = path.join(opts.modelsDir, 'blobs');
  let blobEntries: string[] = [];
  try {
    blobEntries = await readdir(blobsDir);
  } catch {
    return { deleted };
  }
  const keep = new Set(
    (opts.keepDigests ?? []).map(blobFileName).filter((value) => value.startsWith('sha256-')),
  );
  const chunkPattern = /-partial-\d+(?:\.[^.]+)?$/;
  const orderedEntries = [...blobEntries].sort((a, b) => Number(chunkPattern.test(b)) - Number(chunkPattern.test(a)));
  const blockedMain = new Set<string>();
  for (const file of orderedEntries) {
    const base = blobBaseName(file);
    if (!base || used.has(base) || keep.has(base)) continue;
    const incomplete = isIncompleteBlobName(file);
    const chunk = chunkPattern.test(file);
    const mainPartial = incomplete && !chunk && /-partial(?:\.[^.]+)?$/.test(file);
    if (mainPartial && blockedMain.has(base)) continue;
    let recent = false;
    if (opts.touchedSinceMs != null && !incomplete) {
      try {
        const info = await stat(path.join(blobsDir, file), { bigint: true });
        recent = info.mtimeMs >= opts.touchedSinceMs;
      } catch {
        recent = false;
      }
    }
    const shouldDelete =
      names.has(base) ||
      (opts.deleteAllIncomplete === true && incomplete) ||
      opts.pruneUnreferenced === true ||
      recent;
    if (!shouldDelete) {
      if (chunk) blockedMain.add(base);
      continue;
    }
    const settled = owned && blobIdentity(blobsDir, file);
    if (owned && (!settled || !names.has(base) || (!incomplete && file !== base) ||
        !isOwnedBlob(owned, settled, incomplete))) {
      if (chunk) blockedMain.add(base);
      continue;
    }
    const eligible = () => !opts.inUse?.(base) &&
      (!settled || blobIdentity(blobsDir, file)?.snapshot === settled.snapshot);
    const removed = await unlinkRetry(path.join(blobsDir, file), opts.verify, eligible);
    if (removed) deleted.push(file);
    else if (chunk) blockedMain.add(base);
  }
  return { deleted };
}
