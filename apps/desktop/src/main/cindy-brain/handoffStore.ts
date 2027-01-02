import type { HandoffAccess } from './ghostHandoffCommandsCore.js';
import fs from 'node:fs/promises';
import { constants, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  GHOST_HANDOFF_QUOTA_BYTES,
  GHOST_HANDOFF_QUOTA_FILES,
  GHOST_HANDOFF_REF_RE,
  GHOST_HANDOFF_RENEW_INTERVAL_MS,
  GHOST_HANDOFF_TTL_MS,
  type GhostHandoffFile,
} from '../../shared/ghost.js';
import { mediaTypeForLibraryPath } from './runtime/ghostFiles.js';
import { readBoundedHandleRange, readToLength } from '../utils/readBoundedFile.js';

const TMP = '.tmp';
const STALE_TMP_MS = 60 * 60_000;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANCE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const META = '.cindy-handoff.json';
const DISK_NAME_CHARS = 64;
const DISK_NAME_BYTES = 200;
const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i;
const TABLE_MIME: Record<string, string> = {
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

interface Meta extends Omit<GhostHandoffFile, 'ref'> {
  version: 1;
  id: string;
  file: string;
  lastUsedAt: number;
}

export class GhostHandoffQuotaError extends Error {}

export function handoffMimeType(name: string): string {
  return TABLE_MIME[path.extname(name).toLowerCase()] ?? mediaTypeForLibraryPath(name);
}

function displayName(name: string): string {
  const base = [...(name.split(/[\\/]/).pop() ?? '')]
    .filter((char) => char.charCodeAt(0) > 0x1f && char !== '\u007f').join('').trim();
  return (base || 'file').slice(0, 255);
}

export function handoffDiskName(name: string): string {
  const base = displayName(name);
  const dot = base.lastIndexOf('.');
  const hasExt = dot > 0 && base.length - dot <= 16 && !/\s/.test(base.slice(dot));
  const clean = (part: string) => part.replace(/[<>:"|?*]/g, '');
  let ext = hasExt ? clean(base.slice(dot)).replace(/[. ]+$/, '') : '';
  if (ext === '.') ext = '';
  let stem = clean(hasExt ? base.slice(0, dot) : base).replace(/^[. ]+/, '');
  const named = () => (WINDOWS_RESERVED_BASENAME_RE.test(stem + ext) ? '_' : '') + stem + ext;
  const fits = () => [...named()].length <= DISK_NAME_CHARS && Buffer.byteLength(named()) <= DISK_NAME_BYTES;
  while (!fits()) stem = [...stem].slice(0, -1).join('');
  stem = stem.replace(/[. ]+$/, '') || 'file';
  return named();
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fs.open(dir, 'r').catch(() => null);
  await handle?.sync().catch(() => {});
  await handle?.close().catch(() => {});
}

function toFile(meta: Meta): GhostHandoffFile {
  const { version: _version, id, file: _file, lastUsedAt: _lastUsedAt, ...rest } = meta;
  void _version;
  void _file;
  void _lastUsedAt;
  return { ref: `handoff:${id}`, ...rest };
}

export class GhostHandoffStore {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly holds = new Map<string, number>();
  private readonly relocating = new Set<string>();

  constructor(private readonly deps: { root(): string; now?(): number; quota?: { files: number; bytes: number } }) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private instanceDir(instance: string, root = this.deps.root()): string {
    if (!INSTANCE_RE.test(instance)) throw new Error('invalid plugin instance');
    return path.join(root, instance);
  }

  private exclusive<T>(instance: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(instance) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const settled = run.catch(() => {});
    this.queues.set(instance, settled);
    void settled.then(() => {
      if (this.queues.get(instance) === settled) this.queues.delete(instance);
    });
    return run;
  }

  private async readMeta(dir: string, id: string): Promise<Meta | null> {
    try {
      const entry = await fs.lstat(path.join(dir, id), { bigint: true });
      if (!entry.isDirectory()) return null;
      const metaPath = path.join(dir, id, META);
      if (!(await fs.lstat(metaPath, { bigint: true })).isFile()) return null;
      const handle = await fs.open(metaPath, constants.O_RDONLY | NO_FOLLOW);
      let meta: Meta;
      try {
        meta = JSON.parse(await handle.readFile('utf8')) as Meta;
      } finally {
        await handle.close();
      }
      const valid = meta?.version === 1 && meta.id === id && typeof meta.name === 'string' &&
        typeof meta.file === 'string' && meta.file === handoffDiskName(meta.file) &&
        typeof meta.mimeType === 'string' && Number.isSafeInteger(meta.size) && meta.size >= 0 &&
        typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/.test(meta.sha256) && Number.isFinite(meta.createdAt) &&
        Number.isFinite(meta.lastUsedAt) && meta.expiresAt === meta.lastUsedAt + GHOST_HANDOFF_TTL_MS;
      return valid ? meta : null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error instanceof SyntaxError || code === 'ENOENT' || code === 'EISDIR' || code === 'ELOOP' || code === 'ENOTDIR') return null;
      throw error;
    }
  }

  private async payloadIntact(dir: string, meta: Meta): Promise<boolean> {
    const stat = await fs.lstat(path.join(dir, meta.id, meta.file), { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return !!stat?.isFile() && stat.size === BigInt(meta.size);
  }

  private async liveCopy(dir: string, id: string): Promise<Meta | null> {
    const meta = await this.readMeta(dir, id);
    return meta && meta.expiresAt > this.now() && await this.payloadIntact(dir, meta) ? meta : null;
  }

  private async remove(dir: string, id: string, assertWritable?: () => void): Promise<boolean> {
    const entry = path.join(dir, id);
    const staging = path.join(dir, TMP);
    const doomed = path.join(staging, `del-${randomUUID()}`);
    try {
      if (assertWritable) {
        assertWritable();
        if (!await fs.lstat(entry, { bigint: true }).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        })) return false;
        assertWritable();
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        assertWritable();
        renameSync(entry, doomed);
      } else {
        await fs.mkdir(staging, { recursive: true, mode: 0o700 });
        await fs.rename(entry, doomed);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    await fs.rm(doomed, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async list(instance: string, root = this.currentRoot(), access?: HandoffAccess): Promise<GhostHandoffFile[]> {
    return this.listDir(this.instanceDir(instance, root), access);
  }

  private async listDir(dir: string, access?: HandoffAccess, requireComplete = false): Promise<GhostHandoffFile[]> {
    access?.assertCurrent();
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const files: GhostHandoffFile[] = [];
    for (const id of names) {
      if (!ID_RE.test(id)) continue;
      access?.assertCurrent();
      const meta = await this.liveCopy(dir, id).catch(error => {
        if (requireComplete) throw error;
        return undefined;
      });
      if (meta === undefined) continue;
      if (meta === null) {
        if (!access) await this.remove(dir, id).catch(() => {});
        else if (access.assertWritable) await this.remove(dir, id, access.assertWritable);
      } else files.push(toFile(meta));
    }
    access?.assertCurrent();
    return files.sort((a, b) => b.createdAt - a.createdAt);
  }

  async assertQuota(instance: string, incoming: readonly number[], dir = this.instanceDir(instance)): Promise<void> {
    let files: GhostHandoffFile[];
    try {
      files = await this.listDir(dir, undefined, true);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException | null;
      const code = typeof errno?.code === 'string' ? errno.code : undefined;
      const hasFsCode = code !== undefined && (code === 'UNKNOWN' || /^E[A-Z0-9]+$/.test(code));
      if (hasFsCode || typeof errno?.syscall === 'string' || typeof errno?.path === 'string') {
        const wrapped = new Error('handoff storage unreadable', { cause: error });
        throw hasFsCode ? Object.assign(wrapped, { code }) : wrapped;
      }
      throw error;
    }
    const bytes = files.reduce((sum, file) => sum + file.size, 0) + incoming.reduce((sum, size) => sum + size, 0);
    const quota = this.deps.quota ?? { files: GHOST_HANDOFF_QUOTA_FILES, bytes: GHOST_HANDOFF_QUOTA_BYTES };
    if (files.length + incoming.length > quota.files || bytes > quota.bytes) {
      throw new GhostHandoffQuotaError('handoff quota exceeded');
    }
  }

  hold(instance: string): (() => void) | null {
    if (this.relocating.has(instance)) return null;
    this.holds.set(instance, (this.holds.get(instance) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.holds.get(instance) ?? 1) - 1;
      if (left > 0) this.holds.set(instance, left);
      else this.holds.delete(instance);
    };
  }

  isBusy(instance: string): boolean {
    return this.holds.has(instance);
  }

  activeCount(): number {
    let count = this.queues.size + this.relocating.size;
    for (const held of this.holds.values()) count += held;
    return count;
  }

  blockForRelocation(instances: readonly string[]): () => void {
    const added = [...new Set(instances)].filter((instance) => !this.relocating.has(instance));
    for (const instance of added) this.relocating.add(instance);
    return () => { for (const instance of added) this.relocating.delete(instance); };
  }

  async folder(instance: string): Promise<string | null> {
    const dir = this.instanceDir(instance);
    const stat = await fs.lstat(dir, { bigint: true }).catch(() => null);
    return stat?.isDirectory() ? dir : null;
  }

  currentRoot(): string {
    return this.deps.root();
  }

  async import(
    instance: string,
    files: ReadonlyArray<{ name: string; bytes: Uint8Array }>,
    assertCurrent: () => void,
    root = this.deps.root(),
  ): Promise<GhostHandoffFile[]> {
    const dir = this.instanceDir(instance, root);
    return this.exclusive(instance, async () => {
      await this.assertQuota(instance, files.map((file) => file.bytes.byteLength), dir);
      await fs.mkdir(path.join(dir, TMP), { recursive: true, mode: 0o700 });
      const imported: Meta[] = [];
      let staging: string | undefined;
      try {
        for (const file of files) {
          assertCurrent();
          const id = randomUUID();
          staging = path.join(dir, TMP, id);
          await fs.mkdir(staging, { mode: 0o700 });
          const createdAt = this.now();
          const name = displayName(file.name);
          const meta: Meta = {
            version: 1, id, name, file: handoffDiskName(name), mimeType: handoffMimeType(name), size: file.bytes.byteLength,
            sha256: createHash('sha256').update(file.bytes).digest('hex'),
            createdAt, lastUsedAt: createdAt, expiresAt: createdAt + GHOST_HANDOFF_TTL_MS,
          };
          for (const [target, content] of [[meta.file, file.bytes], [META, JSON.stringify(meta)]] as const) {
            const handle = await fs.open(path.join(staging, target), 'wx', 0o600);
            try {
              await handle.writeFile(content);
              await handle.sync();
            } finally {
              await handle.close();
            }
          }
          await fsyncDir(staging);
          assertCurrent();
          await fs.rename(staging, path.join(dir, id));
          staging = undefined;
          imported.push(meta);
        }
        await fsyncDir(dir);
      } catch (error) {
        if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        for (const meta of imported) await this.remove(dir, meta.id).catch(() => {});
        throw error;
      }
      return imported.map(toFile);
    });
  }

  async open(instance: string, ref: string): Promise<{ file: fs.FileHandle; info: GhostHandoffFile; filePath: string } | null> {
    const id = GHOST_HANDOFF_REF_RE.exec(ref)?.[1];
    if (!id) return null;
    const dir = this.instanceDir(instance);
    const meta = await this.liveCopy(dir, id).catch(() => undefined);
    if (meta === undefined) return null;
    if (meta === null) {
      await this.remove(dir, id).catch(() => {});
      return null;
    }
    const blob = path.join(dir, id, meta.file);
    let file: fs.FileHandle;
    try {
      file = await fs.open(blob, constants.O_RDONLY | NO_FOLLOW);
    } catch {
      return null;
    }
    try {
      const opened = await file.stat({ bigint: true });
      const current = await fs.lstat(blob, { bigint: true });
      if (!opened.isFile() || opened.size !== BigInt(meta.size) || !current.isFile() ||
          current.dev !== opened.dev || current.ino !== opened.ino) {
        await file.close();
        return null;
      }
      return { file, info: toFile(meta), filePath: blob };
    } catch {
      await file.close();
      return null;
    }
  }

  async read(instance: string, ref: string): Promise<{ bytes: Buffer; name: string; mimeType: string } | 'changed' | null> {
    const opened = await this.open(instance, ref);
    if (!opened) return null;
    try {
      const bytes = await readToLength(opened.file, opened.info.size);
      const after = await opened.file.stat({ bigint: true });
      if (bytes.byteLength !== opened.info.size || after.size !== BigInt(opened.info.size)) return 'changed';
      return { bytes, name: opened.info.name, mimeType: opened.info.mimeType };
    } finally {
      await opened.file.close();
    }
  }

  async readRange(
    instance: string,
    ref: string,
    offset: number,
    length?: number,
    maxBytes?: number,
  ): Promise<{ bytes: Buffer; totalSize: number; name: string; mimeType: string } | 'changed' | 'range_invalid' | 'too_large' | null> {
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (length !== undefined && (!Number.isSafeInteger(length) || length < 1))) {
      return 'range_invalid';
    }
    const opened = await this.open(instance, ref);
    if (!opened) return null;
    try {
      const result = await readBoundedHandleRange(opened.file, opened.info.size, offset, length, maxBytes);
      if (typeof result === 'string') return result;
      return { bytes: result.bytes, totalSize: result.totalSize, name: opened.info.name, mimeType: opened.info.mimeType };
    } finally {
      await opened.file.close();
    }
  }

  async openForPage(instance: string, ref: string): Promise<{ file: fs.FileHandle; size: number; mimeType: string; etag?: string } | null> {
    const opened = await this.open(instance, ref);
    if (!opened) return null;
    await this.touch(instance, [ref]);
    return { file: opened.file, size: opened.info.size, mimeType: opened.info.mimeType, etag: opened.info.sha256 };
  }

  async touch(instance: string, refs: readonly string[]): Promise<void> {
    const release = this.hold(instance);
    if (!release) return;
    try {
      const dir = this.instanceDir(instance);
      await this.exclusive(instance, async () => {
        for (const ref of refs) {
          const id = GHOST_HANDOFF_REF_RE.exec(ref)?.[1];
          const meta = id ? await this.readMeta(dir, id).catch(() => null) : null;
          const now = this.now();
          if (!meta || meta.expiresAt <= now || now - meta.lastUsedAt < GHOST_HANDOFF_RENEW_INTERVAL_MS ||
              !(await this.payloadIntact(dir, meta).catch(() => false))) continue;
          const next: Meta = { ...meta, lastUsedAt: now, expiresAt: now + GHOST_HANDOFF_TTL_MS };
          const temp = path.join(dir, meta.id, `${META}.${randomUUID()}.tmp`);
          try {
            const handle = await fs.open(temp, 'wx', 0o600);
            try {
              await handle.writeFile(JSON.stringify(next));
              await handle.sync();
            } finally {
              await handle.close();
            }
            await fs.rename(temp, path.join(dir, meta.id, META));
          } catch {
            await fs.rm(temp, { force: true }).catch(() => {});
          }
        }
      });
    } catch {
    } finally {
      release();
    }
  }

  async delete(instance: string, ref: string, root = this.deps.root(), assertWritable?: () => void): Promise<boolean> {
    const id = GHOST_HANDOFF_REF_RE.exec(ref)?.[1];
    if (!id) return false;
    const dir = this.instanceDir(instance, root);
    return this.exclusive(instance, () => this.remove(dir, id, assertWritable));
  }

  async removeInstance(instance: string, assertCurrent?: () => void): Promise<void> {
    const dir = this.instanceDir(instance);
    await this.exclusive(instance, () => {
      assertCurrent?.();
      return fs.rm(dir, { recursive: true, force: true });
    });
  }

  async sweep(): Promise<void> {
    const root = this.deps.root();
    let instances: string[];
    try {
      instances = await fs.readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const instance of instances) {
      if (!INSTANCE_RE.test(instance)) continue;
      const dir = this.instanceDir(instance, root);
      await this.exclusive(instance, async () => {
        const tmp = path.join(dir, TMP);
        for (const name of await fs.readdir(tmp).catch(() => [] as string[])) {
          const target = path.join(tmp, name);
          const stat = await fs.lstat(target, { bigint: true }).catch(() => null);
          if (stat && (name.startsWith('del-') || this.now() - Number(stat.mtimeMs) > STALE_TMP_MS)) {
            await fs.rm(target, { recursive: true, force: true }).catch(() => {});
          }
        }
        if ((await this.listDir(dir)).length === 0) {
          await fs.rmdir(tmp).catch(() => {});
          await fs.rmdir(dir).catch(() => {});
        }
      });
    }
  }
}
