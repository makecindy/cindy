import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { parseFrontmatterDocument, stringifyFrontmatterDocument } from '@cindy/frontmatter';
import { DEFAULT_SCHEMA, load, Type } from 'js-yaml';

import {
  CURATED_MEMORY_TYPES,
  DEFAULT_MEMORY_CONFIG,
  isMemoryType,
  MemoryError,
  PROJECT_MEMORY_HARD_BYTES,
  type MemoryConfig,
  type MemoryFrontmatter,
  type MemoryRecord,
  type MemoryType,
  type WriteOptions,
  type WriteResult,
  type WriteWarningDetail,
} from './types.js';

const INDEX_FILENAME = 'MEMORY.md';
const META_FILENAME = 'meta.json';
const SHARD_EXT = '.md';
const SLUG_REGEX = /^[a-z0-9_-]+$/;
const EXCLUDED_FREEFORM_FILES = new Set(['README.md', 'USER.md']);
const LEGACY_EMPTY_INDEX_MARKER = '_(empty — no memories saved yet for this workdir)_';

export function isSafeMemoryMarkdownFilename(filename: string, opts: { allowIndex?: boolean } = {}): boolean {
  if (!filename || filename.length > 128) return false;
  if (
    filename.startsWith('.')
    || filename.includes('..')
    || filename.includes('/')
    || filename.includes('\\')
    || /[\x00-\x1f\x7f]/.test(filename)
  ) {
    return false;
  }
  if (!filename.endsWith(SHARD_EXT)) return false;
  if (EXCLUDED_FREEFORM_FILES.has(filename)) return false;
  if (filename === INDEX_FILENAME) return opts.allowIndex === true;
  return filename.slice(0, -SHARD_EXT.length).trim().length > 0;
}

const mutationQueues = new Map<string, Promise<unknown>>();

const BRIEF_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BRIEF_LOCK_BACKOFF_MS = [10, 20, 40, 80, 160];

