import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterAll, expect, it, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-writer-recovery-'));
fs.mkdirSync(path.join(tmpDir, 'owner-test'));

vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({ disableShareAvailability: vi.fn() }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => path.join(tmpDir, 'owner-test', name),
  getActiveAppSession: () => ({ dataOwnerId: 'owner-test' }),
  activeOwnerScopeKey: () => 'owner-test',
  isAppSessionBoundaryPending: () => false,
}));

const store = await import('../store.js');
const lockFile = () => path.join(tmpDir, 'owner-test', 'subscription-dispatch.lock');

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

it('takes over a fresh writer lock left by a process that has exited', async () => {
  fs.writeFileSync(lockFile(), JSON.stringify({
    pid: 2_147_000_000,
    startedAt: Date.now(),
    nonce: randomUUID(),
    processStartIdentity: 'start-ms:1',
    state: 'held',
  }));
  const written = await store.writeProviderGroup('stale-lock', { members: [{ kind: 'local' }] });
  expect(written?.members.map(member => member.kind)).toEqual(['local']);
  expect(fs.existsSync(lockFile())).toBe(false);
}, 30_000);
