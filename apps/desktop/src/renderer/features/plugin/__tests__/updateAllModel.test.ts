import { describe, expect, it } from 'vitest';

import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import {
  batchSummary,
  buildUpdateAllRows,
  ignoredRoundStorageKey,
  isBatchFinished,
  isBatchSettled,
  updateRoundKey,
  updateRow,
} from '../lib/updateAllModel';

function marketItem(overrides: Partial<PluginMarketItem>): PluginMarketItem {
  return {
    pluginId: 'release-a',
    ghostId: 'ghost-a',
    name: 'Ghost A',
    description: '',
    author: null,
    scope: 'public',
    organizationId: null,
    defaultInstall: false,
    releaseId: 'release-1',
    version: '1.1.0',
    publishedAt: '2026-08-01T00:00:00.000Z',
    icon: null,
    installState: 'update-available',
    enabled: true,
    sourceType: 'server',
    sourceMarketName: null,
    ...overrides,
  };
}

describe('buildUpdateAllRows', () => {
  it('leaves prepared updates with the automatic installer', () => {
    const items = [
      marketItem({ pendingUpdateVersion: '1.1.0' }),
      marketItem({ pluginId: 'scheduled', updateScheduled: true }),
    ];
    expect(buildUpdateAllRows(items, new Map())).toEqual([]);
    expect(updateRoundKey(items)).toBe(updateRoundKey([]));
  });

  it('extracts only update-available items and keeps snapshot order', () => {
    const rows = buildUpdateAllRows(
      [
        marketItem({ pluginId: 'p1', ghostId: 'g1', version: '2.0.0' }),
        marketItem({ pluginId: 'p2', ghostId: 'g2', installState: 'installed' }),
        marketItem({ pluginId: 'p3', ghostId: 'g3', installState: 'not-installed' }),
        marketItem({ pluginId: 'p4', ghostId: 'g4', version: '0.2.0' }),
      ],
      new Map([
        ['p1', '1.0.0'],
        ['p4', '0.1.0'],
      ]),
    );

    expect(rows.map((row) => row.pluginId)).toEqual(['p1', 'p4']);
    expect(rows[0]).toMatchObject({
      ghostId: 'g1',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      status: 'pending',
    });
    expect(rows[0]).not.toHaveProperty('namespace');
    const namespaced = buildUpdateAllRows(
      [marketItem({ pluginId: 'org-helper', ghostId: 'helper', namespace: 'xd' })],
      new Map([['org-helper', '1.0.0']]),
    );
    expect(namespaced[0]).toMatchObject({ ghostId: 'helper', namespace: 'xd' });
  });
});

describe('batch transitions', () => {
  const rows = buildUpdateAllRows(
    [
      marketItem({ pluginId: 'p1', ghostId: 'g1' }),
      marketItem({ pluginId: 'p2', ghostId: 'g2' }),
    ],
    new Map(),
  );

  it('updates a single row immutably', () => {
    const next = updateRow(rows, 'p1', { status: 'done' });
    expect(next[0].status).toBe('done');
    expect(rows[0].status).toBe('pending');
    expect(next[1].status).toBe('pending');
  });

  it('finishes only after every row reaches a terminal state', () => {
    let next = updateRow(rows, 'p1', { status: 'done' });
    next = updateRow(next, 'p2', { status: 'installing' });
    expect(isBatchSettled(next)).toBe(false);
    expect(isBatchFinished(next)).toBe(false);

    next = updateRow(next, 'p2', { status: 'skipped' });
    expect(isBatchSettled(next)).toBe(true);
    expect(isBatchFinished(next)).toBe(true);
    expect(batchSummary(next)).toEqual({ done: 1, skipped: 1, failed: 0 });
  });
});

describe('updateRoundKey', () => {
  it('is stable across ordering and changes when any target version changes', () => {
    const a = [
      marketItem({ pluginId: 'p1', ghostId: 'g1', version: '1.1.0' }),
      marketItem({ pluginId: 'p2', ghostId: 'g2', version: '2.0.0' }),
    ];
    const b = [a[1], a[0]];
    expect(updateRoundKey(a)).toBe(updateRoundKey(b));
    const c = [a[0], marketItem({ pluginId: 'p2', ghostId: 'g2', version: '2.0.1' })];
    expect(updateRoundKey(c)).not.toBe(updateRoundKey(a));
    expect(
      updateRoundKey([...a, marketItem({ ghostId: 'g9', installState: 'installed' })]),
    ).toBe(updateRoundKey(a));
    const sameGhost = [
      marketItem({ pluginId: 'public-helper', ghostId: 'helper', version: '1.1.0' }),
      marketItem({ pluginId: 'org-helper', ghostId: 'helper', version: '1.1.0' }),
    ];
    expect(updateRoundKey(sameGhost)).toContain('public-helper');
    expect(updateRoundKey(sameGhost)).toContain('org-helper');
  });

  it('keeps the saved market-only key and adds GitHub Release updates to the round', () => {
    const market = [marketItem({ pluginId: 'p1', ghostId: 'g1', version: '1.1.0' })];
    expect(updateRoundKey(market, [])).toBe('p1@1.1.0');
    const zcode = { instanceId: 'local~zcode', version: '0.1.1' };
    const withGithub = updateRoundKey(market, [zcode]);
    expect(withGithub).not.toBe('p1@1.1.0');
    expect(updateRoundKey(market, [{ ...zcode, version: '0.1.2' }])).not.toBe(withGithub);
  });
});

describe('ignoredRoundStorageKey', () => {
  it('isolates the ignore state per data owner and mode', () => {
    const cloudA = ignoredRoundStorageKey('cloud', 'owner-a');
    const cloudB = ignoredRoundStorageKey('cloud', 'owner-b');
    const local = ignoredRoundStorageKey('local', null);

    expect(new Set([cloudA, cloudB, local]).size).toBe(3);
    expect(ignoredRoundStorageKey('cloud', 'owner-a')).toBe(cloudA);
    expect(local).toContain('anonymous');
  });
});
