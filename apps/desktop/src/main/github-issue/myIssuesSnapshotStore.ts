import Store from 'electron-store';

import type { MyIssueItem, MyIssueSource, MyIssuesSnapshot } from '../../shared/myIssues.js';
import { myIssueUrl } from '../../shared/myIssues.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';

const log = createLogger('github-issue/my-issues-snapshot');

interface SnapshotShape {
  snapshot: MyIssuesSnapshot | null;
}

const MAX_SNAPSHOT_ITEMS = 200;

const VALID_STATES = new Set(['open', 'closed', 'unknown']);
const VALID_SOURCES: MyIssueSource[] = ['cindy-tool', 'github-account'];

let storeInstance: Store<SnapshotShape> | null = null;
let storePath: string | null = null;

function getStore(): Store<SnapshotShape> {
  const currentPath = ownerScopedUserDataPath();
  if (!storeInstance || storePath !== currentPath) {
    storeInstance = new Store<SnapshotShape>({
      name: 'my-issues-snapshot',
      cwd: currentPath,
      defaults: { snapshot: null },
      clearInvalidConfig: true,
    });
    storePath = currentPath;
  }
  return storeInstance;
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

export function readMyIssuesSnapshot(): MyIssuesSnapshot | null {
  try {
    return normalizeSnapshot(getStore().get('snapshot', null));
  } catch (err) {
    log.warn('reading the my-issues snapshot failed; treating it as absent', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function writeMyIssuesSnapshot(snapshot: MyIssuesSnapshot): void {
  getStore().set('snapshot', {
    items: snapshot.items.slice(0, MAX_SNAPSHOT_ITEMS),
    githubEnhancement: snapshot.githubEnhancement,
    cachedAt: snapshot.cachedAt,
  });
}

export const __testing = { MAX_SNAPSHOT_ITEMS };
