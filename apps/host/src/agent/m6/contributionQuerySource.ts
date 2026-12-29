import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { User } from '../../../../desktop/src/shared/authUser.js';
import { delistRequest } from '../../../../desktop/src/shared/pluginContributionContract.js';
import type { MyPluginSummary } from '../../../../desktop/src/shared/pluginContributionContract.js';
import type { MyPluginLocalInstallation, MyPluginLocalInstance } from '../../../../desktop/src/shared/pluginContributions.js';
import { hasDeliveryNamespace, installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import { createPluginInstanceRegistryStore, pluginInstanceRegistryPath } from '../../../../desktop/src/main/cindy-brain/pluginInstanceRegistry.js';
import { projectPluginPublishingSource } from '../../../../desktop/src/main/cindy-brain/pluginPublishingSource.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { createContributionQueryCore } from '../../../../desktop/src/main/plugin-contributions/contributionQueryCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { hostOutbound } from '../../outbound.mjs';
import { createHostServerApi, limitHostApiResponse } from '../../server-api.js';

type Member = Pick<User, 'id' | 'membershipKind' | 'orgId' | 'orgSlug' | 'passportId'>;
type Realm = 'global' | 'cn';
type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
interface ContributionSources {
  profileDir: string;
  clientVersion: string;
  lease(): Lease | null;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  realm(): Realm;
  user(): Member | null;
  sessionToken(): string | null;
  manager(): GhostManager;
  refreshGuarded?(guard: { assertCurrent(): void; signal: AbortSignal; rejectedToken: string }): Promise<boolean>;
}

const id = z.string().min(1).max(256).refine(value => value !== '.' && value !== '..');
const cursor = z.string().max(4096).optional();
const page = z.object({ pluginId: id, cursor }).strict();
const inputs = {
  'plugin-contributions:list': z.object({
    query: z.string().max(200), filter: z.enum(['all', 'pending', 'needs_action', 'published']), cursor,
  }).strict(),
  'plugin-contributions:detail': page,
  'plugin-contributions:delist': delistRequest,
  'plugin-contributions:releases': page,
  'plugin-contributions:submission': z.object({ pluginId: id, submissionId: id }).strict(),
  'plugin-contributions:cancel-review': z.object({
    pluginId: id,
    release: z.object({ releaseId: id, sha256: z.string().regex(/^[a-f0-9]{64}$/), revision: z.string().datetime() }).strict(),
  }).strict(),
};
type Channel = keyof typeof inputs;

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Contribution request is no longer current');
}

function reauthenticate(): never {
  throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to access plugin contributions');
}

function memberKey(user: Member | null) {
  return user && JSON.stringify([user.id, user.passportId, user.membershipKind, user.orgId, user.orgSlug]);
}

function endpoints(realm: Realm) {
  if (realm !== 'cn' && realm !== 'global') return changed();
  const { authApiBaseUrl, pluginApiBaseUrl } = readAuthEndpoints(realm);
  function trusted(value?: string) {
    if (!value) return changed();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) return changed();
    return url.href.replace(/\/+$/, '');
  }
  return { auth: trusted(authApiBaseUrl), plugins: trusted(pluginApiBaseUrl) };
}

function verifySession(token: string | null, issuer: string, user: Member): string {
  if (!token) return reauthenticate();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) return reauthenticate();
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return reauthenticate();
  }
  if (claims?.iss !== issuer || claims.sub !== user.id || claims.ctx !== user.membershipKind ||
      (claims.orgId !== undefined && claims.orgId !== user.orgId) || (claims.orgSlug ?? null) !== user.orgSlug ||
      (user.membershipKind === 'org' && (!user.orgId || (!claims.orgId && !claims.orgSlug))) ||
      (user.membershipKind === 'personal' && (user.orgId || user.orgSlug))) return reauthenticate();
  return token;
}

function bindDirectories(paths: string[]) {
  const identities = new Map<string, { dev: bigint; ino: bigint }>();
  return () => {
    for (const path of paths) {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      const prior = identities.get(path);
      if (!stat && !prior) continue;
      if (!stat?.isDirectory() || stat.ino === 0n || (prior && (prior.dev !== stat.dev || prior.ino !== stat.ino))) changed();
      identities.set(path, stat);
    }
  };
}