async function renameRetryingBriefLocks(from: string, to: string, beforeReplace?: () => void): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    beforeReplace?.();
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const delay = BRIEF_LOCK_BACKOFF_MS[attempt];
      if (delay === undefined || !code || !BRIEF_LOCK_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function writeFileNoFollow(target: string, content: string, beforeReplace?: () => void): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    await renameRetryingBriefLocks(tmp, target, beforeReplace);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

export function sanitizeWorkdir(absPath: string): string {
  return absPath
    .replace(/[\\/]/g, '-')
    .replace(/:/g, '-')
    .replace(/^-+/, '');
}

export function buildMemoryScopeKey(workingDir: string, remoteHostId?: string | null): string {
  return remoteHostId ? `ssh:${encodeURIComponent(remoteHostId)}:${workingDir}` : workingDir;
}

export function buildBotMemoryScopeKey(botId: string): string {
  if (!botId.trim()) throw new Error('buildBotMemoryScopeKey: botId required');
  return `bot:${encodeURIComponent(botId.trim())}`;
}

export function parseBotMemoryScopeKey(scopeKey: string): string | null {
  if (!scopeKey.startsWith('bot:')) return null;
  const encoded = scopeKey.slice('bot:'.length);
  if (!encoded) return null;
  try {
    const botId = decodeURIComponent(encoded).trim();
    return botId || null;
  } catch {
    return null;
  }
}

export const USER_MEMORY_SCOPE_KEY = 'user:account';

export function isUserMemoryScopeKey(scopeKey: string): boolean {
  return scopeKey === USER_MEMORY_SCOPE_KEY;
}

export const SSH_SCOPE_KEY_PREFIX = 'ssh:';
const BOT_SCOPE_KEY_PREFIX = 'bot:';

export function normalizeLocalMemoryPath(value: string): string {
  return process.platform === 'win32' && path.isAbsolute(value) ? path.resolve(value) : value;
}

export function localMemoryPathIdentity(value: string): string {
  return process.platform === 'win32' && path.isAbsolute(value) ? normalizeLocalMemoryPath(value).toLowerCase() : value;
}

export function memoryScopeDirName(scopeKey: string): string {
  if (scopeKey.startsWith(BOT_SCOPE_KEY_PREFIX)) {
    const botSegment = scopeKey.slice(BOT_SCOPE_KEY_PREFIX.length);
    const digest = createHash('sha256').update(scopeKey, 'utf8').digest('hex').slice(0, 16);
    return `bot-${sanitizeWorkdir(botSegment).slice(0, 24)}-${digest}`;
  }
  if (!scopeKey.startsWith(SSH_SCOPE_KEY_PREFIX)) {
    return `-local-${createHash('sha256').update(localMemoryPathIdentity(scopeKey)).digest('hex')}`;
  }
  const hostSegment = scopeKey.slice(SSH_SCOPE_KEY_PREFIX.length).split(':', 1)[0] ?? '';
  const digest = createHash('sha256').update(scopeKey, 'utf8').digest('hex').slice(0, 16);
  return `ssh-${sanitizeWorkdir(hostSegment).slice(0, 24)}-${digest}`;
}

export function memoryScopeDirNames(scopeKey: string): string[] {
  const names = [memoryScopeDirName(scopeKey)];
  if (path.isAbsolute(scopeKey)) {
    const legacy = sanitizeWorkdir(scopeKey);
    if (legacy !== '.' && legacy !== '..' && legacy.length <= 255) names.push(legacy);
  }
  return names;
}

function normalizeShardName(raw: string): string {
  return raw.trim().replace(/\.md$/i, '');
}

function addressKey(type: MemoryType, raw: string): string {
  return normalizeShardName(raw).replace(new RegExp(`^(?:${type}[_-])+`), '');
}

export function buildFilename(type: MemoryType, slug: string): string {
  validateNoTypePrefix(type, slug);
  return `${type}_${slug}${SHARD_EXT}`;
}

function validateNoTypePrefix(type: MemoryType, slug: string): void {
  const example = `brief-${type}`;
  if (slug === type) {
    throw new MemoryError(
      'invalid-slug',
      `slug 不能等于 type 名 "${type}", 请传纯 slug (如 "${example}")`,
    );
  }
  if (slug.startsWith(`${type}_`) || slug.startsWith(`${type}-`)) {
    const stripped = addressKey(type, slug);
    const suggestion = SLUG_REGEX.test(stripped) && stripped !== type ? stripped : example;
    throw new MemoryError(
      'invalid-slug',
      `slug "${slug}" 已带 type 前缀 "${type}${slug[type.length]}", 请传纯 slug (如 "${suggestion}")`,
    );
  }
}

export function parseFilename(filename: string): { type: MemoryType; slug: string } | null {
  if (!filename.endsWith(SHARD_EXT)) return null;
  if (filename === INDEX_FILENAME) return null;
  const stem = filename.slice(0, -SHARD_EXT.length);
  const idx = stem.indexOf('_');
  if (idx <= 0) return null;
  const typeStr = stem.slice(0, idx);
  const slug = stem.slice(idx + 1);
  if (!isMemoryType(typeStr)) return null;
  if (!SLUG_REGEX.test(slug)) return null;
  return { type: typeStr, slug };
}

export function validateSlug(slug: string, maxLen: number): void {
  if (!SLUG_REGEX.test(slug)) {
    throw new MemoryError('invalid-slug', `slug 只允许 [a-z0-9_-], 收到 "${slug}"`);
  }
  if (slug.length > maxLen) {
    throw new MemoryError('invalid-slug', `slug 长度 > ${maxLen}: "${slug}"`);
  }
}

export interface MemoryStorageMeta {
  absPath: string;
  createdAt: string;
  lastUsedAt: string;
}

export function initialMemoryMeta(absPath: string): string {
  const now = new Date().toISOString();
  return JSON.stringify({ absPath, createdAt: now, lastUsedAt: now } satisfies MemoryStorageMeta, null, 2);
}

export class MemoryStorage {
  private indexCache: string | null = null;
  private derivedIndexDirty = false;

  constructor(
    public readonly dir: string,
    public readonly config: MemoryConfig = DEFAULT_MEMORY_CONFIG,
    private readonly beforeFileWrite?: () => void,
    private readonly nativeFileEdits = false,
  ) {}

  async init(absWorkdir: string): Promise<void> {
    return this.mutate(() => this.initLocked(absWorkdir));
  }

  private async initLocked(absWorkdir: string): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const metaPath = path.join(this.dir, META_FILENAME);
    if (await fs.access(metaPath).then(() => true, () => false)) return;
    this.beforeFileWrite?.();
    await writeFileNoFollow(metaPath, initialMemoryMeta(absWorkdir), this.beforeFileWrite);
  }

  async serializeInitialization(run: (initializeStorage: (absWorkdir: string) => Promise<void>) => Promise<void>): Promise<void> {
    return this.mutate(() => run(async (absWorkdir) => {
      await this.initLocked(absWorkdir);
      if (!this.nativeFileEdits) {
        await this.rebuildIndexLocked();
      }
    }));
  }

  async statEntries(): Promise<Map<string, { mtimeMs: number; size: number }>> {
    const stats = new Map<string, { mtimeMs: number; size: number }>();
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch (e) {
      if (isENOENT(e)) return stats;
      throw new MemoryError('io-error', `readdir failed: ${(e as Error).message}`);
    }
    for (const entry of entries) {
      if (entry === INDEX_FILENAME || entry === META_FILENAME) continue;
      if (!entry.endsWith(SHARD_EXT)) continue;
      if (this.nativeFileEdits ? !isSafeMemoryMarkdownFilename(entry) : !parseFilename(entry)) continue;
      try {
        const st = await fs.lstat(path.join(this.dir, entry));
        if (!st.isFile() || st.isSymbolicLink()) continue;
        stats.set(entry, { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
      }
    }
    return stats;
  }

  async list(): Promise<MemoryRecord[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch (e) {
      if (isENOENT(e)) return [];
      throw new MemoryError('io-error', `readdir failed: ${(e as Error).message}`);
    }
    const records: MemoryRecord[] = [];
    for (const entry of entries) {
      if (entry === INDEX_FILENAME || entry === META_FILENAME) continue;
      if (!entry.endsWith(SHARD_EXT)) continue;
      if (this.nativeFileEdits ? !isSafeMemoryMarkdownFilename(entry) : !parseFilename(entry)) continue;
      try {
        const rec = await this.readRecord(entry);
        if (rec) records.push(rec);
      } catch {
      }
    }
    records.sort((a, b) => {
      if (a.frontmatter.type !== b.frontmatter.type) {
        return a.frontmatter.type.localeCompare(b.frontmatter.type);
      }
      return a.slug.localeCompare(b.slug);
    });
    return records;
  }

  async readCoreMemory(): Promise<MemoryRecord | null> {
    if (!this.nativeFileEdits) return null;
    const record = await this.readRecord(INDEX_FILENAME).catch((error: unknown) => {
      if (error instanceof MemoryError && error.code === 'io-error') return null;
      throw error;
    });
    if (!record?.body.trim() || record.body.includes(LEGACY_EMPTY_INDEX_MARKER)) return null;
    return record;
  }

  async read(filename: string, opts?: { allowSeparatorFallback?: boolean }): Promise<MemoryRecord> {
    this.assertSafeFilename(filename);
    const rec = await this.readRecord(filename);
    if (rec) return rec;
    if (opts?.allowSeparatorFallback) {
      const fallback = await this.resolveSeparatorTolerantFilename(filename);
      if (fallback) {
        const matched = await this.readRecord(fallback);
        if (matched) return matched;
      }
    }
    throw new MemoryError('not-found', `memory not found: ${filename}`);
  }

  private async resolveSeparatorTolerantFilename(filename: string): Promise<string | null> {
    const parsed = parseFilename(filename);
    if (!parsed) return null;
    const normalizeSep = (slug: string) => slug.toLowerCase().replace(/[-_]+/g, '-');
    const targetKey = normalizeSep(parsed.slug);
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch {
      return null;
    }
    const matches = entries.filter((entry) => {
      const entryParsed = parseFilename(entry);
      return entryParsed !== null
        && entryParsed.type === parsed.type
        && normalizeSep(entryParsed.slug) === targetKey;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  async write(opts: WriteOptions, replacing: readonly string[] = [], expectedUpdatedAt?: string): Promise<WriteResult> {
    const normalized: WriteOptions = { ...opts, name: normalizeShardName(opts.name) };
    this.validateOpts(normalized);
    return this.mutate(async () => {
      const filename = await this.resolveFilename(normalized.type, opts.name);
      if (expectedUpdatedAt !== undefined) await this.checkVersion(filename, expectedUpdatedAt);
      return this.writeFile(normalized, filename, replacing);
    });
  }

  async resolveFilename(type: MemoryType, rawName: string): Promise<string> {
    if (!isMemoryType(type)) {
      throw new MemoryError('invalid-type', `type 必须是 user/feedback/project/reference, 收到 "${type}"`);
    }
    const supplied = rawName.trim().replace(/\.md$/i, '.md');
    const explicit = supplied.endsWith('.md') ? parseFilename(supplied) : null;
    if (explicit && explicit.type !== type) {
      throw new MemoryError(
        'invalid-type',
        `文件名 "${supplied}" 属于 type "${explicit.type}", 与传入的 type "${type}" 不符`,
      );
    }
    const name = supplied.replace(/\.md$/, '');
    if (!SLUG_REGEX.test(name)) {
      throw new MemoryError('invalid-slug', `slug 只允许 [a-z0-9_-], 收到 "${name}"`);
    }
    const key = addressKey(type, name);
    validateSlug(key, this.config.maxSlugLen);
    const matches = (await fs.readdir(this.dir))
      .filter((filename) => parseFilename(filename)?.type === type)
      .filter((filename) => addressKey(type, filename) === key);
    if (explicit) return supplied;
    if (matches.length > 1) {
      throw new MemoryError(
        'ambiguous-address',
        `多个分片都指向 "${key}": ${matches.join(', ')}; ` +
          '请传完整文件名（含 .md），或先重命名其中一个',
      );
    }
    if (matches.length === 1) return matches[0];
    return buildFilename(type, name);
  }

  private static readonly indexAdmission = Symbol();

  async update(
    filename: string,
    expectedUpdatedAt: string,
    changes: Pick<WriteOptions, 'title' | 'description' | 'body'>,
    canIndex?: () => boolean,
  ): Promise<MemoryRecord> {
    return this.mutate(async () => {
      const current = await this.checkVersion(filename, expectedUpdatedAt);
      if (this.nativeFileEdits && (filename === INDEX_FILENAME || !current.hasFrontmatter || current.freeform)) {
        const maxBytes = Math.max(this.config.hardShardBytes, PROJECT_MEMORY_HARD_BYTES);
        if (Buffer.byteLength(changes.body, 'utf8') > maxBytes) {
          throw new MemoryError('shard-too-large', `body ${Buffer.byteLength(changes.body, 'utf8')} bytes > 上限 ${maxBytes}`);
        }
        const fullPath = path.join(this.dir, filename);
        let fileText: string;
        if (filename === INDEX_FILENAME && !current.hasFrontmatter) {
          const body = changes.body.trimEnd();
          const heading = findCoreHeading(body);
          const hadHeading = findCoreHeading(current.body) !== null;
          const title = changes.title.replace(/\s+/g, ' ').trim();
          const headingTitle = heading?.title.replace(/\s+/g, ' ').slice(0, this.config.maxTitleLen).trim();
          const updated = heading
            ? (!hadHeading && title === current.frontmatter.title) || headingTitle === title
              ? body
              : body.slice(0, heading.start) + `${heading.indent}# ${title}` + body.slice(heading.end)
            : title === INDEX_FILENAME.slice(0, -3) ? body : `# ${title}\n\n${body}`;
          if (Buffer.byteLength(updated, 'utf8') > maxBytes) {
            throw new MemoryError('shard-too-large', `body ${Buffer.byteLength(updated, 'utf8')} bytes > 上限 ${maxBytes}`);
          }
          fileText = `${updated}\n`;
        } else if (!current.hasFrontmatter) {
          const trimmedBody = changes.body.trim();
          const cleanTitle = changes.title.replace(/\s+/g, ' ').trim();
          const heading = findCoreHeading(trimmedBody);
          let updated: string;
          if (heading) {
            const headingTitle = heading.title.replace(/\s+/g, ' ').slice(0, this.config.maxTitleLen).trim();
            updated = cleanTitle === current.frontmatter.title || headingTitle === cleanTitle
              ? trimmedBody
              : `${trimmedBody.slice(0, heading.start)}${heading.indent}# ${cleanTitle}${trimmedBody.slice(heading.end)}`;
          } else {
            const stemTitle = freeformStemTitle(filename);
            const derivedTitle = stemTitle.replace(/\s+/g, ' ').slice(0, this.config.maxTitleLen).trim() || stemTitle;
            updated = cleanTitle === derivedTitle
              ? trimmedBody
              : `# ${cleanTitle}\n\n${trimmedBody}`;
          }
          if (Buffer.byteLength(updated, 'utf8') > maxBytes) {
            throw new MemoryError('shard-too-large', `body ${Buffer.byteLength(updated, 'utf8')} bytes > 上限 ${maxBytes}`);
          }
          fileText = `${updated}\n`;
        } else {
          let existingData: Record<string, unknown> = {};
          try {
            const rawExisting = await fs.readFile(fullPath, 'utf8');
            const parsedExisting = parseFrontmatterDocument(rawExisting);
            if (parsedExisting.data && typeof parsedExisting.data === 'object') {
              existingData = { ...(parsedExisting.data as Record<string, unknown>) };
            }
          } catch (error) {
            if (filename === INDEX_FILENAME) throw error;
          }
          const nextUpdatedAt = new Date(Math.max(Date.now(), (Date.parse(current.frontmatter.updatedAt) || 0) + 1)).toISOString();
          const nextFrontmatter: Record<string, unknown> = {
            ...existingData,
            title: changes.title,
            description: changes.description,
            ...(existingData.type !== undefined || !current.freeform ? { type: existingData.type ?? current.frontmatter.type } : {}),
            ...(filename !== INDEX_FILENAME ? { updatedAt: nextUpdatedAt } : {}),
            ...(existingData.bodyLength !== undefined ? { bodyLength: changes.body.length } : {}),
          };
          fileText = stringifyFrontmatterDocument({ content: changes.body }, nextFrontmatter);
        }
        this.beforeFileWrite?.();
        await writeFileNoFollow(fullPath, fileText, this.beforeFileWrite);
        if (!canIndex || canIndex()) this.beforeFileWrite?.();
        return this.read(filename);
      }
      const options = {
        ...changes, type: current.frontmatter.type, name: current.slug, mode: 'update' as const,
        [MemoryStorage.indexAdmission]: canIndex,
      };
      await this.writeFile(options, filename);
      return this.read(filename);
    });
  }

  async writeRaw(filename: string, raw: string): Promise<void> {
    this.assertSafeFilename(filename);
    const maxBytes = Math.max(this.config.hardShardBytes, PROJECT_MEMORY_HARD_BYTES);
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw new MemoryError('shard-too-large', `raw ${Buffer.byteLength(raw, 'utf8')} bytes > 上限 ${maxBytes}`);
    }
    return this.mutate(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      this.beforeFileWrite?.();
      await writeFileNoFollow(path.join(this.dir, filename), raw, this.beforeFileWrite);
      if (filename === INDEX_FILENAME) {
        this.indexCache = raw;
      } else if (!this.nativeFileEdits) {
        this.guardAfterMutation();
        await this.rebuildIndexLocked();
      }
      this.beforeFileWrite?.();
    });
  }

  private async mutate<T>(run: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.dir);
    const previous = mutationQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    mutationQueues.set(key, next);
    try {
      return await next;
    } finally {
      if (mutationQueues.get(key) === next) mutationQueues.delete(key);
    }
  }

  private async checkVersion(filename: string, expected: string): Promise<MemoryRecord> {
    const current = await this.read(filename);
    if (current.frontmatter.updatedAt !== expected) {
      throw new MemoryError('version-conflict', 'Memory changed since it was opened');
    }
    return current;
  }

  private async writeFile(
    opts: WriteOptions,
    filename: string,
    replacing: readonly string[] = [],
  ): Promise<WriteResult> {
    this.validateOpts(opts);
    const fullPath = path.join(this.dir, filename);

    let nextBody = opts.body;
    let preserveBody = opts.preserveBody === true;
    let nextFrontmatter: MemoryFrontmatter;
    const mode = opts.mode ?? 'create';

    const existing = await this.tryReadRawWithStat(fullPath);
    if (mode === 'create') {
      if (existing) {
        throw new MemoryError(
          'already-exists',
          `${filename} 已存在; 用 mode:'update' 覆盖或 mode:'append' 追加`,
        );
      }
      nextFrontmatter = {
        title: opts.title,
        description: opts.description,
        type: opts.type,
        updatedAt: new Date().toISOString(),
      };
    } else {
      if (!existing) {
        throw new MemoryError('not-found', `${filename} 不存在; 用 mode:'create' 新建`);
      }
      let parsed: ParsedShard;
      try {
        parsed = parseRawShard(existing.raw, filename);
      } catch (error) {
        if (!(error instanceof MemoryError && error.code === 'invalid-frontmatter')) throw error;
        if (!this.nativeFileEdits && mode !== 'update') throw error;
        parsed = parseFreeformShard(existing.raw, filename, existing.mtimeMs, this.config);
      }
      preserveBody ||= parsed.frontmatter.bodyLength !== undefined;
      if (mode === 'append') {
        nextBody = `${parsed.body.trimEnd()}\n\n${opts.body}`;
      }
      nextFrontmatter = {
        title: opts.title || parsed.frontmatter.title,
        description: opts.description || parsed.frontmatter.description,
        type: opts.type,
        updatedAt: new Date(Math.max(Date.now(), (Date.parse(parsed.frontmatter.updatedAt) || 0) + 1)).toISOString(),
      };
    }

    const hardLimit = this.nativeFileEdits
      ? Math.max(this.config.hardShardBytes, PROJECT_MEMORY_HARD_BYTES)
      : this.config.hardShardBytes;
    if (Buffer.byteLength(nextBody, 'utf8') > hardLimit) {
      throw new MemoryError(
        'shard-too-large',
        `body ${Buffer.byteLength(nextBody, 'utf8')} bytes > 硬上限 ${hardLimit}`,
      );
    }

    await this.assertIndexBudget(filename, nextFrontmatter, replacing);

    if (preserveBody) nextFrontmatter.bodyLength = nextBody.length;
    const fileText = stringifyFrontmatterDocument({ content: nextBody }, nextFrontmatter);
    this.beforeFileWrite?.();
    await writeFileNoFollow(fullPath, fileText, this.beforeFileWrite);
    const admission = (opts as WriteOptions & { [MemoryStorage.indexAdmission]?: () => boolean })[MemoryStorage.indexAdmission];
    await this.finishMutation(admission);

    const result: WriteResult = { ok: true, filename };
    const detail = this.computeWarning(nextBody);
    if (detail) {
      result.warning = detail.kind;
      result.warningDetail = detail;
    }
    return result;
  }

  async delete(filename: string, expectedUpdatedAt?: string, canIndex?: () => boolean): Promise<void> {
    return this.mutate(async () => {
      await this.unlinkFile(filename, expectedUpdatedAt);
      await this.finishMutation(canIndex);
    });
  }

  async deleteConsolidationSource(filename: string, expectedUpdatedAt?: string): Promise<void> {
    return this.mutate(async () => {
      try {
        await this.unlinkFile(filename, expectedUpdatedAt);
      } finally {
        if (!this.nativeFileEdits) this.markIndexDirty();
      }
    });
  }

  private async unlinkFile(filename: string, expectedUpdatedAt?: string): Promise<void> {
    if (expectedUpdatedAt !== undefined) await this.checkVersion(filename, expectedUpdatedAt);
    this.assertSafeFilename(filename);
    const fullPath = path.join(this.dir, filename);
    this.beforeFileWrite?.();
    try {
      await fs.unlink(fullPath);
    } catch (e) {
      if (isENOENT(e)) throw new MemoryError('not-found', `${filename} 不存在`);
      throw new MemoryError('io-error', `unlink failed: ${(e as Error).message}`);
    }
    if (this.nativeFileEdits && filename === INDEX_FILENAME) this.indexCache = '';
  }

  private async finishMutation(canIndex?: () => boolean): Promise<void> {
    try {
      if (canIndex && !canIndex()) return this.markIndexDirty();
      if (!this.nativeFileEdits) {
        this.guardAfterMutation();
        await this.rebuildIndexLocked();
      }
      this.beforeFileWrite?.();
    } catch (error) {
      if (!canIndex) throw error;
      this.markIndexDirty();
      if (canIndex()) throw error;
    }
  }

  private guardAfterMutation(): void {
    try {
      this.beforeFileWrite?.();
    } catch (e) {
      if (e instanceof MemoryError && e.code === 'not-ready') {
        this.derivedIndexDirty = true;
        this.indexCache = null;
      }
      throw e;
    }
  }

  private markIndexDirty(): void {
    this.derivedIndexDirty = true;
    this.indexCache = null;
  }

  isIndexDirty(): boolean {
    return this.derivedIndexDirty;
  }

  async repairIndexIfDirty(): Promise<void> {
    if (this.nativeFileEdits || !this.derivedIndexDirty) return;
    await this.mutate(() => this.finishMutation());
  }

  async getIndex(): Promise<string> {
    if (this.nativeFileEdits) {
      const raw = await this.tryReadRaw(path.join(this.dir, INDEX_FILENAME));
      if (!raw) return '';
      const trimmed = raw.trim();
      return !trimmed || trimmed.includes(LEGACY_EMPTY_INDEX_MARKER) ? '' : raw;
    }
    if (this.derivedIndexDirty) return renderMemoryIndex(await this.list());
    if (this.indexCache !== null) return this.indexCache;
    try {
      this.indexCache = await fs.readFile(path.join(this.dir, INDEX_FILENAME), 'utf8');
      return this.indexCache;
    } catch (e) {
      if (isENOENT(e)) {
        this.indexCache = '';
        return '';
      }
      throw new MemoryError('io-error', `read index failed: ${(e as Error).message}`);
    }
  }

  async rebuildIndex(): Promise<void> {
    return this.mutate(() => this.rebuildIndexLocked());
  }

  private async rebuildIndexLocked(): Promise<void> {
    try {
      await this.rebuildIndexInner();
      this.derivedIndexDirty = false;
    } catch (e) {
      this.markIndexDirty();
      throw e;
    }
  }

  private async rebuildIndexInner(): Promise<void> {
    const content = renderMemoryIndex(await this.list());
    this.beforeFileWrite?.();
    await writeFileNoFollow(path.join(this.dir, INDEX_FILENAME), content, this.beforeFileWrite);
    this.indexCache = content;
  }

  async getIndexSize(): Promise<number> {
    const content = await this.getIndex();
    return Buffer.byteLength(content, 'utf8');
  }

  private validateOpts(opts: WriteOptions): void {
    if (!isMemoryType(opts.type)) {
      throw new MemoryError('invalid-type', `type 必须是 user/feedback/project/reference, 收到 "${opts.type}"`);
    }
    validateSlug(addressKey(opts.type, opts.name), this.config.maxSlugLen);
    if (!opts.title || opts.title.length === 0) {
      throw new MemoryError('invalid-frontmatter', 'title 必填');
    }
    if (opts.title.length > this.config.maxTitleLen) {
      throw new MemoryError('title-too-long', `title 长度 > ${this.config.maxTitleLen}`);
    }
    if (!opts.description || opts.description.length === 0) {
      throw new MemoryError('invalid-frontmatter', 'description 必填');
    }
    if (opts.description.length > this.config.maxDescriptionLen) {
      throw new MemoryError(
        'description-too-long',
        `description 长度 > ${this.config.maxDescriptionLen}`,
      );
    }
    if (/\r|\n/.test(opts.description)) {
      throw new MemoryError('description-has-newline', 'description 必须是一行 (无换行)');
    }
    if (!opts.body || opts.body.length === 0) {
      throw new MemoryError('invalid-frontmatter', 'body 必填');
    }
  }

  private assertSafeFilename(filename: string): void {
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
      throw new MemoryError('path-traversal', `非法文件名: "${filename}"`);
    }
    if (this.nativeFileEdits) {
      if (!isSafeMemoryMarkdownFilename(filename, { allowIndex: true })) {
        throw new MemoryError('invalid-filename', `非法记忆文件名: "${filename}"`);
      }
      return;
    }
    const parsed = parseFilename(filename);
    if (!parsed) {
      throw new MemoryError('invalid-filename', `不符合 <type>_<slug>.md 格式: "${filename}"`);
    }
  }

  private async readRecord(filename: string): Promise<MemoryRecord | null> {
    const parsed = parseFilename(filename);
    const allowFreeform = this.nativeFileEdits && isSafeMemoryMarkdownFilename(filename, { allowIndex: true });
    if (!parsed && !allowFreeform) return null;
    const fullPath = path.join(this.dir, filename);
    const loaded = await this.tryReadRawWithStat(fullPath);
    if (!loaded) return null;
    const { raw, mtimeMs } = loaded;
    if (parsed) {
      try {
        const shard = parseRawShard(raw, filename);
        return {
          filename,
          slug: parsed.slug,
          frontmatter: shard.frontmatter,
          body: shard.body,
          sizeBytes: Buffer.byteLength(raw, 'utf8'),
          freeform: false,
          hasFrontmatter: true,
        };
      } catch (error) {
        if (!allowFreeform) throw error;
      }
    }
    const fallback = parseFreeformShard(raw, filename, mtimeMs, this.config);
    return {
      filename,
      slug: parsed ? parsed.slug : filename.slice(0, -SHARD_EXT.length),
      frontmatter: fallback.frontmatter,
      body: fallback.body,
      sizeBytes: Buffer.byteLength(raw, 'utf8'),
      freeform: true,
      hasFrontmatter: fallback.hasFrontmatter,
    };
  }

  private async tryReadRaw(fullPath: string): Promise<string | null> {
    return (await this.tryReadRawWithStat(fullPath))?.raw ?? null;
  }

  private async tryReadRawWithStat(fullPath: string): Promise<{ raw: string; mtimeMs: number } | null> {
    try {
      const st = await fs.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const raw = await fs.readFile(fullPath, 'utf8');
      return { raw, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (isENOENT(e)) return null;
      throw new MemoryError('io-error', `read failed: ${(e as Error).message}`);
    }
  }

  private async assertIndexBudget(
    filename: string,
    next: MemoryFrontmatter,
    replacing: readonly string[],
  ): Promise<void> {
    const hard = this.config.hardIndexBytes;
    if (!(hard > 0) || !(CURATED_MEMORY_TYPES as readonly string[]).includes(next.type)) return;
    const records = await this.list();
    const before = Buffer.byteLength(renderMemoryIndex(records), 'utf8');
    const after = Buffer.byteLength(
      renderMemoryIndex([
        ...records.filter((r) => r.filename !== filename && !replacing.includes(r.filename)),
        { filename, slug: '', frontmatter: next, body: '', sizeBytes: 0 },
      ]),
      'utf8',
    );
    if (after > hard && after > before) {
      throw new MemoryError(
        'index-too-large',
        `MEMORY.md 索引将达 ${after} 字节 > 硬上限 ${hard}; 先用 memory_consolidate 合并重复条目`
          + '或 memory_delete 删除过时条目, 再写入',
      );
    }
  }

  async assessWarning(filename: string): Promise<WriteWarningDetail | undefined> {
    const rec = await this.read(filename);
    const index = await this.getIndex();
    return this.computeWarning(rec.body, this.derivedIndexDirty ? index : this.indexCache);
  }

  private computeWarning(body: string, index = this.indexCache): WriteWarningDetail | undefined {
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    if (bodyBytes > this.config.maxShardBytes) {
      return {
        kind: 'shard-size-exceeded',
        sizeBytes: bodyBytes,
        softLimitBytes: this.config.maxShardBytes,
        hardLimitBytes: this.config.hardShardBytes,
      };
    }
    const indexBytes = index !== null ? Buffer.byteLength(index, 'utf8') : 0;
    if (indexBytes > this.config.maxIndexBytes) {
      return {
        kind: 'index-size-exceeded',
        sizeBytes: indexBytes,
        softLimitBytes: this.config.maxIndexBytes,
        ...(this.config.hardIndexBytes > 0 ? { hardLimitBytes: this.config.hardIndexBytes } : {}),
      };
    }
    return undefined;
  }
}

export const MEMORY_INDEX_HEADING = '# Memory Index';

export function renderMemoryIndex(records: readonly MemoryRecord[]): string {
  const grouped = new Map<MemoryType, MemoryRecord[]>();
  for (const rec of records) {
    const arr = grouped.get(rec.frontmatter.type) ?? [];
    arr.push(rec);
    grouped.set(rec.frontmatter.type, arr);
  }
  const lines: string[] = [MEMORY_INDEX_HEADING, ''];
  let listed = 0;
  for (const type of CURATED_MEMORY_TYPES) {
    const items = grouped.get(type);
    if (!items || items.length === 0) continue;
    lines.push(`## ${type}`);
    for (const r of items) {
      const day = /^\d{4}-\d{2}-\d{2}/.exec(r.frontmatter.updatedAt)?.[0];
      lines.push(
        `- [${r.filename}] ${r.frontmatter.title} — ${r.frontmatter.description}${day ? ` (${day})` : ''}`,
      );
      listed += 1;
    }
    lines.push('');
  }
  if (listed === 0) lines.push('_(empty — no memories saved yet)_', '');
  return lines.join('\n');
}

interface ParsedShard {
  frontmatter: MemoryFrontmatter;
  body: string;
}

function yamlDateToText(value: unknown): unknown {
  return value instanceof Date ? value.toISOString().replace(/T00:00:00\.000Z$/, '') : value;
}

const timestampTag = 'tag:yaml.org,2002:timestamp';
const titleSchema = DEFAULT_SCHEMA.extend({
  implicit: [new Type(timestampTag, { kind: 'scalar', resolve: () => false })],
  explicit: [new Type(timestampTag, { kind: 'scalar' })],
});

function readDateTitle(source: string, date: Date): string {
  try {
    const data = load(source, { schema: titleSchema }) as { title?: unknown };
    return typeof data?.title === 'string' ? data.title : date.toISOString();
  } catch {
    return date.toISOString();
  }
}

function parseRawShard(raw: string, filenameForErr: string): ParsedShard {
  let parsed: ReturnType<typeof parseFrontmatterDocument>;
  try {
    parsed = parseFrontmatterDocument(raw, { language: 'yaml' });
  } catch {
    throw new MemoryError('invalid-frontmatter', `${filenameForErr} frontmatter YAML 格式非法`);
  }
  const rawData = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  const data: Partial<MemoryFrontmatter> = Object.fromEntries(
    Object.entries(rawData).map(([key, value]) => [key, yamlDateToText(value)]),
  );
  if (rawData.title instanceof Date && /^ya?ml$/i.test(parsed.language)) {
    data.title = readDateTitle(parsed.matter, rawData.title);
  }
  if (typeof data.title !== 'string' || !data.title || typeof data.description !== 'string' || !data.description || !isMemoryType(data.type)) {
    throw new MemoryError(
      'invalid-frontmatter',
      `${filenameForErr} frontmatter 缺字段或 type 非法`,
    );
  }
  return {
    frontmatter: {
      title: data.title,
      description: data.description,
      type: data.type,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
      ...(Number.isSafeInteger(data.bodyLength) && data.bodyLength! >= 0 ? { bodyLength: data.bodyLength } : {}),
    },
    body: Number.isSafeInteger(data.bodyLength) && data.bodyLength! >= 0
      ? (parsed.content.length === data.bodyLength! + 1 && parsed.content.endsWith('\n')
        ? parsed.content.slice(0, -1) : parsed.content)
      : parsed.content.trim(),
  };
}

function inferFreeformType(filename: string, rawType: unknown): MemoryType {
  if (isMemoryType(rawType)) return rawType;
  const stem = filename.replace(/\.md$/i, '').toLowerCase();
  const prefix = /^(user|feedback|project|reference)(?:[_-]|$)/.exec(stem)?.[1];
  if (prefix && isMemoryType(prefix)) return prefix;
  return 'project';
}

function freeformStemTitle(filename: string): string {
  return filename.replace(/\.md$/i, '').replace(/[_-]+/g, ' ').trim() || filename;
}

function coreFrontmatterEnd(body: string): number {
  if (!/^---[ \t]*\r?\n/.test(body)) return -1;
  const end = body.search(/\n---[ \t]*(?=\r?\n|$)/);
  if (end < 0) return -1;
  try {
    const data = load(body.slice(body.indexOf('\n') + 1, end));
    return data && typeof data === 'object' && !Array.isArray(data) ? end : -1;
  } catch {
    return -1;
  }
}

function coreCodeSpans(body: string) {
  const blockStart = /^ {0,3}(?:<!--|~{3,}|`{3,}|#{1,6}(?:[ \t]|$)|>|(?:[-*+]|1[.)])[ \t]+)/;
  const divider = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$/;
  const nextLine = /\r?\n([^\r\n]*)/g;
  const lastRun = new Map<number, number>();
  let paragraphEnd = -1;
  return {
    width: 0,
    runs(line: string, offset: number) {
      if (offset < paragraphEnd) return lastRun;
      paragraphEnd = offset + line.length;
      if (!/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
        nextLine.lastIndex = paragraphEnd;
        for (let next = nextLine.exec(body); next; next = nextLine.exec(body)) {
          if (!next[1].trim() || blockStart.test(next[1]) || divider.test(next[1])) break;
          paragraphEnd = nextLine.lastIndex;
        }
      }
      lastRun.clear();
      for (const run of body.slice(offset, paragraphEnd).matchAll(/`+/g)) lastRun.set(run[0].length, offset + run.index);
      return lastRun;
    },
  };
}

