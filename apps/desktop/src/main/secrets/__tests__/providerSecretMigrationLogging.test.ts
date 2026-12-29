import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '', warn: vi.fn() }));
const OWNER_ID = 'owner-5f0c2d3e';
const CONNECTION_ID = '7b9e4f10-3c62-4d8a-a5f7-1e0d9c8b7a65';

vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: state.warn, error: vi.fn() }),
}));
vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: OWNER_ID, generation: 0 }),
  isAppSessionBoundaryPending: () => false,
  dataOwnerStorageKey: (ownerId: string) => ownerId,
  LOCAL_DATA_OWNER_ID: 'local-v1',
}));
vi.mock('../../ownerNamespaceMigration', () => ({ hasLegacyOwnerNamespaceClaim: () => true }));

import { ghostSecretStorageKey } from '../../../shared/providerSecrets';
import { createProviderSecretStore } from '../providerSecretStore';

beforeEach(() => { state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-migration-')); });
afterEach(() => { fs.rmSync(state.userData, { recursive: true, force: true }); });

it('legacy credential migration logs the stage and code only', () => {
  const directory = path.join(state.userData, 'safe-storage');
  const key = ghostSecretStorageKey('demo', `gitlab-token-${CONNECTION_ID}`);
  fs.mkdirSync(path.join(directory, `${key}.enc`), { recursive: true });
  fs.writeFileSync(path.join(directory, `owner_${OWNER_ID}_${key}.enc`), '');

  expect(createProviderSecretStore().reconcileOwner(OWNER_ID)).toEqual({ cleared: false });

  expect(state.warn.mock.calls).toEqual([
    ['legacy provider secret migration failed', { stage: 'legacy-migration', code: expect.stringMatching(/^(EPERM|EISDIR|EACCES)$/) }],
  ]);
});
