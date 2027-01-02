import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost.js';
import { GHOST_SAVED_CREDENTIAL_MARKER, ghostSavedCredentialReferenceKey } from '../../../shared/pluginAccountReuse.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { ghostSecretStorageKey } from '../../../shared/providerSecrets.js';
import { createGhostSecretStore, type GhostSecretStorageIo } from '../../secrets/ghostSecretStoreCore.js';
import * as atlassian from '../atlassianAccountsMigration.js';
import { GhostConnectionManager } from '../ghostConnections.js';
import { GhostOauthAccountManager } from '../ghostOauthAccounts.js';
import { GhostSavedCredentialManager } from '../ghostSavedCredentials.js';
import * as github from '../githubAccountsMigration.js';
import * as gitlab from '../gitlabAccountsMigration.js';
import { handleGhostConnectionsRequest } from '../runtime/ghostConnectionsEndpoint.js';
import { handleGhostSecretsRequest } from '../runtime/ghostSecretsEndpoint.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const GITHUB = github.CINDY_GITHUB_GHOST_ID;
const GITLAB = gitlab.CINDY_GITLAB_GHOST_ID;
const ATLASSIAN = atlassian.XD_ATLASSIAN_GHOST_ID;
const IDS = [GITHUB, GITLAB, ATLASSIAN] as const;
type PluginId = (typeof IDS)[number];

const ACCOUNT_KEYS: Record<PluginId, string> = {
  [GITHUB]: github.CINDY_GITHUB_SECRET_KEY,
  [GITLAB]: `${gitlab.CINDY_GITLAB_CONNECTION_KEY}-connections`,
  [ATLASSIAN]: `${atlassian.XD_ATLASSIAN_SECRET_KEY}-accounts`,
};
const LEGACY_TOKEN_FILES: Record<PluginId, string> = {
  [GITHUB]: github.LEGACY_GITHUB_TOKEN_FILE,
  [GITLAB]: gitlab.LEGACY_GITLAB_TOKEN_FILE,
  [ATLASSIAN]: atlassian.LEGACY_JIRA_RT_FILE,
};

const loadActivation = createGhostProductionCallbacks<{ activateGhostsAndMigrateLegacyAccounts: () => string }>({
  variables: ['activateGhostsAndMigrateLegacyAccounts'],
});

function installedPlugin(id: PluginId): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js',
      network: {
        hosts: ['api.example.test'],
        secrets: id === ATLASSIAN ? [{
          key: atlassian.XD_ATLASSIAN_SECRET_KEY, label: 'Account', source: 'oauth',
          inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] },
          oauth: { authorizeUrl: 'https://auth.example.test/authorize', tokenUrl: 'https://auth.example.test/token',
            clientId: 'fake-client', scopes: [], tokenBroker: 'jira', redirectPort: 53682 },
        }] : [],
      },
    },
    dir: '/plugins/' + id, enabled: true, namespace: null,
    approval: { state: 'approved', revision: 'legacy' },
  };
}

