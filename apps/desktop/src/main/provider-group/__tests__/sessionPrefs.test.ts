import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ directory: '', owner: 'owner-a' }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => scope.owner,
  ownerScopedUserDataPath: (file: string) => join(scope.directory, `${scope.owner}-${file}`),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

import {
  readProviderGroupAutoRebalance, readProviderGroupRebalanceDisabled,
  writeProviderGroupAutoRebalance, writeProviderGroupRebalanceEnabled,
} from '../sessionPrefs';

afterEach(() => rmSync(scope.directory, { recursive: true, force: true }));

it('preserves legacy automatic choices and persists an owner-scoped opt-out that can be reset', async () => {
  scope.directory = mkdtempSync(join(tmpdir(), 'cindy-rebalance-prefs-'));
  scope.owner = 'owner-a';
  const file = join(scope.directory, 'owner-a-provider-group-session-prefs.json');
  writeFileSync(file, JSON.stringify({ autoRebalance: { s1: 1 } }));
  expect(readProviderGroupAutoRebalance('s1')).toBe(true);
  expect(readProviderGroupRebalanceDisabled('s1')).toBe(false);
  await writeProviderGroupRebalanceEnabled('s1', false, 2);
  await writeProviderGroupAutoRebalance('s2', 3);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    autoRebalance: { s1: 1, s2: 3 }, disabledRebalance: { s1: 2 },
  });
  scope.owner = 'owner-b';
  expect(readProviderGroupRebalanceDisabled('s1')).toBe(false);
  scope.owner = 'owner-a';
  expect(readProviderGroupRebalanceDisabled('s1')).toBe(true);
  expect(readProviderGroupRebalanceDisabled('s2')).toBe(false);
  await writeProviderGroupRebalanceEnabled('s1', true);
  expect(readProviderGroupRebalanceDisabled('s1')).toBe(false);
  expect(readProviderGroupAutoRebalance('s1')).toBe(true);
});
