import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import { readPluginEngineBinding, writePluginEngineBindings } from '../store.js';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner',
  ownerScopedUserDataPath: (name: string) => join(fixture.root, name),
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { info() {}, warn() {}, child() { return this; } },
}));

afterEach(() => {
  if (fixture.root) rmSync(fixture.root, { recursive: true, force: true });
  fixture.root = '';
});

it('checks the latest binding under the file lock before publishing any inferred resume keys', async () => {
  fixture.root = mkdtempSync(join(tmpdir(), 'resume-binding-'));
  const engine = 'sample:demo';
  const via = 'acp-plugin:' + engine;
  const file = join(fixture.root, 'plugin-engine-accounts.json');
  const accountId = 'cindy-aaaaaaaaaaaa-00000000-0000-4000-8000-00000000000a';
  const payload = JSON.stringify({ bindings: { [engine + '|task:example']: { accountId, via } } });
  expect(readPluginEngineBinding(engine, 'task:example')).toBeUndefined();
  let pending: Promise<void> | undefined;
  await withCrossProcessLock(file + '.lock', { label: 'test-profile-switch' }, async ({ held }) => {
    expect(held).toBe(true);
    const write = writePluginEngineBindings(engine, ['native:old', 'task:example'], 'default', via, { inferredDefault: true });
    pending = expect(write).rejects.toThrow('The task subscription account changed');
    writeFileSync(file, payload);
  });
  await pending;
  expect(readFileSync(file, 'utf8')).toBe(payload);
  expect(readPluginEngineBinding(engine, 'task:example')).toEqual({ accountId, via });
  expect(readPluginEngineBinding(engine, 'native:old')).toBeUndefined();
});
