import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyIssuesSnapshot } from '../../../shared/myIssues.js';
import { createMyIssuesSnapshotFile, handleMyIssuesList } from '../myIssuesQueryCore.js';
import { STALE_ACCOUNT_SCOPE_CODE } from '../myIssuesService.js';

let dir: string;
let file: string;
const snapshot: MyIssuesSnapshot = {
  items: [{
    number: 7, url: 'https://github.com/makecindy/cindy/issues/7', title: 'Crash', type: 'bug', state: 'open',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: null, commentCount: 2, sources: ['cindy-tool'],
  }],
  githubEnhancement: null,
  cachedAt: '2026-12-11T00:00:00.000Z',
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'my-issues-core-'));
  file = path.join(dir, 'my-issues-snapshot.json');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('my issues snapshot file', () => {
  it('round-trips the electron-store layout', async () => {
    const store = createMyIssuesSnapshotFile(() => file);
    await store.write(snapshot, () => {});
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ snapshot });
    await expect(store.read()).resolves.toEqual(snapshot);
  });

  it('reads a corrupt or linked snapshot as absent and leaves the bytes alone', async () => {
    const store = createMyIssuesSnapshotFile(() => file);
    await writeFile(file, '{"snapshot":');
    await expect(store.read()).resolves.toBeNull();
    expect(await readFile(file, 'utf8')).toBe('{"snapshot":');
    const elsewhere = path.join(dir, 'elsewhere.json');
    await writeFile(elsewhere, JSON.stringify({ snapshot }));
    await rm(file);
    await symlink(elsewhere, file);
    await expect(store.read()).resolves.toBeNull();
    expect(await readdir(dir)).toEqual(['elsewhere.json', 'my-issues-snapshot.json']);
  });

  it('publishes nothing once the writer loses admission', async () => {
    let checks = 0;
    const store = createMyIssuesSnapshotFile(() => file);
    await expect(store.write(snapshot, () => { if (++checks > 2) throw new Error('held'); })).rejects.toThrow('held');
    expect(checks).toBe(3);
    expect(await readdir(dir)).toEqual([]);
  });

  it('queues writes to the same file while the older snapshot is being published', async () => {
    const store = createMyIssuesSnapshotFile(() => file);
    const rename = fs.rename;
    const pendingRename = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      pendingRename.resolve();
      await release.promise;
      return rename(...args);
    });
    const stage = vi.spyOn(fs, 'writeFile');
    const newer = { ...snapshot, cachedAt: '2026-12-11T00:01:00.000Z' };
    const olderWrite = store.write(snapshot, () => {});
    await pendingRename.promise;
    const newerWrite = store.write(newer, () => {});
    try {
      expect(stage).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await Promise.all([olderWrite, newerWrite]);
    }
    await expect(store.read()).resolves.toEqual(newer);
  });
});

describe('my issues list', () => {
  it('reports a discarded account-switch result as stale', async () => {
    const stale = Object.assign(new Error('switched'), { myIssuesErrorCode: STALE_ACCOUNT_SCOPE_CODE });
    await expect(handleMyIssuesList({ force: true }, { list: async () => { throw stale; } }))
      .resolves.toMatchObject({ success: false, error: 'stale-account-scope', items: [] });
  });
});