function createHarness() {
  const records = new Map<string, string>();
  let owner = 'owner-a';
  let legacyUnreadable = false;
  let rejectWrite: (key: string) => boolean = () => false;
  const scoped = (key: string) => `${owner}:${key}`;
  const io: GhostSecretStorageIo = {
    isAvailable: () => true,
    read: key => records.get(scoped(key)) ?? null,
    readStrict: key => records.get(scoped(key)) ?? null,
    saved: key => records.has(scoped(key)),
    write: (key, value) => {
      if (rejectWrite(key)) return false;
      records.set(scoped(key), value);
      return true;
    },
    remove: key => { records.delete(scoped(key)); return { success: true }; },
    list: () => [...records.keys()].filter(key => key.startsWith(scoped(''))).map(key => key.slice(scoped('').length)),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const store = createGhostSecretStore(io, { warn: vi.fn() });
  const vault = { read: store.readGhostSecret, readStrict: store.readGhostSecretStrict, store: store.storeGhostSecret,
    remove: store.removeGhostSecret, readTail: store.readGhostSecretTail };
  const connections = new GhostConnectionManager({ vault });
  const oauth = new GhostOauthAccountManager({ vault, fetchImpl: vi.fn(), openExternal: vi.fn() });
  const saved = new GhostSavedCredentialManager({ vault, connections, connectionSources: () => [], connectionSource: () => null,
    captureTarget: id => id, withMutationLock: async (_id, task) => task() });
  const ghosts = IDS.map(installedPlugin);
  const readLegacyEncryptedSecret = vi.fn((file: string) => legacyUnreadable
    ? { status: 'retryable-failure' } : { status: 'available', value: 'fake-legacy-' + path.basename(file) });
  const { activateGhostsAndMigrateLegacyAccounts: startApp } = loadActivation({
    ...github, ...gitlab, ...atlassian, ...store, path, log, readLegacyEncryptedSecret,
    fs: { existsSync: () => true },
    readLegacyJson: (_file: string, parse: (raw: unknown) => unknown) => ({ status: 'available',
      value: parse({ host: 'github.com', baseUrl: 'https://gitlab.example.test', username: 'dev', email: 'dev@example.test' }) }),
    manager: { list: () => ghosts, reconcilePendingRootNamespaces: async () => {},
      readApprovedInstallReceipt: () => ({ legacyFirstPartyEligible: true }) },
    findGhostForPhysicalStoragePart: (id: string) => ghosts.find(ghost => installedGhostStoragePart(ghost) === id) ?? null,
    isCindyOfficialTrustInfo: () => false, reconcilePluginHarnesses: vi.fn(), spawnIfResident: vi.fn(),
    getActiveAppSession: () => ({ dataOwnerId: owner }), hasLegacyOwnerNamespaceClaim: () => true,
    getAppCapabilities: () => ({ canUseCindyAccountServices: true }), app: { getPath: () => '/fake-user-data' },
    getGhostConnectionManager: () => connections, getGhostSetupChangeBus: () => ({ emit: vi.fn() }),
  });

  const accountCount = (id: PluginId): number => {
    if (id === GITHUB) return store.readGhostSecret(GITHUB, github.CINDY_GITHUB_SECRET_KEY) === null ? 0 : 1;
    if (id === GITLAB) return connections.count(GITLAB, gitlab.CINDY_GITLAB_CONNECTION_KEY);
    return oauth.listAccounts(ATLASSIAN, atlassian.XD_ATLASSIAN_SECRET_KEY).length;
  };
  const removeInSettings = async (id: PluginId): Promise<number> => {
    const request = { method: 'DELETE', ghostId: id, readBodyText: async () => '' };
    if (id === GITHUB) {
      return (await handleGhostSecretsRequest({ ...request, pathname: `/secrets/${github.CINDY_GITHUB_SECRET_KEY}`,
        userSecretKeys: [github.CINDY_GITHUB_SECRET_KEY],
        vault: { saved: (target, key) => store.readGhostSecret(target, key) !== null, tail: store.readGhostSecretTail,
          store: store.storeGhostSecret, remove: (target, key) => store.removeGhostSecret(target, key, { strict: true }) },
      })).status;
    }
    if (id === GITLAB) {
      const key = gitlab.CINDY_GITLAB_CONNECTION_KEY;
      const [connection] = connections.list(GITLAB, key);
      return (await handleGhostConnectionsRequest({ ...request, pathname: `/connections/${key}/${connection!.id}`,
        decls: new Map([[key, { label: 'GitLab', maxConnections: 4 }]]), manager: connections, confirmAddHost: async () => true,
      })).status;
    }
    const [account] = oauth.listAccounts(ATLASSIAN, atlassian.XD_ATLASSIAN_SECRET_KEY);
    return oauth.disconnectAccount(ATLASSIAN, atlassian.XD_ATLASSIAN_SECRET_KEY, account!.id) ? 204 : 500;
  };
  const legacyReads = (id: PluginId) => readLegacyEncryptedSecret.mock.calls
    .filter(([file]) => path.basename(file) === LEGACY_TOKEN_FILES[id]).length;
  return { io, store, connections, saved, startApp, accountCount, removeInSettings, legacyReads,
    switchOwner: (next: string) => { owner = next; },
    setLegacyUnreadable: (value: boolean) => { legacyUnreadable = value; },
    rejectWrites: (predicate: (key: string) => boolean) => { rejectWrite = predicate; },
    dropMarkers: () => { for (const key of io.list()) if (key.startsWith('ghost_alias_migration_')) io.remove(key); },
  };
}

const isAccountData = (key: string) => key.startsWith('ghost_secret_');

describe.each(IDS)('legacy account handling for %s', id => {
  it('does not import the legacy account again after the user removes it', async () => {
    const h = createHarness();
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(1);
    expect(await h.removeInSettings(id)).toBe(204);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(0);
  });

  it('does not import the legacy account again after an uninstall clears plugin credentials', () => {
    const h = createHarness();
    h.startApp();
    h.store.removeGhostSecrets(id, { requireRemoved: true });
    expect(h.accountCount(id)).toBe(0);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(0);
  });

  it('records accounts imported by an earlier version on the first start', () => {
    const h = createHarness();
    h.startApp();
    h.dropMarkers();
    const reads = h.legacyReads(id);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(1);
    expect(h.legacyReads(id)).toBe(reads);
    for (const key of h.io.list()) if (isAccountData(key)) h.io.remove(key);
    h.startApp();
    expect(h.accountCount(id)).toBe(0);
  });

  it('records the removal even when no start has recorded the account yet', async () => {
    const h = createHarness();
    h.startApp();
    h.dropMarkers();
    expect(await h.removeInSettings(id)).toBe(204);
    h.startApp();
    expect(h.accountCount(id)).toBe(0);
  });

  it('keeps a failed legacy read pending and imports on the next start', () => {
    const h = createHarness();
    h.setLegacyUnreadable(true);
    expect(h.startApp()).toBe('retry-pending');
    expect(h.accountCount(id)).toBe(0);
    h.setLegacyUnreadable(false);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(1);
  });

  it.each(['credential', 'account list'])('keeps a failed %s write pending and imports on the next start', stage => {
    const h = createHarness();
    const accountKey = ghostSecretStorageKey(id, ACCOUNT_KEYS[id]);
    h.rejectWrites(key => stage === 'credential' ? isAccountData(key) : key === accountKey);
    expect(h.startApp()).toBe('retry-pending');
    expect(h.accountCount(id)).toBe(0);
    h.rejectWrites(() => false);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(1);
  });

  it('keeps the account and reports the removal as failed until the removal can be recorded', async () => {
    const h = createHarness();
    h.rejectWrites(key => !isAccountData(key));
    expect(h.startApp()).toBe('retry-pending');
    expect(h.accountCount(id)).toBe(1);
    expect(await h.removeInSettings(id)).toBe(500);
    expect(() => h.store.removeGhostSecrets(id, { requireRemoved: true })).toThrow();
    expect(h.accountCount(id)).toBe(1);
    h.rejectWrites(() => false);
    expect(await h.removeInSettings(id)).toBe(204);
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(id)).toBe(0);
  });

  it('keeps the record separate for each account', async () => {
    const h = createHarness();
    h.startApp();
    await h.removeInSettings(id);
    h.switchOwner('owner-b');
    h.startApp();
    expect(h.accountCount(id)).toBe(1);
    h.switchOwner('owner-a');
    h.startApp();
    expect(h.accountCount(id)).toBe(0);
  });
});