export function coreCommentState(line: string, inComment = false, code = coreCodeSpans(line), offset = 0): 'none' | 'open' | 'closed' {
  if (!inComment && !line.includes('<!--') && !line.includes('`')) return 'none';
  const lastRun = code.runs(line, offset);
  let state: 'none' | 'open' | 'closed' = inComment ? 'open' : 'none';
  for (const match of line.matchAll(/`+|<!--|-->/g)) {
    const token = match[0];
    if (state === 'open') {
      if (token === '-->') state = 'closed';
      continue;
    }
    if (code.width) {
      if (token[0] === '`' && token.length === code.width) code.width = 0;
      continue;
    }
    let start = match.index;
    while (line[start - 1] === '\\') start--;
    const escaped = (match.index - start) % 2 === 1;
    if (token === '<!--' && !escaped) state = 'open';
    if (token[0] === '`') {
      const width = token.length - Number(escaped);
      if ((lastRun.get(width) ?? -1) > offset + match.index) code.width = width;
    }
  }
  return state;
}

export function* coreLinesOutsideFences(body: string, { skipMetadata = false } = {}) {
  const frontmatterEnd = skipMetadata ? coreFrontmatterEnd(body) : -1;
  const code = skipMetadata && body.includes('<!--') ? coreCodeSpans(body) : null;
  let inComment = false;
  let fence: string | null = null;
  for (const match of body.matchAll(/[^\r\n]+/g)) {
    if (match.index < frontmatterEnd) continue;
    const line = match[0];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*$/.test(marker[2])) {
        fence = null;
        yield match;
      }
      continue;
    }
    if (!inComment && marker && (marker[1][0] !== '`' || !marker[2].includes('`'))) {
      fence = marker[1];
      continue;
    }
    if (code) {
      inComment = coreCommentState(line, inComment, code, match.index) === 'open';
      if (inComment) continue;
    }
    yield match;
  }
}

