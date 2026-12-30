import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { writeAtomicJsonFile } from './host/atomicJsonFile';
import {
  MAX_MANAGED_SKILLS,
  MAX_MANAGED_SKILL_BYTES,
  MAX_MANAGED_SKILL_FILES,
  MAX_PERSONAL_CACHE_BUNDLES,
  PERSONAL_PREFIXES,
  REMOTE_AGENT_MAX_PERSONAL_FILES,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  isPersonalBundleKey,
  isSafeProjectFilePath,
  parseManagedSkillCommand,
  type RemoteAgentWireCachedBundle,
  type RemoteAgentWireFile,
  type RemoteAgentWireManagedSkill,
  type RemoteAgentWirePersonal,
} from './wire';

const CACHE_INDEX_VERSION = 1;
const MAX_CACHE_BYTES_PER_CONTROLLER = 32 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface CacheEntryMeta {
  digest: string;
  bytes: number;
  usedAt: number;
}

interface ControllerCacheIndex {
  version: 1;
  controller: string;
  personal: Record<string, CacheEntryMeta>;
  managed: Record<string, CacheEntryMeta>;
}

interface StoredBlobFile {
  path: string;
  data: string;
}

export function personalBundleKey(filePath: string): string | null {
  if (!isSafeProjectFilePath(filePath)) return null;
  if (!PERSONAL_PREFIXES.some((prefix) => filePath.startsWith(prefix))) return null;
  const parts = filePath.split('/');
  if (parts.length < 3) return null;
  const key = parts.slice(0, 3).join('/');
  return isPersonalBundleKey(key) ? key : null;
}