function installedPlugins(manager: GhostManager, root: string) {
  const registry = createPluginInstanceRegistryStore(pluginInstanceRegistryPath(join(root, 'ghost-install-state'))).read();
  const roster = manager.readOnlyRoster();
  const ledger = new PluginMarketLedger(join(root, 'plugin-market', 'ledger.v1.json'));
  return (plugin: MyPluginSummary): MyPluginLocalInstallation => roster.readFacts(() => {
    if (!manager.isInstallationScanComplete() || (registry.kind !== 'ok' && registry.kind !== 'missing'))
      return { state: 'unavailable' };
    manager.assertContributionReadAvailable(plugin.ghostId);
    let present = false;
    const candidates: MyPluginLocalInstance[] = [];
    for (const ghost of roster.ghosts) {
      if (ghost.manifest.id !== plugin.ghostId) continue;
      const namespace = ghost.namespace;
      if (ghost.namespaceState === 'confirmed' && namespace !== plugin.namespace &&
          !(namespace === 'local' && plugin.namespace === null)) continue;
      present = true;
      if (ghost.namespaceState !== 'confirmed' || ghost.approval.state !== 'approved' || registry.kind !== 'ok') continue;
      const instanceId = installedGhostStoragePart(ghost);
      const record = registry.registry.instances[instanceId];
      if (!record || record.contentRelId !== installedGhostPhysicalRelId(ghost) || record.namespace !== namespace) continue;
      const receipt = manager.readApprovedInstallReceipt(instanceId, ghost.approval.revision);
      if (!receipt) continue;
      const market = ledger.installationForAuthorizationReadOnly({ ghostId: plugin.ghostId, namespace });
      const origin = projectPluginPublishingSource(record, {
        ghostId: receipt.id, hasNamespace: hasDeliveryNamespace(receipt), namespace: receipt.namespace ?? null,
        revision: receipt.revision, packageSha256: receipt.packageSha256 ?? null,
      }, market ? { kind: 'found', record: market } : { kind: 'absent' });
      if (origin.kind === 'unavailable') continue;
      if (origin.kind === 'public-market' && (origin.pluginId !== plugin.pluginId ||
          market?.version !== ghost.manifest.version || namespace !== plugin.namespace)) continue;
      candidates.push({
        instanceId, enabled: ghost.enabled, version: ghost.manifest.version,
        origin: origin.kind === 'public-market' ? 'public' : 'local',
      });
    }
    if (!present) return { state: 'missing' };
    if (candidates.length === 1) return { state: 'installed', ...candidates[0] };
    return { state: 'unavailable', ...(candidates.length > 1 && { candidates }) };
  });
}

