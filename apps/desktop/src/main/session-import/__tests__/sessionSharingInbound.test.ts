import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invalidateImportScan, resolveSourceSessions, scanImportSources } from '../scan';
import type { SourceSession } from '../types';
import { installImportRuntime } from '../sessionImportOwnership';
import * as desktopRuntime from '../sessionImportRuntime.desktop';

installImportRuntime(desktopRuntime);

const state = vi.hoisted(() => ({
  openaiInbound: 'import' as 'import' | 'off',
  anthropicInbound: 'import' as 'import' | 'off',
  antigravityInbound: 'import' as 'import' | 'off',
}));

const sample = (source: 'codex' | 'claude' | 'antigravity', id: string): SourceSession => ({
  source,
  sourceSessionId: id,
  title: `${source}-${id}`,
  cwd: '/projects/demo',
  createdAt: 1_750_000_000_000,
  updatedAt: 1_750_000_000_000,
  archived: false,
  sizeBytes: 128,
  ranByCindy: false,
  locator: id,
});

vi.mock('../sources/index.js', () => ({
  SOURCE_ADAPTERS: [
    { id: 'codex', label: 'Codex', list: () => ({ sessions: [sample('codex', 'c1')], internalCount: 0 }) },
    { id: 'claude', label: 'Claude', list: () => ({ sessions: [sample('claude', 'a1')], internalCount: 0 }) },
    { id: 'antigravity', label: 'Antigravity', list: () => ({ sessions: [sample('antigravity', 'g1')], internalCount: 0 }) },
  ],
}));

vi.mock('../../subscription-accounts/store.js', () => ({
  readSubscriptionSessionSharing: (provider: 'openai' | 'anthropic') => ({
    outbound: 'isolated',
    inbound: provider === 'openai' ? state.openaiInbound : state.anthropicInbound,
  }),
}));

vi.mock('../../plugin-engine-accounts/store.js', () => ({
  readPluginEnginePools: () => ({
    '_root__cindy-antigravity-acp:agy': {
      strategy: 'expiring',
      accounts: [],
      sessionSharing: { outbound: 'isolated', inbound: state.antigravityInbound },
    },
  }),
}));

vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientUserId: () => 'fixture',
  getCurrentDbClientSnapshot: () => null,
  getDbClient: () => ({
    query: async () => [],
  }),
}));

beforeEach(() => {
  state.openaiInbound = 'import';
  state.anthropicInbound = 'import';
  state.antigravityInbound = 'import';
  invalidateImportScan();
});

afterEach(() => {
  invalidateImportScan();
});

it('filters external sources when inbound session sharing is set to off and restores them when re-enabled', async () => {
  const all = await scanImportSources(true);
  expect(all.candidates.map((c) => c.source).sort()).toEqual(['antigravity', 'claude', 'codex']);

  state.openaiInbound = 'off';
  state.antigravityInbound = 'off';
  const filtered = await scanImportSources(false);
  expect(filtered.candidates.map((c) => c.source)).toEqual(['claude']);

  state.anthropicInbound = 'off';
  const none = await scanImportSources(false);
  expect(none.candidates).toEqual([]);

  state.openaiInbound = 'import';
  const restored = await scanImportSources(false);
  expect(restored.candidates.map((c) => c.source)).toEqual(['codex']);
});

it('keeps resolveSourceSessions with includeImported usable for legacy adoption when inbound discovery is off', async () => {
  state.openaiInbound = 'off';
  const discovery = await scanImportSources(true);
  expect(discovery.candidates.map((c) => c.source).sort()).toEqual(['antigravity', 'claude']);

  const filtered = await resolveSourceSessions(['codex:c1']);
  expect(filtered.has('codex:c1')).toBe(false);

  const adopted = await resolveSourceSessions(['codex:c1'], { includeImported: true });
  expect(adopted.get('codex:c1')?.sourceSessionId).toBe('c1');

  const stillFiltered = await scanImportSources(false);
  expect(stillFiltered.candidates.map((c) => c.source).sort()).toEqual(['antigravity', 'claude']);
});
