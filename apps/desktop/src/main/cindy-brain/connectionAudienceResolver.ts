import { ghostSecretExplicitInjectHosts, isValidGhostId, isValidGhostNetworkHostPattern } from '../../shared/ghost.js';
import type { GhostInstallApproval, GhostManifest } from '../../shared/ghost.js';
import {
  hasDeliveryNamespace,
  LOCAL_PLUGIN_NAMESPACE,
  parsePluginInstanceId,
} from '../../shared/pluginIdentity.js';
import type { PluginMarketInstallationRecord } from '../plugin-market/ledger.js';
import { isTrustedPublicMarketPackage, matchesPendingLegacyForge } from './ghostFirstPartyPrivilege.js';
import {
  verifyInstalledMarketManifest,
  type InstalledMarketManifestIdentity,
} from '../plugin-market/installedManifestIdentity.js';
import { PLUGIN_MEMBER_PUBLISHER_GHOST_ID } from '../plugin-publisher/types.js';
import {
  debugIdentityConfirmationFor,
  matchesDebugIdentityConfirmation,
  type DebugIdentityConfirmation,
} from './debugIdentityConfirmations.js';

export interface ConnectionAudienceIdentity {
  membershipId: string;
  membershipKind: 'personal' | 'org';
  orgId: string | null;
  orgSlug: string | null;
}

export type ConnectionAudienceKind = 'organization' | 'public' | 'debug';

export interface ConnectionAudienceResolution {
  kind: ConnectionAudienceKind;
  releaseId?: string;
  revision?: string;
  membershipId: string;
  audience: string;
  pluginSlug: string;
  allowedHosts: readonly string[];
}

export type ConnectionAudienceRejection =
  | 'signed-out'
  | 'organization'
  | 'not-from-market'
  | 'package-mismatch'
  | 'reinstall-required'
  | 'declaration-invalid'
  | 'debug-not-confirmed'
  | 'unavailable';

export interface ConnectionAudienceResolver {
  resolve(
    ghostId: string,
    identity: ConnectionAudienceIdentity,
  ): ConnectionAudienceResolution | null;
  explain(
    ghostId: string,
    identity: ConnectionAudienceIdentity | null,
  ): ConnectionAudienceRejection | null;
}

const PUBLIC_REJECTIONS: Readonly<Record<string, ConnectionAudienceRejection>> = {
  'public-market-package-untrusted': 'package-mismatch',
  'installed-manifest-identity-mismatch': 'package-mismatch',
  'plugin-id-mismatch': 'package-mismatch',
  'plugin-not-installed': 'package-mismatch',
  'public-raw-manifest-sha-missing': 'reinstall-required',
  'public-release-id-missing': 'reinstall-required',
  'oidc-with-login-email': 'declaration-invalid',
  'oidc-host-declaration-missing': 'declaration-invalid',
};

const DEBUG_REJECTIONS: Readonly<Record<string, ConnectionAudienceRejection>> = {
  'debug-confirmation-missing': 'debug-not-confirmed',
  'debug-requires-forge-install': 'not-from-market',
  'oidc-with-login-email': 'declaration-invalid',
  'oidc-host-declaration-missing': 'declaration-invalid',
};

const ORG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PLUGIN_SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const LOCAL_OIDC_ALLOWLIST_GHOST_ID = 'mivo-canvas';
const LOCAL_OIDC_ALLOWLIST_HOST = 'mivo-canvas.dsworks.cn';
const PUBLIC_IDENTITY_RESERVED_GHOST_IDS: readonly string[] = [LOCAL_OIDC_ALLOWLIST_GHOST_ID];
const PUBLIC_AUDIENCE_PREFIX = 'cindy:public:';
const DEBUG_AUDIENCE_PREFIX = 'cindy:dev:';

function once<T>(read: () => T): () => T {
  let state: { value: T } | { error: unknown } | null = null;
  return () => {
    if (state === null) {
      try {
        state = { value: read() };
      } catch (error) {
        state = { error };
      }
    }
    if ('error' in state) throw state.error;
    return state.value;
  };
}

