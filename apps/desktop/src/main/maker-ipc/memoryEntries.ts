import {
  isCurrentMemoryVersion,
  MemoryError,
  memoryRecordVersion,
  type MakerMemoryStore,
  type MemoryRecord,
} from '@cindy/maker-core';

import {
  BOT_MEMORY_BODY_MAX_BYTES,
  BOT_MEMORY_CHANGED,
  BOT_MEMORY_TITLE_MAX,
  BOT_MEMORY_TYPES,
  type BotMemoryDetail,
  type BotMemorySummary,
  type BotMemoryType,
} from '../../shared/botMemory.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const PREVIEW_CHARS = 240;
export const MEMORY_DESCRIPTION_MAX = 200;
const SEARCH_LIMIT = 50;
const FILENAME_RE = /^(user|feedback|project|reference)_[a-z0-9_-]{1,64}\.md$/;

export interface MemoryEntryTarget {
  store: MakerMemoryStore;
  lockKey: string;
  onChanged?(): void;
}

export interface MemoryEntryUpdate {
  filename: string;
  expected: string;
  title: string;
  body: string;
}

const isMemoryEntryType = (value: string): value is BotMemoryType =>
  (BOT_MEMORY_TYPES as readonly string[]).includes(value);

function plainText(body: string): string {
  return body
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^#+\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function memoryDescriptionFromBody(body: string): string {
  const text = plainText(body);
  const sentence = /^.+?[。！？!?；;](?=\s|$|[^。！？!?；;])/u.exec(text)?.[0] ?? text;
  return sentence.slice(0, MEMORY_DESCRIPTION_MAX).replace(/[\uD800-\uDBFF]$/u, '').trim();
}

function preview(body: string): string {
  const text = plainText(body);
  const chars = Array.from(text);
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('')}…` : text;
}

function toSummary(record: MemoryRecord): BotMemorySummary | null {
  const type = record.frontmatter.type;
  if (!isMemoryEntryType(type)) return null;
  return {
    filename: record.filename,
    type,
    title: record.frontmatter.title,
    preview: preview(record.body),
    updatedAt: record.frontmatter.updatedAt,
  };
}

function toDetail(record: MemoryRecord): BotMemoryDetail {
  const type = record.frontmatter.type;
  if (!isMemoryEntryType(type)) throwIpcError('NOT_FOUND', 'Memory not found');
  return {
    filename: record.filename,
    type,
    title: record.frontmatter.title,
    body: record.body,
    updatedAt: memoryRecordVersion(record),
  };
}

const byNewest = (a: BotMemorySummary, b: BotMemorySummary) =>
  b.updatedAt.localeCompare(a.updatedAt) || a.filename.localeCompare(b.filename);

export function translateMemoryStoreError(error: unknown): never {
  if (error instanceof MemoryError) {
    if (error.code === 'version-conflict') throwIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED);
    if (error.code === 'not-found') throwIpcError('NOT_FOUND', 'Memory not found');
    if (error.code === 'not-ready')
      throwIpcError('PRECONDITION_FAILED', 'Memory is not ready; retry');
    throwIpcError('INVALID_PARAMS', error.message);
  }
  throw error;
}

export function readMemoryFilename(value: unknown): string {
  if (typeof value !== 'string' || !FILENAME_RE.test(value)) {
    throwIpcError('INVALID_PARAMS', 'Invalid memory');
  }
  return value;
}

function readExpected(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 64) {
    throwIpcError('INVALID_PARAMS', 'Invalid memory version');
  }
  return value;
}

export function parseMemoryEntryUpdate(input: {
  filename: unknown;
  title: unknown;
  body: unknown;
  expectedUpdatedAt: unknown;
}): MemoryEntryUpdate {
  const filename = readMemoryFilename(input.filename);
  const expected = readExpected(input.expectedUpdatedAt);
  if (typeof input.title !== 'string' || typeof input.body !== 'string') {
    throwIpcError('INVALID_PARAMS', 'Invalid memory');
  }
  const title = input.title.replace(/\s+/g, ' ').trim();
  const body = input.body.trim();
  if (!title || Array.from(title).length > BOT_MEMORY_TITLE_MAX) {
    throwIpcError('INVALID_PARAMS', 'Invalid memory title');
  }
  if (!body || Buffer.byteLength(body, 'utf8') > BOT_MEMORY_BODY_MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', 'Invalid memory content');
  }
  return { filename, expected, title, body };
}

export function parseMemoryEntryDelete(input: {
  filename: unknown;
  expectedUpdatedAt: unknown;
}): { filename: string; expected: string } {
  return {
    filename: readMemoryFilename(input.filename),
    expected: readExpected(input.expectedUpdatedAt),
  };
}

export function createMemoryEntryAccess() {
  const locks = new Map<string, Promise<unknown>>();

  async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    locks.set(key, next);
    try {
      return await next;
    } finally {
      if (locks.get(key) === next) locks.delete(key);
    }
  }

  async function readCurrent(store: MakerMemoryStore, filename: string, expected: string) {
    const current = await store.read(filename).catch(translateMemoryStoreError);
    if (!isCurrentMemoryVersion(current, expected)) {
      throwIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED);
    }
    return current;
  }

  return {
    serialized,

    async list(store: MakerMemoryStore, rawQuery?: unknown): Promise<BotMemorySummary[]> {
      const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 200) : '';
      try {
        if (!query) {
          return (await store.list()).flatMap((record) => toSummary(record) ?? []).sort(byNewest);
        }
        const hits = await store.search(query, { limit: SEARCH_LIMIT });
        const entries: BotMemorySummary[] = [];
        for (const hit of hits) {
          if (!isMemoryEntryType(hit.type)) continue;
          const record = await store.read(hit.filename).catch((error: unknown) => {
            if (error instanceof MemoryError && error.code === 'not-found') return null;
            throw error;
          });
          const summary = record ? toSummary(record) : null;
          if (summary) entries.push(summary);
        }
        return entries;
      } catch (error) {
        return translateMemoryStoreError(error);
      }
    },

    async read(store: MakerMemoryStore, filename: string): Promise<BotMemoryDetail> {
      return toDetail(await store.read(filename).catch(translateMemoryStoreError));
    },

    update(target: MemoryEntryTarget, input: MemoryEntryUpdate): Promise<BotMemoryDetail> {
      const { filename, expected, title, body } = input;
      return serialized(`${target.lockKey}/${filename}`, async () => {
        const current = await readCurrent(target.store, filename, expected);
        if (!isMemoryEntryType(current.frontmatter.type)) {
          throwIpcError('NOT_FOUND', 'Memory not found');
        }
        if (current.frontmatter.title === title && current.body === body) return toDetail(current);
        const description =
          current.body === body
            ? current.frontmatter.description
            : memoryDescriptionFromBody(body) || title;
        const saved = toDetail(
          await target.store
            .update(filename, expected, { title, description, body })
            .catch(translateMemoryStoreError),
        );
        target.onChanged?.();
        return saved;
      });
    },

    async delete(
      target: MemoryEntryTarget,
      input: { filename: string; expected: string },
    ): Promise<void> {
      await serialized(`${target.lockKey}/${input.filename}`, async () => {
        await readCurrent(target.store, input.filename, input.expected);
        await target.store.delete(input.filename, input.expected).catch(translateMemoryStoreError);
      });
      target.onChanged?.();
    },
  };
}
