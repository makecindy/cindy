import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createGhostProductionCallbacks } from '../../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { loadGhostFirstPartyFactsLoader, type GhostFirstPartyFactsLoad } from '../../cindy-brain/ghostFirstPartyFacts.js';
import { authorizeGhostTokenBroker, isTrustedPublicMarketPackage } from '../../cindy-brain/ghostFirstPartyPrivilege.js';
import { loadConnectionAudienceResolver } from '../../cindy-brain/connectionAudienceResolver.js';
import {
  createDebugIdentityConfirmationStore,
  debugIdentityConfirmationFor,
  DEBUG_IDENTITY_CONFIRMATIONS_FILE,
} from '../../cindy-brain/debugIdentityConfirmations.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { createOrganizationPrefixStore } from '../../plugin-market/organizationPrefixStore.js';
import { installedMarketManifestIdentity } from '../../plugin-market/installedManifestIdentity.js';
import { readInstalledGhostManifestSnapshot } from '../../installedGhostManifest.js';
import {
  commitVolatileAppSession,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
  ownerScopedUserDataPath,
} from '../../appSessionState.js';
import { getAppCapabilities } from '../../appCapabilities.js';
import { configureAppDataDir } from '../../userDataPath.js';
import { createManagedSkills } from '../managedSkillsCore.js';
import { deliveryNamespaceFields, installedGhostStoragePart, parsePluginInstanceId } from '../../../shared/pluginIdentity.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../shared/ghost.js';
import type { User } from '../../../shared/authUser.js';
import { GhostManager } from '../../cindy-brain/GhostManager.js';
import { runGhostSnapshotWorkerRequest } from '../../cindy-brain/ghostSnapshotWorkerProcess.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';

vi.setConfig({ hookTimeout: 60_000 });

type Desktop = {
  loadGhostFirstPartyFactsForGhost(id: string, purpose: 'runtime'): GhostFirstPartyFactsLoad;
  isGhostTokenBrokerAuthorized(id: string, purpose: 'runtime', overrides?: undefined, brokerSlug?: string): boolean;
  resolveConnectionAudienceForGhost(id: string): unknown;
  listAvailableGhostsAsync(): Promise<InstalledGhost[]>;
};
type HostRuntime = {
  identity: {
    loadFirstPartyFacts(id: string, purpose: 'runtime'): GhostFirstPartyFactsLoad;
    isVerifiedPublicMarket(id: string): boolean;
    brokerAuthorized(id: string, brokerSlug?: string): boolean;
    connectionAudience(id: string): unknown;
  };
  listManagedSkills(): Promise<Array<{ claudeCommandName?: string; cindyOfficial: boolean; path?: string }>>;
  close(): Promise<void>;
};

const createDesktop = createGhostProductionCallbacks<Desktop>({
  functions: [
    'isGhostAvailableForActiveSession', 'availableGhosts', 'findGhostForInstanceId',
    'listInstalledGhostsAsync', 'listAvailableGhostsAsync', 'captureGhostMutationOwner', 'isSameAppSession',
    'getPluginMarketLedger', 'pluginMarketAuthorizationTargetFor',
    'getGhostFirstPartyFactsLoader', 'loadGhostFirstPartyFactsForGhost', 'isGhostTokenBrokerAuthorized',
    'readInstalledGhostManifestIdentity', 'getDebugIdentityConfirmationStore', 'getConnectionAudienceResolver',
    'resolveConnectionAudienceForGhost',
  ],
  variables: ['ghostOwnerScope'],
  initialize: 'let pluginMarketLedgerSingleton = null; let ghostFirstPartyFactsLoaderSingleton = null; let connectionAudienceResolverSingleton = null;',
});

const PLUGINS = {
  thirdParty: { id: 'skill-fixture', namespace: null },
  marketOfficial: { id: 'cindy-market-fixture', namespace: null, market: 'public' },
  slackOfficial: { id: 'slack', namespace: null, market: 'public' },
  accountOfficial: { id: 'cindy-account-fixture', namespace: null, market: 'public', account: true },
  organization: { id: 'skill-fixture', namespace: 'acme', market: 'organization', oidc: true },
  publicIdentity: { id: 'identity-fixture', namespace: null, market: 'public', oidc: true },
  adoptedPublicIdentity: { id: 'adopted-fixture', namespace: null, market: 'public', oidc: true, adopted: true },
  debugIdentity: { id: 'debug-fixture', namespace: 'local', forge: true, oidc: true },
} as const;

const PARITY_TIMEOUT_MS = 120_000;

