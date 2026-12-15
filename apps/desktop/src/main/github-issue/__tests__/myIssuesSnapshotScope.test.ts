import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyIssuesSnapshot } from '../../../shared/myIssues';

const ownerPathRef = { value: '/tmp/cindy-test-owner-a' };
const buckets: Record<string, Record<string, unknown>> = {};

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: () => ownerPathRef.value,
}));

vi.mock('electron-store', () => ({
  default: class FakeStore {
    private readonly bucket: Record<string, unknown>;
    constructor(options: { cwd: string }) {
      buckets[options.cwd] ??= {};
      this.bucket = buckets[options.cwd]!;
    }
    get(key: string, fallback: unknown) {
      return this.bucket[key] ?? fallback;
    }
    set(key: string, value: unknown) {
      this.bucket[key] = value;
    }
  },
}));

const { readMyIssuesSnapshot, writeMyIssuesSnapshot } = await import('../myIssuesSnapshotStore');

function snapshot(over: Partial<MyIssuesSnapshot> = {}): MyIssuesSnapshot {
  return {
    items: [
      {
        number: 1061,
        url: 'https://github.com/makecindy/cindy/issues/1061',
        title: '账号 A 的 issue 标题',
        type: 'bug',
        state: 'open',
        createdAt: '2026-07-30T09:12:49.000Z',
        updatedAt: null,
        commentCount: null,
        sources: ['cindy-tool'],
      },
    ],
    githubEnhancement: { login: 'owner-a-login', source: 'ghost' },
    cachedAt: '2026-07-31T12:00:00.000Z',
    ...over,
  };
}

let caseId = 0;
const ownerPath = (owner: 'a' | 'b') => `/tmp/cindy-test-${caseId}-owner-${owner}`;

beforeEach(() => {
  for (const key of Object.keys(buckets)) delete buckets[key];
  caseId += 1;
  ownerPathRef.value = ownerPath('a');
});

describe('首屏快照的账号隔离', () => {
  it('同一账号内写了能读回来', () => {
    writeMyIssuesSnapshot(snapshot());
    expect(readMyIssuesSnapshot()?.items.map((i) => i.number)).toEqual([1061]);
    expect(readMyIssuesSnapshot()?.githubEnhancement?.login).toBe('owner-a-login');
  });

  it('切到另一个账号后读不到上一个账号的快照', () => {
    writeMyIssuesSnapshot(snapshot());
    expect(readMyIssuesSnapshot()).not.toBeNull();

    ownerPathRef.value = ownerPath('b');
    expect(readMyIssuesSnapshot()).toBeNull();
  });

  it('切回原账号仍能读到自己那份', () => {
    writeMyIssuesSnapshot(snapshot());
    ownerPathRef.value = ownerPath('b');
    writeMyIssuesSnapshot(snapshot({ githubEnhancement: { login: 'owner-b-login', source: 'gh-cli' } }));

    ownerPathRef.value = ownerPath('a');
    expect(readMyIssuesSnapshot()?.githubEnhancement?.login).toBe('owner-a-login');
  });

  it('账号 B 写入不会污染账号 A 的桶', () => {
    writeMyIssuesSnapshot(snapshot());
    ownerPathRef.value = ownerPath('b');
    writeMyIssuesSnapshot(snapshot({ items: [] }));

    ownerPathRef.value = ownerPath('a');
    expect(readMyIssuesSnapshot()?.items).toHaveLength(1);
  });
});