export function computePersonalBundleDigest(files: readonly RemoteAgentWireFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  for (const file of sorted) {
    const bytes = Buffer.from(file.data, 'base64');
    hash.update(`${file.path}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest('hex');
}

export function computeManagedFilesDigest(
  skillDir: string,
  files: readonly RemoteAgentWireFile[],
): string | null {
  const prefix = `${skillDir}/`;
  const entries: Array<{ relative: string; bytes: Buffer }> = [];
  for (const file of files) {
    if (!file.path.startsWith(prefix)) return null;
    const relative = file.path.slice(prefix.length);
    if (!relative || !isSafeProjectFilePath(relative)) return null;
    entries.push({ relative, bytes: Buffer.from(file.data, 'base64') });
  }
  entries.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(`${entry.relative}\0${entry.bytes.length}\0`);
    hash.update(entry.bytes);
  }
  return hash.digest('hex');
}

export function groupPersonalFilesByBundle(
  files: readonly RemoteAgentWireFile[],
): { bundles: Map<string, RemoteAgentWireFile[]>; unbundled: RemoteAgentWireFile[] } {
  const bundles = new Map<string, RemoteAgentWireFile[]>();
  const unbundled: RemoteAgentWireFile[] = [];
  for (const file of files) {
    const key = personalBundleKey(file.path);
    if (!key) {
      unbundled.push(file);
      continue;
    }
    const existing = bundles.get(key);
    if (existing) existing.push(file);
    else bundles.set(key, [file]);
  }
  return { bundles, unbundled };
}

export function applyPersonalFileCache(
  personal: RemoteAgentWirePersonal,
  cachedDigests: Readonly<Record<string, string>>,
  cachedManagedDigests?: Readonly<Record<string, string>>,
): { personal: RemoteAgentWirePersonal; hitCount: number } {
  const { bundles, unbundled } = groupPersonalFilesByBundle(personal.files);
  const files: RemoteAgentWireFile[] = [...unbundled];
  const cachedBundles: RemoteAgentWireCachedBundle[] = [];
  for (const [key, group] of bundles) {
    const digest = computePersonalBundleDigest(group);
    if (cachedDigests[key] === digest && cachedBundles.length < MAX_PERSONAL_CACHE_BUNDLES) {
      cachedBundles.push({ key, digest });
    } else {
      files.push(...group);
    }
  }
  let managedHitCount = 0;
  let managedSkills = personal.managedSkills;
  let managedFiles = personal.managedFiles;
  if (cachedManagedDigests && managedSkills?.length && managedFiles?.length) {
    const reusedPrefixes: string[] = [];
    const nextManagedSkills = managedSkills.map((skill) => {
      if (!skill.reuse && skill.digest && cachedManagedDigests[skill.command] === skill.digest) {
        reusedPrefixes.push(`${skill.dir}/`);
        managedHitCount += 1;
        return { ...skill, reuse: true as const };
      }
      return skill;
    });
    if (managedHitCount > 0) {
      managedSkills = nextManagedSkills;
      const remaining = managedFiles.filter((file) => !reusedPrefixes.some((prefix) => file.path.startsWith(prefix)));
      managedFiles = remaining.length ? remaining : undefined;
    }
  }
  const hitCount = cachedBundles.length + managedHitCount;
  if (!hitCount) return { personal, hitCount: 0 };
  const nextPersonal: RemoteAgentWirePersonal = {
    ...personal,
    files,
    ...(cachedBundles.length ? { cachedBundles } : {}),
    ...(managedSkills !== undefined ? { managedSkills } : {}),
  };
  if (managedFiles?.length) nextPersonal.managedFiles = managedFiles;
  else delete nextPersonal.managedFiles;
  return {
    personal: nextPersonal,
    hitCount,
  };
}

function emptyIndex(controller: string): ControllerCacheIndex {
  return { version: CACHE_INDEX_VERSION, controller, personal: {}, managed: {} };
}

function parseMetaRecord(
  raw: unknown,
  validKey: (key: string) => boolean,
  maxEntries: number,
): Record<string, CacheEntryMeta> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, CacheEntryMeta> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= maxEntries) break;
    if (!validKey(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    if (typeof item.digest !== 'string' || !SHA256_HEX.test(item.digest)) continue;
    if (typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 0) continue;
    if (typeof item.usedAt !== 'number' || !Number.isFinite(item.usedAt)) continue;
    out[key] = { digest: item.digest, bytes: item.bytes, usedAt: item.usedAt };
  }
  return out;
}

function parseIndex(raw: unknown): ControllerCacheIndex | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== CACHE_INDEX_VERSION || typeof obj.controller !== 'string') return null;
  return {
    version: CACHE_INDEX_VERSION,
    controller: obj.controller,
    personal: parseMetaRecord(obj.personal, isPersonalBundleKey, MAX_PERSONAL_CACHE_BUNDLES),
    managed: parseMetaRecord(obj.managed, (key) => parseManagedSkillCommand(key) !== null, MAX_MANAGED_SKILLS),
  };
}

function parseStoredBlob(raw: unknown, maxFiles: number, maxBytes: number): StoredBlobFile[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxFiles) return null;
  const out: StoredBlobFile[] = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== 'string' || typeof entry.data !== 'string') return null;
    if (!isSafeProjectFilePath(entry.path)) return null;
    const bytes = Buffer.byteLength(entry.data, 'base64');
    if (bytes > REMOTE_AGENT_SYNC_FILE_BYTES) return null;
    totalBytes += bytes;
    if (totalBytes > maxBytes) return null;
    out.push({ path: entry.path, data: entry.data });
  }
  return out;
}

export interface RemoteSkillCache {
  listDigests(scopeDir: string): Promise<{ personal: Record<string, string>; managed: Record<string, string> }>;
  readPersonalBundle(scopeDir: string, key: string, digest: string): Promise<RemoteAgentWireFile[] | null>;
  readManagedSkill(scopeDir: string, command: string, digest: string): Promise<Array<{ relative: string; data: string }> | null>;
  store(
    scopeDir: string,
    controller: string,
    input: {
      personalFiles: readonly RemoteAgentWireFile[];
      usedPersonalKeys?: readonly string[];
      managedSkills?: readonly RemoteAgentWireManagedSkill[];
      managedFiles?: readonly RemoteAgentWireFile[];
      usedManagedCommands?: readonly string[];
      shouldPersist?: () => boolean;
    },
  ): Promise<void>;
  forget(scopeDir: string, strict?: boolean): Promise<void>;
  purgeMatching(match: (controller: string) => boolean, strict?: boolean): Promise<void>;
}

export function createRemoteSkillCache(cacheRoot: string, now: () => number = Date.now): RemoteSkillCache {
  const queues = new Map<string, Promise<void>>();
  const activeControllers = new Map<string, { controller: string; count: number }>();

  function serialize<T>(scopeDir: string, task: () => Promise<T>): Promise<T> {
    const prev = queues.get(scopeDir) ?? Promise.resolve();
    const next = prev.then(task);
    const tail: Promise<void> = next.then(
      () => { if (queues.get(scopeDir) === tail) queues.delete(scopeDir); },
      () => { if (queues.get(scopeDir) === tail) queues.delete(scopeDir); },
    );
    queues.set(scopeDir, tail);
    return next;
  }

  const indexPath = (scopeDir: string) => path.join(cacheRoot, scopeDir, 'index.json');
  const blobsDir = (scopeDir: string) => path.join(cacheRoot, scopeDir, 'blobs');
  const blobPath = (scopeDir: string, kind: 'p' | 'm', digest: string) =>
    path.join(blobsDir(scopeDir), `${kind}-${digest}.json`);

  async function readIndex(scopeDir: string): Promise<ControllerCacheIndex | null> {
    try {
      return parseIndex(JSON.parse(await fsp.readFile(indexPath(scopeDir), 'utf8')));
    } catch {
      return null;
    }
  }

  async function saveIndexAndPrune(scopeDir: string, index: ControllerCacheIndex): Promise<void> {
    const pruneKind = (bucket: Record<string, CacheEntryMeta>, maxCount: number) => {
      const entries = Object.entries(bucket);
      if (entries.length <= maxCount) return;
      entries.sort((a, b) => a[1].usedAt - b[1].usedAt);
      for (const [key] of entries.slice(0, entries.length - maxCount)) delete bucket[key];
    };
    pruneKind(index.personal, MAX_PERSONAL_CACHE_BUNDLES);
    pruneKind(index.managed, MAX_MANAGED_SKILLS);
    const allEntries = (): Array<{ kind: 'personal' | 'managed'; key: string; meta: CacheEntryMeta }> => [
      ...Object.entries(index.personal).map(([key, meta]) => ({ kind: 'personal' as const, key, meta })),
      ...Object.entries(index.managed).map(([key, meta]) => ({ kind: 'managed' as const, key, meta })),
    ];
    let totalBytes = allEntries().reduce((sum, item) => sum + item.meta.bytes, 0);
    if (totalBytes > MAX_CACHE_BYTES_PER_CONTROLLER) {
      const ordered = allEntries().sort((a, b) => a.meta.usedAt - b.meta.usedAt);
      for (const item of ordered) {
        if (totalBytes <= MAX_CACHE_BYTES_PER_CONTROLLER) break;
        totalBytes -= item.meta.bytes;
        if (item.kind === 'personal') delete index.personal[item.key];
        else delete index.managed[item.key];
      }
    }
    await writeAtomicJsonFile(indexPath(scopeDir), JSON.stringify(index));
    const keepFiles = new Set<string>([
      ...Object.values(index.personal).map((meta) => `p-${meta.digest}.json`),
      ...Object.values(index.managed).map((meta) => `m-${meta.digest}.json`),
    ]);
    try {
      for (const name of await fsp.readdir(blobsDir(scopeDir))) {
        if (!keepFiles.has(name)) {
          await fsp.rm(path.join(blobsDir(scopeDir), name), { force: true }).catch(() => undefined);
        }
      }
    } catch {
    }
  }

  async function readValidPersonalBlob(
    scopeDir: string,
    key: string,
    digest: string,
  ): Promise<StoredBlobFile[] | null> {
    let parsed: StoredBlobFile[] | null;
    try {
      parsed = parseStoredBlob(
        JSON.parse(await fsp.readFile(blobPath(scopeDir, 'p', digest), 'utf8')),
        REMOTE_AGENT_MAX_PERSONAL_FILES,
        REMOTE_AGENT_SYNC_TOTAL_BYTES,
      );
    } catch {
      return null;
    }
    if (!parsed) return null;
    if (!parsed.every((file) => personalBundleKey(file.path) === key)) return null;
    if (computePersonalBundleDigest(parsed) !== digest) return null;
    return parsed;
  }

  async function readValidManagedBlob(
    scopeDir: string,
    digest: string,
  ): Promise<Array<{ relative: string; data: string }> | null> {
    let parsed: StoredBlobFile[] | null;
    try {
      parsed = parseStoredBlob(
        JSON.parse(await fsp.readFile(blobPath(scopeDir, 'm', digest), 'utf8')),
        MAX_MANAGED_SKILL_FILES,
        MAX_MANAGED_SKILL_BYTES,
      );
    } catch {
      return null;
    }
    if (!parsed) return null;
    const hash = createHash('sha256');
    const sorted = [...parsed].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of sorted) {
      const bytes = Buffer.from(file.data, 'base64');
      hash.update(`${file.path}\0${bytes.length}\0`);
      hash.update(bytes);
    }
    if (hash.digest('hex') !== digest) return null;
    return sorted.map((file) => ({ relative: file.path, data: file.data }));
  }

  async function invalidateCorruptEntry(
    scopeDir: string,
    kind: 'personal' | 'managed',
    key: string,
    digest: string,
  ): Promise<void> {
    await serialize(scopeDir, async () => {
      const index = await readIndex(scopeDir);
      const bucket = kind === 'personal' ? index?.personal : index?.managed;
      if (!index || bucket?.[key]?.digest !== digest) return;
      const valid = kind === 'personal'
        ? await readValidPersonalBlob(scopeDir, key, digest)
        : await readValidManagedBlob(scopeDir, digest);
      if (valid) return;
      delete bucket[key];
      await saveIndexAndPrune(scopeDir, index);
    }).catch(() => undefined);
  }

  return {
    async listDigests(scopeDir) {
      const index = await readIndex(scopeDir);
      if (!index) return { personal: {}, managed: {} };
      const personal: Record<string, string> = {};
      for (const [key, meta] of Object.entries(index.personal)) personal[key] = meta.digest;
      const managed: Record<string, string> = {};
      for (const [key, meta] of Object.entries(index.managed)) managed[key] = meta.digest;
      return { personal, managed };
    },

    async readPersonalBundle(scopeDir, key, digest) {
      if (!isPersonalBundleKey(key) || !SHA256_HEX.test(digest)) return null;
      const index = await readIndex(scopeDir);
      if (!index || index.personal[key]?.digest !== digest) return null;
      const parsed = await readValidPersonalBlob(scopeDir, key, digest);
      if (!parsed) {
        await invalidateCorruptEntry(scopeDir, 'personal', key, digest);
        return null;
      }
      return parsed;
    },

    async readManagedSkill(scopeDir, command, digest) {
      if (!parseManagedSkillCommand(command) || !SHA256_HEX.test(digest)) return null;
      const index = await readIndex(scopeDir);
      if (!index || index.managed[command]?.digest !== digest) return null;
      const parsed = await readValidManagedBlob(scopeDir, digest);
      if (!parsed) {
        await invalidateCorruptEntry(scopeDir, 'managed', command, digest);
        return null;
      }
      return parsed;
    },

    async store(scopeDir, controller, input) {
      const prevActive = activeControllers.get(scopeDir);
      activeControllers.set(scopeDir, { controller, count: (prevActive?.count ?? 0) + 1 });
      try {
        await serialize(scopeDir, async () => {
          const canPersist = () => (input.shouldPersist ? input.shouldPersist() : true);
          if (!canPersist()) return;
          const existing = await readIndex(scopeDir);
          if (!canPersist()) return;
          const index = existing && existing.controller === controller ? existing : emptyIndex(controller);
          const existingBlobs = new Set<string>(existing
            ? [
                ...Object.values(existing.personal).map((meta) => `p-${meta.digest}.json`),
                ...Object.values(existing.managed).map((meta) => `m-${meta.digest}.json`),
              ]
            : []);
          const writtenBlobs: string[] = [];
          let ownerIndexWritten = existing !== null && existing.controller === controller;
          const ensureOwnerIndex = async (): Promise<void> => {
            if (ownerIndexWritten) return;
            await writeAtomicJsonFile(indexPath(scopeDir), JSON.stringify(emptyIndex(controller)));
            ownerIndexWritten = true;
          };
          const rollbackWritten = async (): Promise<void> => {
            if (!existing) {
              await fsp.rm(path.join(cacheRoot, scopeDir), { recursive: true, force: true }).catch(() => undefined);
            } else {
              for (const file of writtenBlobs) {
                await fsp.rm(file, { force: true }).catch(() => undefined);
              }
            }
          };
          const rollbackIfRevoked = async (): Promise<boolean> => {
            if (canPersist()) return false;
            await rollbackWritten();
            return true;
          };
          const timestamp = now();
          let dirty = false;

          try {
            for (const key of input.usedPersonalKeys ?? []) {
              const entry = index.personal[key];
              if (entry && entry.usedAt !== timestamp) {
                entry.usedAt = timestamp;
                dirty = true;
              }
            }
            for (const command of input.usedManagedCommands ?? []) {
              const entry = index.managed[command];
              if (entry && entry.usedAt !== timestamp) {
                entry.usedAt = timestamp;
                dirty = true;
              }
            }

            const { bundles } = groupPersonalFilesByBundle(input.personalFiles);
            for (const [key, group] of bundles) {
              if (await rollbackIfRevoked()) return;
              const bytes = group.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
              if (bytes > MAX_CACHE_BYTES_PER_CONTROLLER) continue;
              const digest = computePersonalBundleDigest(group);
              const prev = index.personal[key];
              if (prev?.digest === digest && await readValidPersonalBlob(scopeDir, key, digest)) {
                prev.usedAt = timestamp;
                dirty = true;
                continue;
              }
              if (await rollbackIfRevoked()) return;
              await ensureOwnerIndex();
              const target = blobPath(scopeDir, 'p', digest);
              await writeAtomicJsonFile(target, JSON.stringify(group));
              if (!existingBlobs.has(path.basename(target))) writtenBlobs.push(target);
              index.personal[key] = { digest, bytes, usedAt: timestamp };
              dirty = true;
            }

            if (input.managedSkills?.length && input.managedFiles?.length) {
              const filesByDir = new Map<string, RemoteAgentWireFile[]>();
              for (const file of input.managedFiles) {
                const skill = input.managedSkills.find((item) => !item.reuse && item.digest && file.path.startsWith(`${item.dir}/`));
                if (!skill) continue;
                const list = filesByDir.get(skill.dir);
                if (list) list.push(file);
                else filesByDir.set(skill.dir, [file]);
              }
              for (const skill of input.managedSkills) {
                if (await rollbackIfRevoked()) return;
                if (skill.reuse || !skill.digest || !SHA256_HEX.test(skill.digest)) continue;
                const group = filesByDir.get(skill.dir);
                if (!group?.length) continue;
                if (computeManagedFilesDigest(skill.dir, group) !== skill.digest) continue;
                const bytes = group.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
                if (bytes > MAX_CACHE_BYTES_PER_CONTROLLER) continue;
                const prev = index.managed[skill.command];
                if (prev?.digest === skill.digest && await readValidManagedBlob(scopeDir, skill.digest)) {
                  prev.usedAt = timestamp;
                  dirty = true;
                  continue;
                }
                if (await rollbackIfRevoked()) return;
                await ensureOwnerIndex();
                const prefix = `${skill.dir}/`;
                const relativeFiles: StoredBlobFile[] = group.map((file) => ({
                  path: file.path.slice(prefix.length),
                  data: file.data,
                }));
                const target = blobPath(scopeDir, 'm', skill.digest);
                await writeAtomicJsonFile(target, JSON.stringify(relativeFiles));
                if (!existingBlobs.has(path.basename(target))) writtenBlobs.push(target);
                index.managed[skill.command] = { digest: skill.digest, bytes, usedAt: timestamp };
                dirty = true;
              }
            }

            if (await rollbackIfRevoked()) return;
            if (dirty) {
              await saveIndexAndPrune(scopeDir, index);
              if (!canPersist() && !existing) {
                await rollbackWritten();
              }
            }
          } catch (error) {
            await rollbackWritten();
            throw error;
          }
        });
      } finally {
        const current = activeControllers.get(scopeDir);
        if (current) {
          if (current.count <= 1) activeControllers.delete(scopeDir);
          else current.count -= 1;
        }
      }
    },

    async forget(scopeDir, strict = false) {
      await serialize(scopeDir, async () => {
        const removal = fsp.rm(path.join(cacheRoot, scopeDir), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        await (strict ? removal : removal.catch(() => undefined));
      });
    },

    async purgeMatching(match, strict = false) {
      const scopes = new Set<string>();
      for (const [scopeDir, entry] of activeControllers) {
        if (match(entry.controller)) scopes.add(scopeDir);
      }
      try {
        for (const scopeDir of await fsp.readdir(cacheRoot)) {
          if (scopes.has(scopeDir)) continue;
          const index = await readIndex(scopeDir);
          if (index && match(index.controller)) scopes.add(scopeDir);
        }
      } catch {
      }
      for (const scopeDir of scopes) {
        await this.forget(scopeDir, strict);
      }
    },
  };
}