describe('legacy account handling for individual removal paths', () => {
  it('does not restore a GitLab connection removed before the record existed', async () => {
    const h = createHarness();
    h.startApp();
    await h.removeInSettings(GITLAB);
    h.dropMarkers();
    expect(h.startApp()).toBe('completed');
    expect(h.accountCount(GITLAB)).toBe(0);
  });

  it('records a reused GitHub credential when it is disconnected', () => {
    const h = createHarness();
    const key = github.CINDY_GITHUB_SECRET_KEY;
    h.store.storeGhostSecret(GITHUB, key, GHOST_SAVED_CREDENTIAL_MARKER);
    h.store.storeGhostSecret(GITHUB, ghostSavedCredentialReferenceKey(key),
      JSON.stringify({ kind: 'secret', instanceKey: 'other-plugin', secretKey: 'token', accountId: 'saved' }));
    expect(h.saved.disconnect(GITHUB, key, 'saved')).toEqual({ ok: true });
    h.startApp();
    expect(h.accountCount(GITHUB)).toBe(0);
  });

  it('does not import into the original instance after its credentials move to an archive', () => {
    const h = createHarness();
    h.startApp();
    h.dropMarkers();
    const restore = h.store.migrateGhostSecrets(GITHUB, 'archived-github');
    h.startApp();
    expect(h.accountCount(GITHUB)).toBe(0);
    restore();
    expect(h.accountCount(GITHUB)).toBe(1);
  });

  it('does not write a record for plugins without a legacy account', () => {
    const h = createHarness();
    h.store.storeGhostSecret('demo', 'token', 'fake-token');
    h.store.removeGhostSecret('demo', 'token', { strict: true });
    h.store.storeGhostSecret('demo', 'token', 'fake-token');
    h.store.removeGhostSecrets('demo', { requireRemoved: true });
    expect(h.io.list()).toEqual([]);
  });
});