function declaresLoginEmail(manifest: GhostManifest): boolean {
  return (manifest.network?.secrets ?? []).some((secret) => secret.source === 'login-email');
}

export const RESERVED_CONNECTION_PLUGIN_SLUGS = Object.freeze([
  PLUGIN_MEMBER_PUBLISHER_GHOST_ID,
  'xd-publisher',
] as const);

export function isReservedConnectionPluginSlug(ghostId: string): boolean {
  return (RESERVED_CONNECTION_PLUGIN_SLUGS as readonly string[]).includes(ghostId);
}

export function isConnectionSecretReady(
  injectHosts: readonly string[],
  resolution: ConnectionAudienceResolution | null,
): boolean {
  return resolution !== null && injectHosts.some((host) => resolution.allowedHosts.includes(host));
}

export function declaredOidcTokenHosts(manifest: GhostManifest): string[] {
  return [
    ...new Set(
      (manifest.network?.secrets ?? [])
        .filter((secret) => secret.source === 'oidc-token')
        .flatMap((secret) => ghostSecretExplicitInjectHosts(secret.inject))
        .filter((host) => isValidGhostNetworkHostPattern(host) && !host.startsWith('*.') && !host.includes('://')),
    ),
  ];
}

export type MarketInstallationLookup =
  | { kind: 'absent' }
  | { kind: 'found'; record: PluginMarketInstallationRecord }
  | { kind: 'invalid' };