export function findCoreHeading(body: string): { start: number; end: number; indent: string; title: string } | null {
  for (const match of coreLinesOutsideFences(body)) {
    const line = match[0];
    const heading = /^( {0,3})#[ \t](.+)$/.exec(line);
    const title = heading?.[2]?.trim();
    if (heading && title) {
      const start = match.index ?? 0;
      return { start, end: start + line.length, indent: heading[1], title };
    }
  }
  return null;
}

function parseFreeformShard(
  raw: string,
  filename: string,
  mtimeMs: number,
  config: MemoryConfig,
): ParsedShard & { hasFrontmatter: boolean } {
  let data: Partial<MemoryFrontmatter> = {};
  let content = raw;
  let hasFrontmatter = false;
  if (/^---\r?\n/.test(raw)) {
    try {
      const parsed = parseFrontmatterDocument(raw);
      if (parsed.data && typeof parsed.data === 'object' && Object.keys(parsed.data).length > 0) {
        hasFrontmatter = true;
        data = parsed.data as Partial<MemoryFrontmatter>;
        content = parsed.content;
      }
    } catch {
      hasFrontmatter = false;
      content = raw;
    }
  }
  const trimmedBody = content.trim();
  const headingTitle = findCoreHeading(content)?.title;
  const stemTitle = freeformStemTitle(filename);
  const rawTitle = typeof data.title === 'string' && data.title.trim()
    ? data.title.trim()
    : headingTitle || stemTitle;
  const title = rawTitle.replace(/\s+/g, ' ').slice(0, config.maxTitleLen).trim() || stemTitle;
  const firstLine = trimmedBody
    .replace(/^#+\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? title;
  const rawDescription = typeof data.description === 'string' && data.description.trim()
    ? data.description.replace(/[\r\n]+/g, ' ').trim()
    : firstLine.replace(/[\r\n]+/g, ' ').trim();
  const description = rawDescription.slice(0, config.maxDescriptionLen).trim() || title;
  const updatedAt = filename !== INDEX_FILENAME && typeof data.updatedAt === 'string' && data.updatedAt.trim()
    ? data.updatedAt.trim()
    : new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now()).toISOString();
  return {
    hasFrontmatter,
    frontmatter: {
      title,
      description,
      type: inferFreeformType(filename, data.type),
      updatedAt,
      ...(Number.isSafeInteger(data.bodyLength) && data.bodyLength! >= 0 ? { bodyLength: data.bodyLength } : {}),
    },
    body: Number.isSafeInteger(data.bodyLength) && data.bodyLength! >= 0
      ? (content.length === data.bodyLength! + 1 && content.endsWith('\n')
        ? content.slice(0, -1) : content)
      : trimmedBody,
  };
}

function isENOENT(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'ENOENT';
}
