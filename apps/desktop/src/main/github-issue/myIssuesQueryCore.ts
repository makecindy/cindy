import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';

import {
  myIssueUrl,
  type MyIssueItem,
  type MyIssueSource,
  type MyIssuesErrorCode,
  type MyIssuesResult,
  type MyIssuesSnapshot,
} from '../../shared/myIssues.js';
import { createLogger } from '../logger.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { isStaleAccountScopeError } from './myIssuesService.js';

const log = createLogger('github-issue/my-issues-query');

export const MAX_SNAPSHOT_ITEMS = 200;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const VALID_STATES = new Set(['open', 'closed', 'unknown']);
const VALID_SOURCES: MyIssueSource[] = ['cindy-tool', 'github-account'];

export type MyIssuesListResponse =
  | ({ success: true } & MyIssuesResult)
  | {
      success: false;
      error: MyIssuesErrorCode;
      items: [];
      githubEnhancement: null;
      githubEnhancementFailed: false;
      degraded: null;
      truncated: false;
    };

export interface MyIssuesSnapshotDeps {
  read: () => MyIssuesSnapshot | null | Promise<MyIssuesSnapshot | null>;
}

export interface MyIssuesListDeps {
  list: (options: { force?: boolean }) => Promise<MyIssuesResult>;
}

export async function handleMyIssuesList(raw: unknown, deps: MyIssuesListDeps): Promise<MyIssuesListResponse> {
  const force = !!(raw && typeof raw === 'object' && (raw as { force?: unknown }).force === true);
  try {
    const result = await deps.list({ force });
    return { success: true, ...result };
  } catch (err) {
    const stale = isStaleAccountScopeError(err);
    const detail = err instanceof Error ? err.message : String(err);
    if (stale) {
      log.debug('my issues list discarded after account switch', { detail });
    } else {
      log.warn('my issues list failed', { detail });
    }
    return {
      success: false,
      error: stale ? 'stale-account-scope' : 'unexpected',
      items: [],
      githubEnhancement: null,
      githubEnhancementFailed: false,
      degraded: null,
      truncated: false,
    };
  }
}

export async function handleMyIssuesSnapshot(deps: MyIssuesSnapshotDeps): Promise<MyIssuesSnapshot | null> {
  try {
    return await deps.read();
  } catch (err) {
    log.warn('reading the my-issues snapshot failed', {
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function normalizeSnapshotItems(value: unknown): MyIssueItem[] {
  if (!Array.isArray(value)) return [];
  const items: MyIssueItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const candidate = raw as Partial<MyIssueItem>;
    const { number, title, createdAt } = candidate;
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) continue;
    if (typeof title !== 'string' || title.length === 0) continue;
    if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) continue;
    if (typeof candidate.state !== 'string' || !VALID_STATES.has(candidate.state)) continue;

    const sources = Array.isArray(candidate.sources)
      ? VALID_SOURCES.filter((source) => candidate.sources!.includes(source))
      : [];
    if (sources.length === 0) continue;

    items.push({
      number,
      url: myIssueUrl(number),
      title,
      type: candidate.type === 'bug' || candidate.type === 'feature' ? candidate.type : null,
      state: candidate.state as MyIssueItem['state'],
      createdAt,
      updatedAt:
        typeof candidate.updatedAt === 'string' && Number.isFinite(Date.parse(candidate.updatedAt))
          ? candidate.updatedAt
          : null,
      commentCount:
        typeof candidate.commentCount === 'number' && Number.isFinite(candidate.commentCount)
          ? candidate.commentCount
          : null,
      sources,
    });
    if (items.length >= MAX_SNAPSHOT_ITEMS) break;
  }
  return items;
}

export function normalizeSnapshot(value: unknown): MyIssuesSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<MyIssuesSnapshot>;
  const items = normalizeSnapshotItems(candidate.items);
  const cachedAt =
    typeof candidate.cachedAt === 'string' && Number.isFinite(Date.parse(candidate.cachedAt))
      ? candidate.cachedAt
      : null;
  if (!cachedAt) return null;

  const enhancement = candidate.githubEnhancement;
  const githubEnhancement =
    enhancement &&
    typeof enhancement === 'object' &&
    typeof enhancement.login === 'string' &&
    enhancement.login.length > 0 &&
    (enhancement.source === 'ghost' || enhancement.source === 'gh-cli')
      ? { login: enhancement.login, source: enhancement.source }
      : null;

  return { items, githubEnhancement, cachedAt };
}

export function createMyIssuesSnapshotFile(resolveFile: () => string) {
  const pendingWrites = new Map<string, Promise<void>>();
  return {
    async read(): Promise<MyIssuesSnapshot | null> {
      try {
        const bytes = await readBoundedFileNoFollow(resolveFile(), MAX_SNAPSHOT_BYTES);
        if (!bytes) return null;
        return normalizeSnapshot((JSON.parse(bytes.toString('utf8')) as { snapshot?: unknown } | null)?.snapshot);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.debug('my-issues snapshot is unreadable; treating it as absent', { detail: String(err) });
        }
        return null;
      }
    },
    async write(snapshot: MyIssuesSnapshot, assertWritable: () => void): Promise<void> {
      assertWritable();
      const file = resolveFile();
      const body = JSON.stringify({ snapshot: {
        items: snapshot.items.slice(0, MAX_SNAPSHOT_ITEMS),
        githubEnhancement: snapshot.githubEnhancement,
        cachedAt: snapshot.cachedAt,
      } }, null, '\t');
      const publish = async () => {
        assertWritable();
        const staged = `${file}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(staged, body, { flag: 'wx', mode: 0o600 });
          assertWritable();
          await fs.rename(staged, file);
        } finally {
          await fs.rm(staged, { force: true });
        }
      };
      const previous = pendingWrites.get(file);
      const pending = previous ? previous.then(publish, publish) : publish();
      pendingWrites.set(file, pending);
      try {
        await pending;
      } finally {
        if (pendingWrites.get(file) === pending) pendingWrites.delete(file);
      }
    },
  };
}
