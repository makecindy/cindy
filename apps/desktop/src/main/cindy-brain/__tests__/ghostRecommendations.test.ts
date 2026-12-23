import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost';
import { validateGhostManifest } from '../../../shared/ghost';
import { buildGhostRecommendationSnapshot } from '../ghostRecommendationSnapshot';
import { readGhostActivityTimestampsById } from '../ghostOrderMetadata';

const state = vi.hoisted(() => ({
  root: '',
  owner: 'owner-a',
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, state.owner, ...parts),
  activeOwnerScopeKey: () => state.owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
import {
  readGhostRecommendationEntries,
  replaceGhostRecommendations,
  markGhostRecommendationInstalled,
  recordGhostAdded,
  recordGhostUpdated,
  consumeGhostRecommendationPriority,
  forgetGhostRecommendations,
} from '../ghostRecommendationStore';
const item = { id: 'one', label: 'Review email', prompt: 'Review email for me.' };
const ghost = {
  enabled: true,
  manifest: { id: 'example', recommendations: [item] },
} as unknown as InstalledGhost;
beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-recs-'));
  state.owner = 'owner-a';
});
afterEach(() => {
  if (state.root) fs.rmSync(state.root, { recursive: true, force: true });
});
describe('plugin recommendation state', () => {
  it('replaces, withdraws, preserves install priority and isolates owners', () => {
    markGhostRecommendationInstalled('example');
    const installedAt = readGhostRecommendationEntries()[0].installedAt;
    expect(replaceGhostRecommendations('example', [item])).toEqual({ ok: true });
    expect(replaceGhostRecommendations('example', [])).toEqual({ ok: true });
    expect(readGhostRecommendationEntries()[0]).toEqual({ id: 'example', items: [], installedAt, addedAt: installedAt });
    expect(
      buildGhostRecommendationSnapshot(state.owner, [ghost], readGhostRecommendationEntries(), [])
        .sources[0].items,
    ).toEqual([]);
    state.owner = 'owner-b';
    expect(readGhostRecommendationEntries()).toEqual([]);
    state.owner = 'owner-a';
    expect(readGhostRecommendationEntries()[0].items).toEqual([]);
    consumeGhostRecommendationPriority('example');
    expect(
      buildGhostRecommendationSnapshot(state.owner, [ghost], readGhostRecommendationEntries(), [])
        .newlyInstalledId,
    ).toBeNull();
    forgetGhostRecommendations('example');
    expect(readGhostRecommendationEntries()).toEqual([]);
  });
  it('accepts namespaced instance ids used by the pipe binding', () => {
    expect(replaceGhostRecommendations('_ns__xd__helper', [item])).toEqual({ ok: true });
    expect(readGhostRecommendationEntries()[0].id).toBe('_ns__xd__helper');
  });
  it('keeps same-name root and organization recommendations and history separate', () => {
    const root = { ...ghost, manifest: { ...ghost.manifest, id: 'helper', name: 'Root' }, dir: '/ghosts/helper', namespace: null };
    const org = { ...ghost, manifest: { ...ghost.manifest, id: 'helper', name: 'Org' }, dir: '/ghosts/_ns/acme/helper', namespace: 'acme' };
    replaceGhostRecommendations('helper', [{ ...item, id: 'root' }]);
    replaceGhostRecommendations('_ns__acme__helper', [{ ...item, id: 'org' }]);
    markGhostRecommendationInstalled('_ns__acme__helper');
    const snapshot = buildGhostRecommendationSnapshot('owner-a', [root, org], readGhostRecommendationEntries(), ['_ns__acme__helper']);
    expect(snapshot.sources.map((source) => [source.ghostId, source.items?.[0]?.id])).toEqual([
      ['helper', 'root'], ['_ns__acme__helper', 'org'],
    ]);
    expect(snapshot.recentIds).toEqual(['_ns__acme__helper']);
    expect(snapshot.newlyInstalledId).toBe('_ns__acme__helper');
  });
  it('rejects invalid replacement without losing previous tasks', () => {
    replaceGhostRecommendations('example', [item]);
    expect(replaceGhostRecommendations('example', [{ ...item, pluginId: 'other' }]).ok).toBe(false);
    expect(readGhostRecommendationEntries()[0].items).toEqual([item]);
  });
  it('keeps no-field old plugins and uses only currently installed identities', () => {
    expect(
      buildGhostRecommendationSnapshot('a', [ghost], [], ['gone', 'example']).recentIds,
    ).toEqual(['example']);
    expect(
      buildGhostRecommendationSnapshot('a', [], [{ id: 'gone', installedAt: 1 }], [])
        .newlyInstalledId,
    ).toBeNull();
    const old = {
      schemaVersion: 2,
      id: 'old',
      name: 'Old',
      version: '1',
      entry: 'main.js',
      slots: [],
    };
    expect(validateGhostManifest(old).ok).toBe(true);
    const result = validateGhostManifest({ ...old, recommendations: [item] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.manifest).not.toHaveProperty('recommendations');
  });
  it.each(['legacy metadata', { custom: true }, [{ ...item, priority: 99 }]])(
    'preserves opaque v3 metadata without publishing invalid recommendations: %j',
    (recommendations) => {
      const parsed = validateGhostManifest({
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
        id: 'example',
        name: 'Example',
        version: '1',
        entry: 'main.js',
        recommendations,
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(parsed.manifest.recommendations).toEqual(recommendations);
      const installed = { ...ghost, manifest: parsed.manifest };
      expect(
        buildGhostRecommendationSnapshot('a', [installed], [], []).sources[0].items,
      ).toBeUndefined();
      expect(
        buildGhostRecommendationSnapshot('a', [installed], [{ id: 'example', items: [item] }], [])
          .sources[0].items,
      ).toEqual([item]);
      expect(
        buildGhostRecommendationSnapshot('a', [installed], [{ id: 'example', items: [] }], [])
          .sources[0].items,
      ).toEqual([]);
    },
  );
});

it('retains addition chronology when priority is consumed or an install is recorded again', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  recordGhostAdded('example');
  markGhostRecommendationInstalled('example');
  consumeGhostRecommendationPriority('example');
  expect(readGhostRecommendationEntries()[0].addedAt).toBe(1000);
  vi.mocked(Date.now).mockReturnValue(2000);
  recordGhostAdded('example');
  expect(readGhostRecommendationEntries()[0].addedAt).toBe(1000);
  forgetGhostRecommendations('example');
  recordGhostAdded('example');
  expect(readGhostRecommendationEntries()[0].addedAt).toBe(2000);
  vi.restoreAllMocks();
});
it('preserves an existing real install timestamp without fabricating legacy chronology', () => {
  const file = path.join(state.root, 'owner-a', 'ghost-recommendations.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ entries: [{ id: 'example', installedAt: 1234 }, { id: 'older' }] }));
  consumeGhostRecommendationPriority('example');
  expect(readGhostRecommendationEntries().find(item => item.id === 'example')?.addedAt).toBe(1234);
  expect(readGhostRecommendationEntries().find(item => item.id === 'older')?.addedAt).toBeUndefined();
});

it('tracks update timestamps without overwriting addedAt and projects the latest timestamp in snapshots', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  recordGhostAdded('example');
  vi.mocked(Date.now).mockReturnValue(3000);
  recordGhostUpdated('example');
  const entry = readGhostRecommendationEntries().find(item => item.id === 'example');
  expect(entry).toEqual({ id: 'example', addedAt: 1000, updatedAt: 3000 });
  const withoutMarket = buildGhostRecommendationSnapshot(
    'owner-a',
    [ghost],
    readGhostRecommendationEntries(),
    [],
  );
  expect(withoutMarket.sources[0].updatedAt).toBe(3000);
  const withNewerMarket = buildGhostRecommendationSnapshot(
    'owner-a',
    [ghost],
    readGhostRecommendationEntries(),
    [],
    new Map([['example', 5000]]),
  );
  expect(withNewerMarket.sources[0].updatedAt).toBe(5000);
  const activity = readGhostActivityTimestampsById([ghost]);
  expect(activity.get('example')).toEqual({ installedAt: 1000, updatedAt: 3000 });
  vi.restoreAllMocks();
});
