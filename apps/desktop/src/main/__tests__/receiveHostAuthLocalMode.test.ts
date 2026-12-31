import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { userDataState, rendererBroadcasts } = vi.hoisted(() => ({
  userDataState: { dir: '' },
  rendererBroadcasts: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return userDataState.dir;
      return os.tmpdir();
    }),
    isPackaged: false,
    getVersion: vi.fn(() => '0.0.0-test'),
    getLocale: vi.fn(() => 'en-US'),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            rendererBroadcasts.push({ channel, payload });
          },
        },
      },
    ]),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn((s: string) => Buffer.from(s, 'utf8')),
    decryptString: vi.fn((b: Buffer) => b.toString('utf8')),
  },
  shell: { openExternal: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  net: { fetch: vi.fn() },
}));

vi.mock('node-machine-id', () => ({
  machineIdSync: vi.fn(() => 'local-mode-test-machine-id'),
}));

import {
  getActiveAppSession,
  LOCAL_DATA_OWNER_ID,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import {
  getAuthState,
  getSignedInAccountDevice,
  onAuthStateChange,
  receiveHostAuthState,
  resolveDelegatedHostOwnerId,
  setAuthRefreshOverride,
  type AuthState,
} from '../authManager.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { configureUserDataDir } from '../userDataPath.js';
import { projectHostAuthState } from '../../../../host/src/auth-state.js';

function makeLocalHostAuthState(overrides: Partial<AuthState> = {}): AuthState {
  return {
    user: null,
    mode: 'local',
    dataOwnerId: LOCAL_DATA_OWNER_ID,
    ownerGeneration: 1,
    canEnterApp: true,
    isAuthenticated: false,
    isCanary: false,
    deviceId: 'host-device-1',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
    ...overrides,
  };
}

function makeCloudHostAuthState(userId: string, ownerGeneration = 2): AuthState {
  return {
    user: {
      id: userId,
      name: 'Cloud User',
      avatar: null,
      email: 'cloud@example.test',
      defaultModel: 'claude-sonnet-4-6',
      defaultEffort: 'medium',
      membershipKind: 'personal',
      membershipRole: 'owner',
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgLogoUrl: null,
      passportId: 'passport-1',
    },
    mode: 'cloud',
    dataOwnerId: userId,
    ownerGeneration,
    canEnterApp: true,
    isAuthenticated: true,
    isCanary: false,
    deviceId: 'host-device-1',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
  };
}

function makeSignedOutHostAuthState(ownerGeneration = 3): AuthState {
  return {
    user: null,
    mode: 'signed-out',
    dataOwnerId: null,
    ownerGeneration,
    canEnterApp: false,
    isAuthenticated: false,
    isCanary: false,
    deviceId: 'host-device-1',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
  };
}

describe('receiveHostAuthState local mode support', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-desktop-local-host-auth-'));
    userDataState.dir = tmpDir;
    configureUserDataDir(tmpDir);
    rendererBroadcasts.length = 0;
  });

  afterEach(() => {
    setAuthRefreshOverride(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('knows the account and computer that Host is signed in to, as remote unlock needs', () => {
    const announce = (id: string | null, change: Partial<Parameters<typeof projectHostAuthState>[0]> = {}) => {
      const state = projectHostAuthState({
        account: { authenticated: id !== null, realm: 'cn' },
        accountUser: id ? makeCloudHostAuthState(id).user : null,
        owner: id, mode: id ? 'cloud' : 'signed-out', generation: 2, deviceId: 'host-device-1', ...change,
      }) as AuthState;
      receiveHostAuthState(state);
      return state;
    };
    setAuthRefreshOverride(async () => makeSignedOutHostAuthState());
    expect(getSignedInAccountDevice()).toBeNull();
    const signedIn = announce('account-a');
    expect(getSignedInAccountDevice()).toEqual({ realm: 'cn', membership: 'account-a', authDevice: 'host-device-1' });
    receiveHostAuthState({ ...signedIn, ownerBoundaryPending: true });
    expect(getSignedInAccountDevice()).toBeNull();
    announce('account-b', { account: { authenticated: true, realm: 'global' } });
    expect(getSignedInAccountDevice()).toEqual({ realm: 'global', membership: 'account-b', authDevice: 'host-device-1' });
    announce('account-b', { deviceId: null });
    expect(getSignedInAccountDevice()).toBeNull();
    announce(null);
    expect(getSignedInAccountDevice()).toBeNull();
  });

  it('commits local mode and keeps desktop-side ownerScopedUserDataPath readable when Host broadcasts local-v1', () => {
    const localOwnerFile = ownerScopedPath(tmpDir, LOCAL_DATA_OWNER_ID, 'project-order.json');
    fs.mkdirSync(path.dirname(localOwnerFile), { recursive: true });
    fs.writeFileSync(localOwnerFile, JSON.stringify({ order: ['proj-local-1'] }), 'utf8');

    const localState = makeLocalHostAuthState();
    setAuthRefreshOverride(async () => localState);
    const listener = vi.fn();
    const unsubscribe = onAuthStateChange(listener);
    try {
      receiveHostAuthState(localState);

      expect(resolveDelegatedHostOwnerId(localState)).toBe(LOCAL_DATA_OWNER_ID);
      expect(getActiveAppSession()).toMatchObject({
        mode: 'local',
        dataOwnerId: LOCAL_DATA_OWNER_ID,
      });
      expect(getAuthState()).toMatchObject({
        mode: 'local',
        dataOwnerId: LOCAL_DATA_OWNER_ID,
        canEnterApp: true,
        isAuthenticated: false,
      });
      expect(ownerScopedUserDataPath('project-order.json')).toBe(localOwnerFile);
      expect(JSON.parse(fs.readFileSync(ownerScopedUserDataPath('project-order.json'), 'utf8'))).toEqual({
        order: ['proj-local-1'],
      });
      expect(listener).toHaveBeenCalledTimes(1);

      receiveHostAuthState(makeLocalHostAuthState({ ownerGeneration: 1 }));
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('transitions cleanly across local, cloud, and signed-out Host states', () => {
    const localState = makeLocalHostAuthState({ ownerGeneration: 1 });
    const cloudState = makeCloudHostAuthState('cloud-owner-1', 2);
    const signedOutState = makeSignedOutHostAuthState(3);
    setAuthRefreshOverride(async () => localState);
    const listener = vi.fn();
    const unsubscribe = onAuthStateChange(listener);
    try {
      receiveHostAuthState(localState);
      expect(getActiveAppSession()).toMatchObject({ mode: 'local', dataOwnerId: LOCAL_DATA_OWNER_ID });
      expect(listener).toHaveBeenCalledTimes(1);

      receiveHostAuthState(cloudState);
      expect(getActiveAppSession()).toMatchObject({ mode: 'cloud', dataOwnerId: 'cloud-owner-1' });
      expect(ownerScopedUserDataPath('project-order.json')).toBe(
        ownerScopedPath(tmpDir, 'cloud-owner-1', 'project-order.json'),
      );
      expect(listener).toHaveBeenCalledTimes(2);

      receiveHostAuthState(makeLocalHostAuthState({ ownerGeneration: 4 }));
      expect(getActiveAppSession()).toMatchObject({ mode: 'local', dataOwnerId: LOCAL_DATA_OWNER_ID });
      expect(listener).toHaveBeenCalledTimes(3);

      receiveHostAuthState(signedOutState);
      expect(getActiveAppSession()).toMatchObject({ mode: 'signed-out', dataOwnerId: null });
      expect(listener).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });

  it('falls back to signed-out when local payload has mismatched owner or canEnterApp=false', () => {
    setAuthRefreshOverride(async () => makeSignedOutHostAuthState());

    receiveHostAuthState(makeLocalHostAuthState({ dataOwnerId: 'not-local' }));
    expect(getActiveAppSession()).toMatchObject({ mode: 'signed-out', dataOwnerId: null });

    receiveHostAuthState(makeLocalHostAuthState({ canEnterApp: false }));
    expect(getActiveAppSession()).toMatchObject({ mode: 'signed-out', dataOwnerId: null });
  });
});
