import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isCachePathLeased,
  releaseCachePath,
  removeCachePath,
  resetCacheLeasesForTest,
  retainCachePath,
  settleCachePathRemovals,
  withCachePath,
} from '../sources/cacheLease';

const roots: string[] = [];

afterEach(() => {
  resetCacheLeasesForTest();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeTree(): { root: string; slot: string; version: string; staging: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cache-lease-'));
  roots.push(root);
  const slot = path.join(root, 'slot');
  const version = path.join(slot, 'versions', 'v1');
  const staging = path.join(slot, 'incoming', 'job1');
  fs.mkdirSync(version, { recursive: true });
  fs.mkdirSync(`${staging}.staging-abc`, { recursive: true });
  fs.writeFileSync(path.join(version, 'file.txt'), 'content');
  return { root, slot, version, staging };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('cacheLease 删除守卫', () => {
  it('deletes immediately when nothing is leased', async () => {
    const tree = makeTree();
    expect(await removeCachePath(tree.version)).toBe(true);
    expect(fs.existsSync(tree.version)).toBe(false);
  });

  it('defers deleting a leased path until the last lease is released', async () => {
    const tree = makeTree();
    retainCachePath(tree.version);
    expect(await removeCachePath(tree.version)).toBe(false);
    expect(fs.existsSync(tree.version)).toBe(true);

    releaseCachePath(tree.version);
    await settleCachePathRemovals(tree.version);
    expect(fs.existsSync(tree.version)).toBe(false);
  });

  it('protects an ancestor delete while a descendant is leased (removeSource)', async () => {
    const tree = makeTree();
    await withCachePath(tree.version, async () => {
      expect(await removeCachePath(tree.slot)).toBe(false);
      expect(fs.readFileSync(path.join(tree.version, 'file.txt'), 'utf8')).toBe('content');
    });
    await settleCachePathRemovals(tree.slot);
    expect(fs.existsSync(tree.slot)).toBe(false);
  });

  it('protects the git staging sibling of a leased staging dir', async () => {
    const tree = makeTree();
    const sibling = `${tree.staging}.staging-abc`;
    await withCachePath(tree.staging, async () => {
      expect(await removeCachePath(sibling)).toBe(false);
      expect(fs.existsSync(sibling)).toBe(true);
    });
    await settleCachePathRemovals(sibling);
    expect(fs.existsSync(sibling)).toBe(false);
  });

  it('honours skipIf at execution time, not at scheduling time', async () => {
    const tree = makeTree();
    let stillCurrent = true;
    retainCachePath(tree.version);
    await removeCachePath(tree.version, { skipIf: () => stillCurrent });
    releaseCachePath(tree.version);
    await settle();
    expect(fs.existsSync(tree.version)).toBe(true);

    stillCurrent = false;
    await removeCachePath(tree.version, { skipIf: () => stillCurrent });
    expect(fs.existsSync(tree.version)).toBe(false);
  });

  it('lets callers await an already-started removal before reusing the path', async () => {
    const tree = makeTree();
    const realRm = fs.promises.rm;
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return realRm(target as never, options as never);
    });
    try {
      retainCachePath(tree.version);
      await removeCachePath(tree.slot);
      releaseCachePath(tree.version);

      await settleCachePathRemovals(tree.slot);
      fs.mkdirSync(tree.version, { recursive: true });
      fs.writeFileSync(path.join(tree.version, 'file.txt'), 'rebuilt');
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(fs.readFileSync(path.join(tree.version, 'file.txt'), 'utf8')).toBe('rebuilt');
    } finally {
      spy.mockRestore();
    }
  });

  it('blocks a still-queued removal from starting while the path is leased for reuse', async () => {
    const tree = makeTree();
    retainCachePath(tree.version);
    let configured = false;
    await removeCachePath(tree.slot, { skipIf: () => configured });

    retainCachePath(tree.slot);
    releaseCachePath(tree.version);
    fs.mkdirSync(tree.version, { recursive: true });
    fs.writeFileSync(path.join(tree.version, 'file.txt'), 'rebuilt');
    await settle();
    expect(fs.readFileSync(path.join(tree.version, 'file.txt'), 'utf8')).toBe('rebuilt');

    configured = true;
    releaseCachePath(tree.slot);
    await settle();
    expect(fs.readFileSync(path.join(tree.version, 'file.txt'), 'utf8')).toBe('rebuilt');
  });

  it('counts nested leases so an inner release does not unblock deletion', async () => {
    const tree = makeTree();
    retainCachePath(tree.version);
    retainCachePath(tree.version);
    await removeCachePath(tree.version);

    releaseCachePath(tree.version);
    expect(isCachePathLeased(tree.version)).toBe(true);
    await settle();
    expect(fs.existsSync(tree.version)).toBe(true);

    releaseCachePath(tree.version);
    await settleCachePathRemovals(tree.version);
    expect(fs.existsSync(tree.version)).toBe(false);
  });
});