const ORG_USER = { id: 'user_1', email: 'member@example.com', membershipKind: 'org', orgId: 'org_1', orgSlug: 'acme' } as User;
const PERSONAL_USER = { id: 'user_2', email: 'person@example.com', membershipKind: 'personal', orgId: null, orgSlug: null } as User;

describe('plugin identity and managed Skills: desktop production functions and the Node Host read the same', () => {
  const roots: string[] = [];
  afterAll(async () => { for (const root of roots) await fs.rm(root, { recursive: true, force: true }); });

  async function setup(mode: 'cloud' | 'local', user: User | null, options: { confirmDebug?: boolean } = {}) {
    const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-plugin-identity-')));
    roots.push(profile);
    const hostModule = (name: string) => import(/* @vite-ignore */ `../../../../../host/src/${name}`);
    const { configureHostOwner } = await hostModule('agent/claude-auth.mjs');
    const { createHostPluginRuntime } = await hostModule('plugins/runtime.ts');
    configureHostOwner({ userDataDir: profile, ownerId: `parity-${mode}` });
    if (mode === 'local') commitVolatileAppSession('local', null, true);
    configureAppDataDir(path.join(profile, 'app-data'));
    const owner = mode === 'local' ? LOCAL_DATA_OWNER_ID : `parity-${mode}`;
    const ownerRoot = path.join(profile, 'owners', dataOwnerStorageKey(owner));
    const manager = new GhostManager({
      getRootDir: () => path.join(ownerRoot, 'cindy-brain'),
      getStateDir: () => path.join(ownerRoot, 'ghost-install-state'),
      getOwnerContextKey: () => dataOwnerStorageKey(owner),
      getLocale: () => 'en',
      mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    });
    const ledger = new PluginMarketLedger(ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'));
    const parts: Record<string, string> = {};
    for (const [name, plugin] of Object.entries(PLUGINS)) {
      const zip = new JSZip();
      zip.file('ghost.json', JSON.stringify({ schemaVersion: 3, minCindyVersion: '0.1.61', id: plugin.id,
        name: `Fixture ${plugin.id}`, kind: 'chip', version: '1.0.0', entry: 'main.js',
        tools: [{ name: 'noop', description: 'fixture tool', parameters: { type: 'object' } }],
        ...('account' in plugin ? { network: { hosts: ['api.example.com'], secrets: [{ key: 'email', label: 'Email',
          source: 'login-email', inject: { header: 'X-User', format: '{value}' } }] } } : {}),
        ...('oidc' in plugin ? { network: { hosts: ['api.example.com'], secrets: [{ key: 'cindy_identity', label: 'Cindy identity',
          source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] } }] } } : {}),
        skill: { items: [{ dir: 'skills/demo', name: 'demo', description: `Skill of ${plugin.id}` }] } }));
      zip.file('main.js', '// fixture');
      zip.file('skills/demo/SKILL.md', `---\nname: demo\ndescription: Skill of ${plugin.id}\n---\n\nApproved body of ${plugin.id}\n`);
      const archive = path.join(profile, `${name}.cindy`);
      await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
      const result = await manager.install(archive, { namespace: plugin.namespace, uiCapabilityApproved: true,
        ...('forge' in plugin ? { installOrigin: 'agent-forge' as const } : {}) });
      if (!('ghost' in result)) throw new Error(JSON.stringify(result));
      const part = installedGhostStoragePart(result.ghost);
      parts[name] = part;
      if ('forge' in plugin && options.confirmDebug) {
        const snapshot = readInstalledGhostManifestSnapshot(result.ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
        const confirmation = debugIdentityConfirmationFor({
          approval: result.ghost.approval,
          packageSha256: manager.approvedInstallEvidence(part)?.packageSha256,
          rawManifestSha256: snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null,
          hosts: ['api.example.com'],
        });
        expect(confirmation).not.toBeNull();
        createDebugIdentityConfirmationStore(() => ownerScopedUserDataPath('plugin-identity', DEBUG_IDENTITY_CONFIRMATIONS_FILE))
          .record(part, confirmation!);
      }
      if (!('market' in plugin)) continue;
      const sha256 = manager.approvedInstallEvidence(part)?.packageSha256 ?? '';
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      const snapshot = readInstalledGhostManifestSnapshot(result.ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      expect(snapshot.ok).toBe(true);
      const rawManifestSha256 = snapshot.ok ? snapshot.snapshot.rawManifestSha256 : '';
      ledger.upsertInstallation({ pluginId: `c${String(Object.keys(parts).length).repeat(24)}`, ghostId: plugin.id,
        releaseId: 'release-1', version: '1.0.0', sha256,
        ...(plugin.market === 'organization'
          ? { scope: 'organization' as const, organizationId: ORG_USER.orgId, namespace: plugin.namespace }
          : { scope: 'public' as const, organizationId: null, namespace: null }),
        ...('adopted' in plugin ? { defaultInstall: true, organizationAdopted: true as const } : {}),
        source: 'market', installed: true, updatedAt: '2026-11-13T00:00:00.000Z', rawManifestSha256 });
    }
    const desktop = createDesktop({
      managerSingleton: manager, getGhostManager: () => manager,
      getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath,
      getAuthState: () => ({ isAuthenticated: user !== null, user }),
      PluginMarketLedger, loadGhostFirstPartyFactsLoader, authorizeGhostTokenBroker, createOrganizationPrefixStore,
      loadConnectionAudienceResolver, readInstalledGhostManifestSnapshot, installedMarketManifestIdentity,
      createDebugIdentityConfirmationStore, debugIdentityConfirmationFor, DEBUG_IDENTITY_CONFIRMATIONS_FILE,
      GHOST_INSTALL_MANIFEST_MAX_BYTES, deliveryNamespaceFields, parsePluginInstanceId,
      getGhostRuntime: () => ({ stop() {} }), log: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const secrets = new Map<string, string>();
    const host = await createHostPluginRuntime({ profileDir: profile, ownerId: owner, manager,
      credentials: { read: (key: string) => secrets.get(key) ?? null, write: (key: string, value: string) => { secrets.set(key, value); },
        remove: (key: string) => { secrets.delete(key); } },
      getLoginEmail: () => user?.email ?? null, getUser: () => user,
      appContext: () => ({ ok: false, error: 'unavailable' }), getSession: () => undefined,
      requestFileConfirmation: async () => false, publish() {},
      assets: { nodeWorker: path.join(profile, 'unused-node-worker.cjs'), libraryWorker: path.join(profile, 'unused-library-worker.mjs'),
        bridgeSource: '', executablePath: null, close: async () => {} } }) as HostRuntime;
    const desktopSkills = createManagedSkills({
      listAvailableGhosts: () => desktop.listAvailableGhostsAsync(),
      getGhostManager: () => manager,
      loadGhostFirstPartyFactsForGhost: (id, purpose) => desktop.loadGhostFirstPartyFactsForGhost(id, purpose as 'runtime'),
    });
    return { manager, parts, desktop, host, desktopSkills };
  }

  async function compare(mode: 'cloud' | 'local', user: User | null, options: { confirmDebug?: boolean } = {}) {
    const { manager, parts, desktop, host, desktopSkills } = await setup(mode, user, options);
    try {
      const summary: Record<string, unknown> = {};
      const kinds: Record<string, unknown> = {};
      for (const [name, part] of Object.entries(parts)) {
        const facts = desktop.loadGhostFirstPartyFactsForGhost(part, 'runtime');
        expect(host.identity.loadFirstPartyFacts(part, 'runtime'), name).toEqual(facts);
        const verified = facts.kind === 'ready' && isTrustedPublicMarketPackage(facts.facts);
        expect(host.identity.isVerifiedPublicMarket(part), name).toBe(verified);
        const broker = desktop.isGhostTokenBrokerAuthorized(part, 'runtime');
        expect(host.identity.brokerAuthorized(part), name).toBe(broker);
        const slackBroker = desktop.isGhostTokenBrokerAuthorized(part, 'runtime', undefined, 'slack');
        expect(host.identity.brokerAuthorized(part, 'slack'), `${name}:slack`).toBe(slackBroker);
        const audience = desktop.resolveConnectionAudienceForGhost(part);
        expect(host.identity.connectionAudience(part), name).toEqual(audience);
        summary[name] = { facts: facts.kind, verified, broker, slackBroker, audience: audience !== null };
        kinds[name] = audience === null ? null : { kind: (audience as { kind: string }).kind, audience: (audience as { audience: string }).audience,
          releaseId: (audience as { releaseId?: string }).releaseId };
      }
      const hostSkills = await host.listManagedSkills();
      expect(hostSkills).toEqual(await desktopSkills.listCindyManagedSkills());
      return { summary, kinds, skills: Object.fromEntries(hostSkills.map(skill => [skill.claudeCommandName, skill.cindyOfficial])), parts };
    } finally {
      await host.close();
      manager.disposeNotificationIndex();
    }
  }

  it('with account services available (an organization member signed in)', async () => {
    const { summary, kinds, skills, parts } = await compare('cloud', ORG_USER);
    expect(getAppCapabilities().canUseCindyAccountServices).toBe(true);
    expect(summary).toEqual({
      thirdParty: { facts: 'unavailable', verified: false, broker: false, slackBroker: false, audience: false },
      marketOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      slackOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: true, audience: false },
      accountOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      organization: { facts: 'ready', verified: false, broker: true, slackBroker: false, audience: true },
      publicIdentity: { facts: 'unavailable', verified: false, broker: false, slackBroker: false, audience: true },
      adoptedPublicIdentity: { facts: 'unavailable', verified: false, broker: false, slackBroker: false, audience: true },
      debugIdentity: { facts: 'unavailable', verified: false, broker: false, slackBroker: false, audience: false },
    });
    expect(kinds).toEqual({
      thirdParty: null, marketOfficial: null, slackOfficial: null, accountOfficial: null,
      organization: { kind: 'organization', audience: 'acme:skill-fixture', releaseId: undefined },
      publicIdentity: { kind: 'public', audience: 'cindy:public:identity-fixture', releaseId: 'release-1' },
      adoptedPublicIdentity: { kind: 'public', audience: 'cindy:public:adopted-fixture', releaseId: 'release-1' },
      debugIdentity: null,
    });
    expect(skills).toEqual({
      [`cindy-plugin-${parts.thirdParty}:demo`]: false,
      [`cindy-plugin-${parts.marketOfficial}:demo`]: true,
      [`cindy-plugin-${parts.slackOfficial}:demo`]: false,
      [`cindy-plugin-${parts.accountOfficial}:demo`]: true,
      [`cindy-plugin-${parts.organization}:demo`]: false,
      [`cindy-plugin-${parts.publicIdentity}:demo`]: false,
      [`cindy-plugin-${parts.adoptedPublicIdentity}:demo`]: false,
      [`cindy-plugin-${parts.debugIdentity}:demo`]: false,
    });
  }, PARITY_TIMEOUT_MS);

  it('with a personal account signed in and a Forge copy confirmed for debug identity', async () => {
    const { summary, kinds, parts } = await compare('cloud', PERSONAL_USER, { confirmDebug: true });
    expect(getAppCapabilities().canUseCindyAccountServices).toBe(true);
    expect(summary).toEqual({
      thirdParty: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false },
      marketOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      slackOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: true, audience: false },
      accountOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      organization: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false },
      publicIdentity: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: true },
      adoptedPublicIdentity: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: true },
      debugIdentity: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: true },
    });
    expect(kinds).toEqual({
      thirdParty: null, marketOfficial: null, slackOfficial: null, accountOfficial: null, organization: null,
      publicIdentity: { kind: 'public', audience: 'cindy:public:identity-fixture', releaseId: 'release-1' },
      adoptedPublicIdentity: { kind: 'public', audience: 'cindy:public:adopted-fixture', releaseId: 'release-1' },
      debugIdentity: { kind: 'debug', audience: 'cindy:dev:debug-fixture', releaseId: undefined },
    });
    expect(parts.debugIdentity).toBe('_ns__local__debug-fixture');
  }, PARITY_TIMEOUT_MS);

  it('with a personal account signed in and a Forge copy that was never confirmed for debug identity', async () => {
    const { summary, kinds } = await compare('cloud', PERSONAL_USER);
    expect(summary.debugIdentity).toEqual({ facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false });
    expect(kinds.debugIdentity).toBeNull();
    expect(kinds.publicIdentity).toEqual({ kind: 'public', audience: 'cindy:public:identity-fixture', releaseId: 'release-1' });
  }, PARITY_TIMEOUT_MS);

  it('with account services unavailable (local mode, nobody signed in)', async () => {
    const { summary, skills, parts } = await compare('local', null);
    expect(getAppCapabilities().canUseCindyAccountServices).toBe(false);
    expect(skills).toEqual({
      [`cindy-plugin-${parts.thirdParty}:demo`]: false,
      [`cindy-plugin-${parts.marketOfficial}:demo`]: true,
      [`cindy-plugin-${parts.slackOfficial}:demo`]: false,
    });
    expect(summary).toEqual({
      thirdParty: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false },
      marketOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      slackOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: true, audience: false },
      accountOfficial: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      organization: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false },
      publicIdentity: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      adoptedPublicIdentity: { facts: 'ready', verified: true, broker: false, slackBroker: false, audience: false },
      debugIdentity: { facts: 'ready', verified: false, broker: false, slackBroker: false, audience: false },
    });
  }, PARITY_TIMEOUT_MS);
});