export interface LoadConnectionAudienceResolverOptions {
  readInstalledManifestIdentity(ghostId: string): InstalledMarketManifestIdentity | null;
  readMarketInstallation(
    ghostId: string,
  ): PluginMarketInstallationRecord | MarketInstallationLookup | null;
  readApprovedPackageSha256?(ghostId: string): string | null;
  readInstallOrigin?(ghostId: string): 'manual' | 'agent-forge';
  readInstallApproval?(ghostId: string): GhostInstallApproval | undefined;
  readDebugIdentityConfirmation?(ghostId: string): DebugIdentityConfirmation | null;
  readInstallNamespace?(ghostId: string): string | null | undefined;
  readNamespaceState?(ghostId: string): 'confirmed' | 'pending' | 'unconfirmed' | 'unknown';
  isPendingLegacyNamespace?(ghostId: string): boolean;
  isPendingLegacyForge?(ghostId: string): boolean;
  lookupOrganizationPrefix?(
    orgId: string,
  ): { kind: 'known'; pluginPrefix: string | null } | { kind: 'absent' } | { kind: 'unavailable' };
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

type ConnectionAudienceEvaluation =
  | { resolution: ConnectionAudienceResolution; rejection?: undefined }
  | { resolution: null; rejection: ConnectionAudienceRejection | null };

type MarketInstallationRead = () => PluginMarketInstallationRecord | MarketInstallationLookup | null;

function marketRecordFrom(read: MarketInstallationRead): PluginMarketInstallationRecord | null {
  try {
    const lookup = read();
    if (lookup && typeof lookup === 'object' && 'kind' in lookup) {
      return lookup.kind === 'found' ? lookup.record : null;
    }
    return lookup;
  } catch {
    return null;
  }
}

export function loadConnectionAudienceResolver(
  options: LoadConnectionAudienceResolverOptions,
): ConnectionAudienceResolver {
  const requestKindOf = (
    ghostId: string,
    membershipKind: ConnectionAudienceIdentity['membershipKind'] | null,
    readInstallation: MarketInstallationRead,
  ): ConnectionAudienceKind => {
    const parsed = parsePluginInstanceId(ghostId);
    const pluginSlug = parsed?.ghostId ?? ghostId;
    if (isReservedConnectionPluginSlug(pluginSlug) || PUBLIC_IDENTITY_RESERVED_GHOST_IDS.includes(pluginSlug)) {
      return 'organization';
    }
    const parsedNamespace = parsed?.namespace ?? null;
    let recordedNamespace: string | null | undefined;
    try {
      recordedNamespace = options.readInstallNamespace?.(ghostId);
    } catch {
      return 'organization';
    }
    const namespace = recordedNamespace !== undefined ? recordedNamespace : parsedNamespace;
    if (namespace === LOCAL_PLUGIN_NAMESPACE) return membershipKind === 'org' ? 'organization' : 'debug';
    if (namespace !== null || parsedNamespace !== null) return 'organization';
    const installation = marketRecordFrom(readInstallation);
    return installation?.installed === true && installation.scope === 'public' && installation.namespace == null
      ? 'public'
      : 'organization';
  };

  const evaluate = (
    ghostId: string,
    identity: ConnectionAudienceIdentity,
    quiet: boolean,
  ): ConnectionAudienceEvaluation => {
    const log = quiet ? undefined : options.log;
    const pluginSlug = parsePluginInstanceId(ghostId)?.ghostId ?? ghostId;
    const readMarketInstallationOnce = once(() => options.readMarketInstallation(ghostId));
    const earlyRejection = (): ConnectionAudienceEvaluation => ({
      resolution: null,
      rejection: requestKindOf(ghostId, identity.membershipKind, readMarketInstallationOnce) === 'organization'
        ? 'organization'
        : 'unavailable',
    });
    const warnRejected = (reason: string): ConnectionAudienceEvaluation => {
      log?.warn('ghost Connection audience resolution rejected', {
        ghostId,
        pluginSlug,
        reason,
      });
      return earlyRejection();
    };
    if (!isValidGhostId(pluginSlug) || !PLUGIN_SLUG_RE.test(pluginSlug)) {
      return warnRejected('plugin-id-invalid');
    }
    if (isReservedConnectionPluginSlug(pluginSlug)) {
      return warnRejected('plugin-id-reserved');
    }
    if (!identity.membershipId) return warnRejected('membership-id-empty');

    const attempts: string[] = [];
    const reject = (reason: string): null => {
      attempts.push(reason);
      return null;
    };
    const readInstalledManifestIdentityOnce = once(() => options.readInstalledManifestIdentity(ghostId));

    const resolveOrganization = (): ConnectionAudienceResolution | null => {
      if (identity.membershipKind !== 'org') return reject('membership-not-org');
      if (!identity.orgId) return reject('org-id-unavailable');
      if (!identity.orgSlug || !ORG_SLUG_RE.test(identity.orgSlug)) {
        return reject('org-slug-unavailable');
      }

      const finish = (manifest: GhostManifest): ConnectionAudienceResolution | null => {
        const allowedHosts = declaredOidcTokenHosts(manifest);
        if (allowedHosts.length === 0) return reject('oidc-host-declaration-missing');
        const audience = `${identity.orgSlug}:${pluginSlug}`;
        if (audience.length > 64) return reject('audience-too-long');
        log?.info('ghost Connection audience resolved', {
          ghostId,
          pluginSlug,
          allowedHostCount: allowedHosts.length,
        });
        return {
          kind: 'organization',
          membershipId: identity.membershipId,
          audience,
          pluginSlug,
          allowedHosts,
        };
      };

      const readManifestIdentity = (): InstalledMarketManifestIdentity | null => {
        try {
          return readInstalledManifestIdentityOnce();
        } catch {
          return null;
        }
      };

      const forgeOrigin = options.readInstallOrigin?.(ghostId);
      if (forgeOrigin === 'agent-forge') {
        const namespaceState = options.readNamespaceState?.(ghostId);
        if (namespaceState === 'unconfirmed') return reject('installed-namespace-unconfirmed');
        const parsedNamespace = parsePluginInstanceId(ghostId)?.namespace ?? null;
        const recordedNamespace = options.readInstallNamespace?.(ghostId);
        const namespace = recordedNamespace !== undefined ? recordedNamespace : parsedNamespace;
        let pendingLegacyForCurrentOrg = false;
        if (recordedNamespace === undefined && parsedNamespace === null) {
          try {
            const prefix = options.lookupOrganizationPrefix?.(identity.orgId);
            pendingLegacyForCurrentOrg = prefix?.kind === 'known' && matchesPendingLegacyForge(
              pluginSlug,
              namespace,
              options.isPendingLegacyForge?.(ghostId) === true,
              prefix.pluginPrefix,
            );
          } catch {
            pendingLegacyForCurrentOrg = false;
          }
        }
        if (identity.orgSlug && (namespace === identity.orgSlug || pendingLegacyForCurrentOrg)) {
          const approvedSha = options.readApprovedPackageSha256?.(ghostId) ?? null;
          if (!approvedSha || !/^[a-f0-9]{64}$/.test(approvedSha)) {
            return reject('forge-package-sha-missing');
          }
          const identitySnapshot = readManifestIdentity();
          if (!identitySnapshot) return reject('plugin-not-installed');
          if (identitySnapshot.manifest.id !== pluginSlug) return reject('plugin-id-mismatch');
          return finish(identitySnapshot.manifest);
        }
      }

      const temporaryRootMivoCanvas = (): boolean => {
        if (pluginSlug !== LOCAL_OIDC_ALLOWLIST_GHOST_ID) return false;
        const parsed = parsePluginInstanceId(ghostId);
        if (!parsed || parsed.namespace !== null) return false;
        let recordedNamespace: string | null | undefined;
        try {
          recordedNamespace = options.readInstallNamespace?.(ghostId);
        } catch {
          return false;
        }
        return recordedNamespace === undefined || recordedNamespace === null;
      };

      let installation: PluginMarketInstallationRecord | null = null;
      try {
        const lookup = readMarketInstallationOnce();
        if (
          lookup &&
          typeof lookup === 'object' &&
          'kind' in lookup &&
          (lookup.kind === 'absent' || lookup.kind === 'found' || lookup.kind === 'invalid')
        ) {
          if (lookup.kind === 'invalid') return reject('market-installation-invalid');
          if (lookup.kind === 'found') installation = lookup.record;
        } else {
          installation = lookup;
        }
      } catch {
        return reject('market-installation-read-failed');
      }
      if (!installation) {
        if (temporaryRootMivoCanvas()) {
          const allowlisted = readManifestIdentity();
          if (!allowlisted) return reject('plugin-not-installed');
          if (allowlisted.manifest.id !== pluginSlug) return reject('plugin-id-mismatch');
          const allowlistedHosts = declaredOidcTokenHosts(allowlisted.manifest);
          if (
            allowlistedHosts.length !== 1 ||
            allowlistedHosts[0] !== LOCAL_OIDC_ALLOWLIST_HOST
          ) {
            return reject('oidc-host-not-allowlisted');
          }
          return finish(allowlisted.manifest);
        }
        return reject('market-installation-missing');
      }
      if (!installation.installed) return reject('market-installation-missing');
      if (installation.source !== 'market') return reject('market-installation-untrusted');
      if (installation.scope !== 'organization') {
        return reject('market-installation-not-organization');
      }
      if (installation.organizationId !== identity.orgId) {
        return reject('market-installation-org-mismatch');
      }
      if (hasDeliveryNamespace(installation)) {
        let installedNamespace: string | null | undefined;
        try {
          installedNamespace = options.readInstallNamespace?.(ghostId);
        } catch {
          return reject('installed-namespace-unavailable');
        }
        const pendingLegacyRoot =
          installedNamespace === undefined &&
          options.isPendingLegacyNamespace?.(ghostId) === true;
        if (
          (!pendingLegacyRoot && installedNamespace !== installation.namespace) ||
          (installation.namespace !== null && identity.orgSlug != null &&
            installation.namespace !== identity.orgSlug)
        ) {
          return reject('market-installation-namespace-mismatch');
        }
      }
      if (!installation.rawManifestSha256 && !installation.manifestDigest) {
        return reject('market-manifest-identity-missing');
      }

      let identitySnapshot: InstalledMarketManifestIdentity | null = null;
      try {
        identitySnapshot = readInstalledManifestIdentityOnce();
      } catch {
        return reject('installed-manifest-read-failed');
      }
      if (!identitySnapshot) return reject('plugin-not-installed');
      if (identitySnapshot.manifest.id !== pluginSlug) return reject('plugin-id-mismatch');
      if (!verifyInstalledMarketManifest(installation, identitySnapshot)) {
        return reject('installed-manifest-identity-mismatch');
      }
      return finish(identitySnapshot.manifest);
    };
    const normalizedOidcHosts = (manifest: GhostManifest): string[] => [
      ...new Set(declaredOidcTokenHosts(manifest).map((host) => host.trim().toLowerCase())),
    ];

    const readVerifiedManifest = (): InstalledMarketManifestIdentity | string => {
      let snapshot: InstalledMarketManifestIdentity | null;
      try {
        snapshot = readInstalledManifestIdentityOnce();
      } catch {
        return 'installed-manifest-read-failed';
      }
      if (!snapshot) return 'plugin-not-installed';
      if (snapshot.manifest.id !== pluginSlug) return 'plugin-id-mismatch';
      if (declaresLoginEmail(snapshot.manifest)) return 'oidc-with-login-email';
      return snapshot;
    };

    const resolvePublicMarket = (): ConnectionAudienceResolution | null => {
      if (PUBLIC_IDENTITY_RESERVED_GHOST_IDS.includes(pluginSlug)) return reject('plugin-id-reserved-for-public');
      if ((parsePluginInstanceId(ghostId)?.namespace ?? null) !== null) {
        return reject('public-instance-not-root-namespace');
      }
      let recordedNamespace: string | null | undefined;
      try {
        recordedNamespace = options.readInstallNamespace?.(ghostId);
      } catch {
        return reject('installed-namespace-unavailable');
      }
      if (recordedNamespace !== undefined && recordedNamespace !== null) {
        return reject('public-instance-not-root-namespace');
      }
      let installation: PluginMarketInstallationRecord | null = null;
      try {
        const lookup = readMarketInstallationOnce();
        if (lookup && typeof lookup === 'object' && 'kind' in lookup) {
          if (lookup.kind === 'invalid') return reject('market-installation-invalid');
          if (lookup.kind === 'found') installation = lookup.record;
        } else {
          installation = lookup;
        }
      } catch {
        return reject('market-installation-read-failed');
      }
      if (!installation) return reject('market-installation-missing');
      if (installation.namespace != null) return reject('public-instance-not-root-namespace');
      if (!isTrustedPublicMarketPackage({
        ghostId: pluginSlug,
        namespace: null,
        builtin: false,
        marketRecord: {
          scope: installation.scope,
          organizationId: installation.organizationId,
          source: installation.source,
          installed: installation.installed,
          sha256: installation.sha256,
          approvedPackageSha256: options.readApprovedPackageSha256?.(ghostId) ?? null,
        },
        currentOrganization: null,
        installOrigin: options.readInstallOrigin?.(ghostId) ?? 'manual',
      })) return reject('public-market-package-untrusted');
      if (!installation.rawManifestSha256) return reject('public-raw-manifest-sha-missing');
      if (!installation.releaseId) return reject('public-release-id-missing');
      const verified = readVerifiedManifest();
      if (typeof verified === 'string') return reject(verified);
      if (verified.rawManifestSha256 !== installation.rawManifestSha256) {
        return reject('installed-manifest-identity-mismatch');
      }
      const allowedHosts = normalizedOidcHosts(verified.manifest);
      if (allowedHosts.length === 0) return reject('oidc-host-declaration-missing');
      log?.info('ghost Connection audience resolved', {
        ghostId,
        pluginSlug,
        kind: 'public',
        allowedHostCount: allowedHosts.length,
      });
      return {
        kind: 'public',
        membershipId: identity.membershipId,
        audience: `${PUBLIC_AUDIENCE_PREFIX}${pluginSlug}`,
        pluginSlug,
        allowedHosts,
        releaseId: installation.releaseId,
        revision: verified.rawManifestSha256,
      };
    };

    const resolveDebug = (): ConnectionAudienceResolution | null => {
      if (identity.membershipKind !== 'personal') return reject('debug-requires-personal-identity');
      if (options.readInstallOrigin?.(ghostId) !== 'agent-forge') return reject('debug-requires-forge-install');
      let recordedNamespace: string | null | undefined;
      try {
        recordedNamespace = options.readInstallNamespace?.(ghostId);
      } catch {
        return reject('installed-namespace-unavailable');
      }
      const namespace = recordedNamespace !== undefined
        ? recordedNamespace
        : (parsePluginInstanceId(ghostId)?.namespace ?? null);
      if (namespace !== LOCAL_PLUGIN_NAMESPACE) return reject('debug-requires-local-namespace');
      const verified = readVerifiedManifest();
      if (typeof verified === 'string') return reject(verified);
      const allowedHosts = normalizedOidcHosts(verified.manifest);
      if (allowedHosts.length === 0) return reject('oidc-host-declaration-missing');
      let confirmed: boolean;
      try {
        confirmed = matchesDebugIdentityConfirmation(
          options.readDebugIdentityConfirmation?.(ghostId) ?? null,
          debugIdentityConfirmationFor({
            approval: options.readInstallApproval?.(ghostId),
            packageSha256: options.readApprovedPackageSha256?.(ghostId),
            rawManifestSha256: verified.rawManifestSha256,
            hosts: allowedHosts,
          }),
        );
      } catch {
        return reject('debug-confirmation-unavailable');
      }
      if (!confirmed) return reject('debug-confirmation-missing');
      log?.info('ghost Connection audience resolved', {
        ghostId,
        pluginSlug,
        kind: 'debug',
        allowedHostCount: allowedHosts.length,
      });
      return {
        kind: 'debug',
        membershipId: identity.membershipId,
        audience: `${DEBUG_AUDIENCE_PREFIX}${pluginSlug}`,
        pluginSlug,
        allowedHosts,
        revision: verified.rawManifestSha256,
      };
    };

    const organization = resolveOrganization();
    if (organization) return { resolution: organization };
    const publicMarket = resolvePublicMarket();
    if (publicMarket) return { resolution: publicMarket };
    const publicReason = attempts.at(-1);
    const debug = resolveDebug();
    if (debug) return { resolution: debug };
    const debugReason = attempts.at(-1);
    log?.warn('ghost Connection audience resolution rejected', {
      ghostId,
      pluginSlug,
      reason: attempts[0],
      ...(attempts.length > 1 ? { otherReasons: attempts.slice(1).join(',') } : {}),
    });

    const classify = (): ConnectionAudienceRejection => {
      const requestKind = requestKindOf(ghostId, identity.membershipKind, readMarketInstallationOnce);
      if (requestKind === 'organization') return 'organization';
      if (requestKind === 'debug') return (debugReason && DEBUG_REJECTIONS[debugReason]) || 'unavailable';
      if (marketRecordFrom(readMarketInstallationOnce)?.source !== 'market') return 'not-from-market';
      return (publicReason && PUBLIC_REJECTIONS[publicReason]) || 'unavailable';
    };
    return { resolution: null, rejection: classify() };
  };
  return {
    resolve: (ghostId, identity) => evaluate(ghostId, identity, false).resolution,
    explain: (ghostId, identity) => {
      if (identity === null) {
        return requestKindOf(ghostId, null, () => options.readMarketInstallation(ghostId)) === 'organization'
          ? 'organization'
          : 'signed-out';
      }
      return evaluate(ghostId, identity, true).rejection ?? null;
    },
  };
}