export function createContributionQuerySource(sources: ContributionSources) {
  const locale = () => Intl.DateTimeFormat().resolvedOptions().locale;
  const log = createLogger('host-plugin-contributions');
  const discovery = createHostServerApi({
    token: () => null, locale, refresh: async () => reauthenticate(), invalidate: async () => reauthenticate(),
  });
  return async function execute(ctx: HostIpcHandlerContext, channel: Channel, raw: unknown) {
    const { assertCallerAuthorized, callerDocument, signal } = ctx;
    const { dataOwnerId, ownerGeneration } = ctx.owner;
    const lease = sources.lease();
    const member = sources.user();
    if (!dataOwnerId || !lease || !member || member.id !== dataOwnerId || ctx.caller !== 'local' ||
        !callerDocument || !assertCallerAuthorized || !ctx.registerReplyCheck) return changed();
    const user = { ...member };
    const profile = realpathSync.native(sources.profileDir);
    const root = ownerScopedPath(profile, dataOwnerId);
    const intents = join(root, 'plugin-contributions', 'cancel-review');
    const checkRoot = bindDirectories([dirname(root), root]);
    const checkIntents = bindDirectories([dirname(intents), intents]);
    const hold = sources.profileHoldGeneration();
    const realm = sources.realm();
    const original = endpoints(realm);
    let trustedIssuer: string | undefined;
    const delivery = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      const active = getActiveAppSession();
      if (ctx.callerDocument !== callerDocument || isAppSessionBoundaryPending() || active.mode !== 'cloud' ||
          active.dataOwnerId !== dataOwnerId || active.generation !== ownerGeneration ||
          lease !== sources.lease() || lease.profile !== profile || realpathSync.native(getUserDataDir()) !== profile ||
          memberKey(sources.user()) !== memberKey(user) || sources.realm() !== realm || !sources.sessionToken()) changed();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      checkRoot();
      if (trustedIssuer) verifySession(sources.sessionToken(), trustedIssuer, user);
    };
    const writable = () => {
      delivery();
      lease.assertCurrent();
      if (sources.isHeldForDesktop() || sources.profileHoldGeneration() !== hold) changed();
      if (channel === 'plugin-contributions:cancel-review') checkIntents();
    };
    const dispatch = () => {
      writable();
      const current = endpoints(realm);
      if (current.auth !== original.auth || current.plugins !== original.plugins) changed();
    };
    writable();
    ctx.registerReplyCheck(() => {
      try { delivery(); return true; } catch { return false; }
    });
    if (!Object.hasOwn(inputs, channel)) throwIpcError('INVALID_PARAMS', 'Unknown contribution action');
    const input = inputs[channel].safeParse(raw);
    if (!input.success) throwIpcError('INVALID_PARAMS', 'Invalid contribution input');
    const metadata = await discovery<{ issuer?: unknown }>('/.well-known/openid-configuration', {
      baseUrl: original.auth, token: null, skipAutoRefresh: true, skipSessionInvalidation: true,
      signal, redirect: 'error', cache: 'no-store', timeoutMs: 15_000, maxResponseBytes: 128 * 1024,
      redactErrorDetails: true, beforeDispatch: dispatch,
    });
    dispatch();
    const issuer = metadata?.issuer;
    if (typeof issuer !== 'string' || !URL.canParse(issuer)) return reauthenticate();
    const authority = new URL(issuer);
    if (authority.protocol !== 'https:' || authority.username || authority.password ||
        authority.search || authority.hash) return reauthenticate();
    trustedIssuer = issuer;
    const subject = { authority: issuer, membershipId: dataOwnerId };
    let token = verifySession(sources.sessionToken(), issuer, user);
    let lookup: ReturnType<typeof installedPlugins> | undefined;
    const query = createContributionQueryCore({
      clientVersion: sources.clientVersion,
      assertCurrent: delivery,
      assertWritableInstance: writable,
      strict: {
        subject, signal,
        assertDispatch(expected) {
          dispatch();
          if (sources.sessionToken() !== expected) changed();
        },
      },
      async authorize(refresh) {
        dispatch();
        if (sources.sessionToken() !== token) changed();
        if (refresh) {
          if (!sources.refreshGuarded || !await sources.refreshGuarded({
            assertCurrent: dispatch, signal, rejectedToken: token,
          })) return reauthenticate();
          dispatch();
          const replacement = verifySession(sources.sessionToken(), issuer, user);
          if (replacement === token) return reauthenticate();
          token = replacement;
        }
        return { token, subject, baseUrl: original.plugins };
      },
      intentDirectory: () => intents,
      installation(plugin) {
        delivery();
        if (!lookup) {
          const manager = sources.manager();
          const [content, state] = manager.managedRootDirs();
          if (content !== join(root, 'cindy-brain') || state !== join(root, 'ghost-install-state')) return changed();
          lookup = installedPlugins(manager, root);
        }
        try { return lookup(plugin); }
        catch { return { state: 'unavailable' }; }
      },
      transport: {
        log, locale,
        auth: { getAccessToken: sources.sessionToken, refresh: async () => reauthenticate(), invalidateSession: async () => reauthenticate() },
        async outboundFetch(url, init, admit) {
          return limitHostApiResponse(await hostOutbound.outboundFetch(url, init, admit), 8 * 1024 * 1024);
        },
      },
    });
    const executeQuery = async () => {
      const args = input.data;
      if ('query' in args) return query.listMyPlugins(args);
      if ('expectedListingRevision' in args) return query.delistPlugin(args);
      if ('release' in args) return query.cancelPluginReview(args.pluginId, args.release);
      if ('submissionId' in args) return query.myPluginSubmission(args.pluginId, args.submissionId);
      if (channel === 'plugin-contributions:releases') return query.myPluginReleases(args.pluginId, args.cursor);
      const result = await query.myPluginDetail(args.pluginId, args.cursor);
      if (result.plugin.pluginId !== args.pluginId) changed();
      return result;
    };
    try { return await executeQuery(); }
    finally { delivery(); }
  };
}
