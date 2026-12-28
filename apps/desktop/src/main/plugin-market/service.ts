import { marketOperation } from './stage5MarketCatalogCore.js';
import { marketPackageReads } from './stage5MarketShareCore.js';
import { installedSourceProofOf, customSourceIdsOf, installedSourceIdFromProof, type CustomSourceIds } from './customMarketPackageCore.js';
import { assertReviewedMarketDownload, recordFrom } from './marketReleaseCore.js';
import { assertMemberMayRemoveMarketPlugin, installedGhostMatchingMarketPlugin, selectMarketRemoval } from './marketRemovalCore.js';
import { ownerMarketSources } from './marketLifecycleCore.js';
import { assertDetailMatchesSummary, createOfficialModelPager } from './officialModelPageCore.js';
import { retryLedgerAdmission } from './ledgerWriteLock.js';
import type { ByokProvider } from '@cindy/model-providers';
import { ServerApiError } from '../serverApiClient.js';
import { readByokPluginDirectory, readByokPluginInstallState, setByokPluginInstallState, matchesByokBindingId, hasEligibleByokPluginBinding, referencesByokBinding, hasUnidentifiedByokPluginBinding } from '../model-access/byokCredentials.js';
import { desktopMarketFactory, requireDesktopEffects, type PluginMarketServicePorts } from './servicePorts.js';
import { assertConfirmedGhostUninstallOwner } from '../cindy-brain/confirmedGhostUninstall.js';
import type { ConfirmedGhostUninstall } from '../../shared/ghost.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  isPluginRecommendationSource,
  pluginCatalogPublisherGroup,
  pluginHasToolUi,
  isValidPluginResourceId,
  isValidPluginNamespace,
  PLUGIN_PREFIX_PATTERN,
  parsePutMyPluginReview,
  type PluginReviewStars,
  type OrganizationPluginAccessError,
  type PluginCurrentOrganization,
  type GhostReadmeContent,
  type PluginReadmeDelivery,
  type PluginRemovalNotice,
  type PluginRecommendationPublishers,
  type VisiblePluginDetail,
  type VisiblePluginSummary,
  type PluginResolveTarget,
  type PluginAgentSource,
  type PluginInstallAttribution,
  type PluginInstallBehavior,
  type PluginInstallChannel,
  type PluginInstallInitiator,
  type PluginInstallSource,
} from '@cindy/plugin-protocol';
import { pluginUsageIdentity } from '../plugin-usage/identity.js';
import { readGhostReadmeFromDir } from '../cindy-brain/ghostReadme.js';
import * as compat from './marketInstallCompatCore.js';
import { isPluginDowngrade, snapshotInstallation, serverRecordMatchesSummaryRoute } from './marketInstallCompatCore.js';

import {
  GHOST_ICON_MAX_BYTES,
  approvedGhostHarnesses,
  declaredGhostHarnesses,
  ghostInstallApprovalToken,
  ghostIconMimeType,
  ghostReadmeLocale,
  isSafeGhostRelativePath,
  isOfficialGhostId,
  isByokAcpBridgeManifest,
  isValidGhostId,
  validateNormalizedGhostManifest,
  type GhostManifest,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { LEGACY_SIMULATOR_ID, SIMULATOR_ID, isSimulatorMigrationTarget, isLegacySimulatorListing } from '../../shared/simulatorIdentityMigration.js';
import type {
  MarketSourceConfig,
  MarketSourceSummary,
  PluginMarketDetail,
  PluginMarketInstallOptions,
  PluginMarketInstallProgress,
  PluginMarketInstallResult,
  PluginMarketItem,
  PluginMarketLocalIconRequest,
  PluginMarketLocalIconResult,
  PluginMarketSnapshot,
  OfficialModelPluginPage,
  PluginMarketQuery,
  PluginMarketPage,
  PluginReviewTarget,
  PluginReviewTargetRequest,
  PluginMarketCounts,
  PluginMarketSortFields,
  PluginRemovalUserNotice,
  PluginMarketSourceIdentity,
} from '../../shared/pluginMarket.js';
import {
  automaticUpdateRequiresConsent,
  type PluginUpdateAttentionHold,
} from '../../shared/pluginUpdateAttention.js';
import {
  customMarketPluginId,
  customMarketReleaseId,
  DEFAULT_PLUGIN_MARKET_SORT,
  isPluginMarketOperationId,
  isPluginMarketSort,
  projectInstalledOperationAttribution,
  type InstalledInstanceFacts,
  marketSourceKey,
  parseCustomMarketPluginId,
  PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH,
  PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH,
  pluginMarketCustomIconProjectionToken,
} from '../../shared/pluginMarket.js';
import {
  isStatefulPluginForIdleUpdate,
  PluginIdleUpgradeCoordinator,
  type PluginIdleSystemState,
  type PluginIdleUpgradeTarget,
  type PluginIdleUpgradeTrigger,
} from './idleUpgradePolicy.js';
import {
  countRunningPluginEngineTurns,
  hasRunningPluginEngineTurn,
  reconcilePluginHarnesses,
  waitForRevokedByokEngineStops,
  waitForRevokedByokEngineExits,
} from '../cindy-brain/pluginHarnesses.js';
import {
  hasCindyOfficialTrustMetadata,
  isCindyOfficialTrustInfo,
} from '../cindy-brain/GhostManager.js';
import {
  getActiveAppSession,
  peekCommittedAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  type ActiveAppSession,
} from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  GHOST_MANIFEST_MAX_BYTES, readBoundedFileNoFollowWithStat,
} from '../utils/readBoundedFile.js';
import {
  readInstalledGhostManifestSnapshot,
  readInstalledGhostManifestSnapshotAsync,
} from '../installedGhostManifest.js';
import type { GhostBackgroundRefresh } from '../cindy-brain/ghostBackgroundRefresh.js';
import {
  withGhostInstallLock,
  withPluginDeliveryInstallLock,
} from '../cindy-brain/ghostInstallLock.js';
import {
  createPluginLogicalIdentity,
  deliveryNamespaceFields,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  hasDeliveryNamespace,
  installedGhostPhysicalRelId,
  installedGhostLogicalIdentity,
  installedGhostStoragePart,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
  knownDeliveryNamespacesDiffer,
  pluginLedgerRecordKey,
} from '../../shared/pluginIdentity.js';
import { ghostBrokerRedirectPortInstallError } from '../cindy-brain/ghostBrokerRedirectPort.js';
import {
  assertByokAcpBridgePermissions,
  ByokAcpBridgePermissionsError,
  isGhostInstallConsentRequiredError,
  obtainGhostInstallConsent,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPolicy,
  type GhostInstallConsentPrompt,
} from '../cindy-brain/ghostInstallConsent.js';
import type { GhostInstallConsentInitiator } from '../../shared/ghostInstallConsent.js';
import { isPluginMarketPassthroughErrorCode, PluginMarketEndpointUnsupportedError, type PluginMarketApi } from './api.js';
import {
  DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
  PluginMarketRateLimitCooldownError,
  PluginMarketRateLimitTracker,
  extractPluginMarketRateLimitInfo,
  runWithPluginMarketRateLimitHooks,
  type PluginMarketRateLimitEvent,
  type PluginMarketRateLimitHooks,
} from './rateLimit.js';
import { createOrganizationPrefixStore } from './organizationPrefixStore.js';
import { createPluginInstallProgress, type PluginInstallProgress } from './installProgress.js';
import {
  PluginMarketLedger,
  pluginMarketLedgerRevision,
  ghostManifestDigest,
  type PluginMarketInstallationRecord,
  withOrganizationAdopted,
} from './ledger.js';
import {
  installedMarketManifestIdentity,
  installedIdentityMatchesEvidence,
  legacyManifestIdentityMatches,
  verifyInstalledMarketManifest,
  type InstalledMarketManifestIdentity,
} from './installedManifestIdentity.js';
import { discoveredPackageReads, type DiscoveredMarketPlugin } from './sources/discover.js';
import { checkGitPreflight, type GitPreflightResult } from './sources/preflight.js';
import { MarketSourceManager, readOnlyMarketSources } from './sources/index.js';
import {
  createMarketSourceIdOf,
  SOURCE_ID_KEY_DIR,
  type MarketSourceIdOf,
} from './sources/sourceId.js';
import { MarketSourceStore } from './sources/store.js';

const log = createLogger('plugin-market');

function organizationAccessErrorCode(
  error: OrganizationPluginAccessError | undefined,
): string | null {
  if (!error) return null;
  log.warn('organization plugin catalog unavailable', { code: error.code });
  return error.code;
}

function throwListedPluginUnavailable(
  organizationAccessError: OrganizationPluginAccessError | undefined,
): never {
  const code = organizationAccessError?.code;
  if (code && isPluginMarketPassthroughErrorCode(code)) {
    throwIpcError(code, 'Organization plugin catalog is unavailable');
  }
  throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
}

class SilentUpgradeBusyError extends Error {}

class CustomSourceSwitchConsentRequiredError extends Error {
  constructor() {
    super('The marketplace source changed since the installed version and requires user confirmation');
  }
}

function isCustomSourceSwitch(installedSourceId: string | null, candidateSourceId: string | null): boolean {
  return Boolean(installedSourceId && candidateSourceId && installedSourceId !== candidateSourceId);
}
class SilentDefaultInstallCancelledError extends Error {}
class SilentOrganizationDefaultTakeoverSupersededError extends Error {}

const SOURCE_MUTATION_KEY = 'market-sources';
const CUSTOM_ICON_PROJECTION_TOKEN_RE = /^[a-f0-9]{16}$/;
const CUSTOM_MARKET_SNAPSHOT_TIMEOUT_MS = 3_000;
const AUTOMATIC_UPGRADE_RETRY_BASE_MS = 5 * 60 * 1_000;
const AUTOMATIC_UPGRADE_RETRY_MAX_MS = 6 * 60 * 60 * 1_000;
const LOCAL_REFRESH_CONTEXT_TTL_MS = 10 * 60 * 1_000;
const LOCAL_REFRESH_CONTEXT_LIMIT = 8;
const MARKET_COUNT_DEDUCTION_MAX_BATCHES = 10;

function captureMarketOwner(session = getActiveAppSession()): ActiveAppSession {
  if (
    (session.mode !== 'cloud' && session.mode !== 'local') ||
    !session.dataOwnerId ||
    isAppSessionBoundaryPending()
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin market requires a stable app session');
  }
  return session;
}

function canCaptureMarketOwner(): boolean {
  const session = getActiveAppSession();
  return (
    (session.mode === 'cloud' || session.mode === 'local') &&
    Boolean(session.dataOwnerId) &&
    !isAppSessionBoundaryPending()
  );
}

function requireSameMarketOwner(
  expected: ActiveAppSession,
  options: { allowPendingBoundary?: boolean } = {},
): void {
  marketOperation()?.check();
  const current = getActiveAppSession();
  if (
    (!options.allowPendingBoundary && isAppSessionBoundaryPending()) ||
    current.mode !== expected.mode ||
    current.dataOwnerId !== expected.dataOwnerId ||
    current.generation !== expected.generation
  ) {
    throwIpcError('PRECONDITION_FAILED', 'The active account changed during the Plugin operation');
  }
}

function visiblePluginsForOwner(
  owner: ActiveAppSession,
  plugins: readonly VisiblePluginSummary[],
): VisiblePluginSummary[] {
  return owner.mode === 'local'
    ? plugins.filter((plugin) => plugin.scope === 'public')
    : [...plugins];
}

function requirePluginVisibleForOwner(
  owner: ActiveAppSession,
  plugin: VisiblePluginSummary | VisiblePluginDetail,
): void {
  if (owner.mode === 'local' && plugin.scope !== 'public') {
    throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
  }
}

async function yieldMarketReconciliation(owner: ActiveAppSession): Promise<void> {
  await yieldToEventLoop();
  requireSameMarketOwner(owner);
}

function findCachedMarketInstallation(
  ports: PluginMarketServicePorts,
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
): InstalledGhost | undefined {
  const manager = ports.getGhostManager();
  const expectedNamespace = hasDeliveryNamespace(plugin) ? plugin.namespace : null;
  if (typeof manager.findInstalledInstance === 'function') {
    const candidates = new Set<string>([plugin.ghostId]);
    if (isValidGhostId(plugin.ghostId)) {
      try {
        candidates.add(pluginInstallStoragePart(pluginNewInstallRelId(
          createPluginLogicalIdentity(expectedNamespace, plugin.ghostId),
        )));
      } catch { }
    }
    for (const candidate of candidates) {
      let exact: InstalledGhost | undefined;
      try { exact = manager.findInstalledInstance(candidate); } catch { }
      if (exact && exact.namespace === expectedNamespace && exact.manifest.id === plugin.ghostId) return exact;
    }
  }
}

export function installedGhostMatchingMarketPluginNow(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
  ports: PluginMarketServicePorts = desktopMarketFactory().ports(),
): InstalledGhost | undefined {
  return findCachedMarketInstallation(ports, plugin) ?? installedGhostMatchingMarketPlugin(plugin, listMarketInstallations(ports));
}


function serverInstallation(ledger: PluginMarketLedger, plugin: VisiblePluginSummary): PluginMarketInstallationRecord | null {
  return snapshotInstallation({ installations: ledger.read().installations }, plugin) ?? null;
}

function removalIdentity(
  removal: PluginRemovalNotice,
  installations: Readonly<Record<string, PluginMarketInstallationRecord>>,
): PluginRemovalNotice | null {
  if (hasDeliveryNamespace(removal) || removal.scope !== 'organization') return removal;
  const matches = Object.values(installations).filter((record) =>
    typeof record.namespace === 'string' &&
    record.pluginId === removal.pluginId &&
    record.ghostId === removal.ghostId &&
    record.scope === 'organization' &&
    record.organizationId === removal.organizationId,
  );
  if (matches.length > 1) return null;
  return matches.length === 1 ? { ...removal, namespace: matches[0]!.namespace } : removal;
}

function snapshotGhost(
  local: LocalInstallSnapshot,
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
): InstalledGhost | undefined {
  const ghosts = isSimulatorMigrationTarget(plugin)
    ? [...(local.ghostsById.get(plugin.ghostId) ?? []), ...(local.ghostsById.get(LEGACY_SIMULATOR_ID) ?? [])]
    : isLegacySimulatorListing(plugin)
      ? [...(local.ghostsById.get(plugin.ghostId) ?? []), ...(local.ghostsById.get(SIMULATOR_ID) ?? [])]
    : local.ghostsById.get(plugin.ghostId) ?? [];
  if (!isValidGhostId(plugin.ghostId)) {
    return ghosts[0];
  }
  return installedGhostMatchingMarketPlugin(plugin, ghosts);
}

function snapshotManifestIdentity(
  local: LocalInstallSnapshot,
  ghost: InstalledGhost | undefined,
): InstalledMarketManifestIdentity | null {
  if (!ghost) return null;
  return local.manifestIdentityByStoragePart.get(installedGhostStoragePart(ghost)) ?? null;
}

function legacyOrganizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(plugin: T, local: LocalInstallSnapshot): T {
  return compat.legacyOrganizationDeliveryTarget(plugin, local.ghostsById.get(plugin.ghostId) ?? [],
    local.installedRecordsByGhostId.get(plugin.ghostId) ?? [], ghost => snapshotManifestIdentity(local, ghost));
}

function trustedOrganizationNamespace(
  ports: PluginMarketServicePorts,
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  owner: ActiveAppSession,
): string | undefined {
  const auth = ports.getAuthState();
  if (
    owner.mode !== 'cloud' || isAppSessionBoundaryPending() ||
    !auth.isAuthenticated || auth.mode !== owner.mode ||
    auth.dataOwnerId !== owner.dataOwnerId || auth.ownerGeneration !== owner.generation ||
    auth.user?.membershipKind !== 'org' || auth.user.orgId !== plugin.organizationId ||
    !isValidPluginNamespace(auth.user.orgSlug)
  ) return undefined;
  return auth.user.orgSlug;
}

function verifiedByokBindings(
  ports: PluginMarketServicePorts,
  owner: ActiveAppSession,
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  bindingId: string,
): ByokProvider[] {
  const directory = readByokPluginDirectory();
  const namespace = trustedOrganizationNamespace(ports, plugin, owner);
  if (!directory.live || !directory.authoritative || plugin.scope !== 'organization' || namespace === undefined
    || (hasDeliveryNamespace(plugin) && plugin.namespace !== namespace)
    || directory.organizationId !== plugin.organizationId) return [];
  return directory.providers.filter(provider => !provider.invalidPluginEngine && provider.pluginEngine?.ghostId === plugin.ghostId
    && matchesByokBindingId({ pluginId: plugin.id, byokBindingId: bindingId }, provider.pluginEngine.pluginId));
}

function acceptsByokBinding(ports: PluginMarketServicePorts, owner: ActiveAppSession, plugin: VisiblePluginSummary | VisiblePluginDetail, bindingId = plugin.id): boolean {
  return verifiedByokBindings(ports, owner, plugin, bindingId).some(hasEligibleByokPluginBinding);
}

function retainedInvalidBindingProviderIds(record: PluginMarketInstallationRecord): string[] {
  const directory = readByokPluginDirectory();
  if (!directory.authoritative || directory.organizationId !== record.organizationId) return [];
  return directory.providers.filter(provider => provider.invalidPluginEngine
    && record.byokBindingProviderIds?.includes(provider.id) && referencesByokBinding([provider], record)).map(provider => provider.id);
}

function organizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  ports: PluginMarketServicePorts,
  plugin: T, local: LocalInstallSnapshot, owner = getActiveAppSession(),
): T {
  const target = legacyOrganizationDeliveryTarget(plugin, local);
  return compat.organizationDeliveryTarget(target, local.ghosts, () => trustedOrganizationNamespace(ports, target, owner));
}

type ServerSourceReplacementMode =
  'preserve-existing-source' | 'user-requested-source-change' | 'organization-default-takeover';

interface OrganizationDefaultTakeoverFacts {
  summary: VisiblePluginSummary;
  currentOrganization: PluginCurrentOrganization | null | undefined;
  uniqueGhostId: boolean;
  installed: InstalledGhost;
  record: PluginMarketInstallationRecord | null;
  installOrigin: 'manual' | 'agent-forge';
  runtimeAvailable: boolean;
  optedOut: boolean;
  builtinRemoved: boolean;
  busy: boolean;
}

export function organizationDefaultTakeoverEligibility(
  facts: OrganizationDefaultTakeoverFacts,
): { eligible: true } | { eligible: false; reason: string } {
  const { summary, currentOrganization, installed, record } = facts;
  const prefix = currentOrganization?.pluginPrefix;
  if (
    !summary.defaultInstall ||
    summary.scope !== 'organization' ||
    !currentOrganization ||
    summary.organizationId !== currentOrganization.organizationId
  ) {
    return { eligible: false, reason: 'not-current-organization-default' };
  }
  if (facts.record && knownDeliveryNamespacesDiffer(summary, facts.record)) {
    return { eligible: false, reason: 'cross-namespace' };
  }
  if (hasDeliveryNamespace(summary)) {
    if (typeof summary.namespace !== 'string' || !isValidPluginNamespace(summary.namespace) ||
        (currentOrganization.orgSlug !== undefined && currentOrganization.orgSlug !== summary.namespace) ||
        !hasDeliveryNamespace(installed) || installed.namespace !== summary.namespace) {
      return { eligible: false, reason: 'cross-namespace' };
    }
  } else if (hasDeliveryNamespace(installed) || typeof prefix !== 'string' ||
      !PLUGIN_PREFIX_PATTERN.test(prefix) || !summary.ghostId.startsWith(`${prefix}-`)) {
    return { eligible: false, reason: 'not-current-organization-default' };
  }
  if (!facts.uniqueGhostId && !hasDeliveryNamespace(summary)) {
    return { eligible: false, reason: 'duplicate-ghost-id' };
  }
  if (!facts.runtimeAvailable) return { eligible: false, reason: 'runtime-unavailable' };
  if (facts.optedOut) return { eligible: false, reason: 'explicit-opt-out' };
  if (facts.builtinRemoved && summary.namespace == null) {
    return { eligible: false, reason: 'builtin-tombstone' };
  }
  if (facts.busy) return { eligible: false, reason: 'busy' };
  if (installed.approval.state !== 'approved') {
    return { eligible: false, reason: 'unapproved-install' };
  }
  if (facts.installOrigin === 'agent-forge') {
    return { eligible: false, reason: 'forge-install' };
  }
  if (!record || !record.installed) return { eligible: true };
  if (
    record.installed &&
    record.pluginId === summary.id &&
    (record.source === 'market' || record.source === 'legacy-adopted') &&
    (!serverRecordMatchesInstalledGhost(summary.id, installed, record) ||
      !serverRecordMatchesSummaryRoute(summary, record))
  ) {
    return { eligible: true };
  }
  return { eligible: false, reason: 'protected-source' };
}

function legacyRecordFrom(
  plugin: VisiblePluginSummary,
  ghost: InstalledGhost,
  identity: InstalledMarketManifestIdentity,
): PluginMarketInstallationRecord {
  return {
    pluginId: plugin.id,
    ghostId: plugin.ghostId,
    releaseId: `legacy-unresolved:${ghost.manifest.version}`,
    version: ghost.manifest.version,
    sha256: 'legacy-unverified',
    scope: plugin.scope,
    organizationId: plugin.organizationId,
    source: 'legacy-adopted',
    installed: true,
    updatedAt: new Date().toISOString(),
    manifestDigest: identity.legacyManifestDigest,
    rawManifestSha256: identity.rawManifestSha256,
    ...deliveryNamespaceFields(plugin),
  };
}

function ghostIdCounts(plugins: readonly VisiblePluginSummary[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const plugin of plugins) {
    counts.set(plugin.ghostId, (counts.get(plugin.ghostId) ?? 0) + 1);
  }
  return counts;
}

function isGhostBusyByRuntimeId(ports: PluginMarketServicePorts, runtimeId: string): boolean {
  const effects = requireDesktopEffects(ports);
  return (
    effects.hasPendingGhostCalls(runtimeId) ||
    effects.hasRunningGhostErrand(runtimeId) ||
    effects.hasRunningGhostCindyWork(runtimeId) ||
    hasRunningPluginEngineTurn(runtimeId) ||
    (typeof effects.hasAdditionalGhostActivity === 'function' && effects.hasAdditionalGhostActivity(runtimeId))
  );
}

function isGhostBusy(
  ports: PluginMarketServicePorts,
  plugin: { ghostId: string; namespace?: string | null },
  ghosts: readonly InstalledGhost[],
): boolean {
  const ghost = installedGhostMatchingMarketPlugin(plugin, ghosts);
  const runtimeId = ghost ? installedGhostStoragePart(ghost) : plugin.ghostId;
  return isGhostBusyByRuntimeId(ports, runtimeId);
}

export interface PluginIdleUpgradeRuntimeConfig {
  readSyncGlobalBusy: () => boolean;
  readAsyncGlobalBusy: () => Promise<boolean>;
  readPluginLastActivityAt: (runtimeId: string) => number | null;
  readPluginLastAutonomousActivityAt?: (runtimeId: string) => number | null;
  readSystemIdle: (thresholdSeconds: number) => {
    idleState: PluginIdleSystemState;
    idleTimeSeconds: number;
  };
  now?: () => number;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  pollIntervalMs?: number;
  quietPeriodMs?: number;
  recentUseCooldownMs?: number;
  autonomousGraceMs?: number;
  resumeCooldownMs?: number;
  statefulSystemIdleSeconds?: number;
  runDrain?: (drain: () => Promise<void>) => Promise<void>;
  isWriteHeld?: () => boolean;
}

const DEFERRED_MANUAL_UPGRADE_POLL_MS = 5_000;

type DeferredManualUpgradeEntry = {
  key: string;
  owner: ActiveAppSession;
  ownerKey: string;
  pluginId: string;
  releaseId: string;
  contentKey?: string;
  runtimeId: string;
  kind: 'server' | 'custom';
  tempPath: string;
  pluginName: string;
  progress?: PluginInstallProgress;
  commit(assertCurrent: () => void): Promise<unknown>;
};

class DeferredManualUpgradeBusyError extends Error {}

type PendingIdleUpgradeEntry = PluginIdleUpgradeTarget & {
  owner: ActiveAppSession;
  pluginId: string;
} & (
  | {
      kind: 'server';
      summary: VisiblePluginSummary;
    }
  | {
      kind: 'organization-default';
      summary: VisiblePluginSummary;
      currentOrganization: PluginCurrentOrganization | null | undefined;
      uniqueIdentity: boolean;
    }
  | {
      kind: 'custom';
      marketName: string;
      ghostId: string;
      releaseId: string;
      manifest: GhostManifest;
    }
);

interface RemoteOperationEvidence {
  operationId: string;
  controller: string;
  keyId: string;
  placed?: {
    ledger: PluginMarketLedger;
    record: PluginMarketInstallationRecord;
    binding: NonNullable<PluginMarketInstallationRecord['remoteOperationBinding']>;
  };
}

function stageRemoteOperationBinding(
  evidence: RemoteOperationEvidence | null | undefined,
  ledger: PluginMarketLedger,
  record: PluginMarketInstallationRecord,
  installed: InstalledGhost,
): void {
  if (!evidence || installed.approval?.state !== 'approved' || typeof record.rawManifestSha256 !== 'string') return;
  evidence.placed = {
    ledger,
    record,
    binding: {
      operationId: evidence.operationId,
      controller: evidence.controller,
      keyId: evidence.keyId,
      rawManifestSha256: record.rawManifestSha256,
      approval: ghostInstallApprovalToken(installed.approval),
    },
  };
}

interface CustomMarketEntry {
  config: MarketSourceConfig;
  plugin: DiscoveredMarketPlugin;
  iconKey: string | null;
  sourceIdentity: PluginMarketSourceIdentity | null;
  sourceId: string | null;
  sourceIds: CustomSourceIds;
}

interface CustomMarketDiscovery {
  entries: CustomMarketEntry[];
  unavailableSourceNames: string[];
}

interface CustomMarketDiscoveryProgress {
  entries: CustomMarketEntry[];
  settledSourceNames: Set<string>;
  unavailableSourceNames: Set<string>;
}

export interface PluginMarketSnapshotOptions {
  legacyCatalog?: boolean;
  trigger?: 'owner-ready' | 'foreground' | 'resume' | 'periodic' | 'background' | 'catalog-query';
  discoveryOnly?: boolean;
  includeAttentionIdentity?: boolean;
  deferReconciliation?: boolean;
  onDeferredReconciliationSettled?: () => void;
  onDefaultReconciliationOutcome?: (outcome: 'completed' | 'failed') => void;
  customSourcesOnly?: boolean;
  onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
  onConsentHoldsChanged?: () => void;
}

export interface PluginMarketInstallContext {
  consent: { prompt: GhostInstallConsentPrompt; initiator: GhostInstallConsentInitiator };
  installSource?: 'agent_recommendation' | 'migration_restore';
  installInitiator?: PluginInstallInitiator;
  agentSource?: PluginAgentSource;
  installReporter?: PluginMarketInstallReporter | null;
  remoteOperation?: { operationId: string; controller: string };
  assertCurrent?: () => void;
  assertScope?: () => void;
  onProgress?: (progress: PluginMarketInstallProgress) => void;
}

export type PluginMarketInstallReporter = NonNullable<ReturnType<
  NonNullable<PluginMarketServicePorts['desktopEffects']>['capturePluginInstallationReporter']
>>;

type InstallationAttribution = {
  report: PluginMarketInstallReporter['report'];
  dimensions: Omit<PluginInstallAttribution, 'behavior'>;
  legacySource?: PluginInstallSource;
};

/* eslint-disable no-control-regex */
function stripDirectionalControls(text: string): string {
  return text.replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    '',
  );
}
/* eslint-enable no-control-regex */

async function readInstalledMarketManifestIdentityAsync(
  dir: string,
): Promise<InstalledMarketManifestIdentity | null> {
  const result = await readInstalledGhostManifestSnapshotAsync(dir, GHOST_MANIFEST_MAX_BYTES);
  return result.ok ? installedMarketManifestIdentity(result.snapshot) : null;
}

function readInstalledMarketManifestIdentity(
  dir: string,
): InstalledMarketManifestIdentity | null {
  const result = readInstalledGhostManifestSnapshot(dir, GHOST_MANIFEST_MAX_BYTES);
  return result.ok ? installedMarketManifestIdentity(result.snapshot) : null;
}

function customMarketIconPath(plugin: DiscoveredMarketPlugin): string | null {
  const icon = plugin.manifest.icon;
  if (!isSafeGhostRelativePath(icon)) return null;
  return path.join(plugin.dir, ...icon.split('/'));
}

function customMarketIconSourceToken(owner: ActiveAppSession, config: MarketSourceConfig): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        owner.mode,
        owner.dataOwnerId,
        owner.generation,
        config.name,
        marketSourceKey(config.source),
        config.addedAt,
      ]),
    )
    .digest('hex')
    .slice(0, PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH);
}

async function customMarketIconKey(
  owner: ActiveAppSession,
  config: MarketSourceConfig,
  plugin: DiscoveredMarketPlugin,
  projectionToken: string,
  openedIconStat?: fs.BigIntStats,
): Promise<string | null> {
  const iconPath = customMarketIconPath(plugin);
  if (iconPath === null || !CUSTOM_ICON_PROJECTION_TOKEN_RE.test(projectionToken)) {
    return null;
  }
  let iconFingerprint: string;
  let projectionUncertain = false;
  try {
    const reads = discoveredPackageReads.get(plugin);
    let stat: fs.BigIntStats;
    if (reads) {
      stat = reads.file(iconPath);
    } else {
      const realIconPath = await fs.promises.realpath(iconPath);
      const relativeToPlugin = path.relative(plugin.dir, realIconPath);
      if (relativeToPlugin === '..' || relativeToPlugin.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToPlugin)) return null;
      stat = openedIconStat ?? await fs.promises.lstat(iconPath, { bigint: true });
    }
    if (openedIconStat && (stat.dev !== openedIconStat.dev || stat.ino !== openedIconStat.ino ||
        stat.ctimeNs !== openedIconStat.ctimeNs)) return null;
    iconFingerprint = `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    projectionUncertain = !isDeterministicLocalIconReadFailure(error);
    iconFingerprint = `unreadable:${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}`;
  }
  const digest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        owner.mode,
        owner.dataOwnerId,
        owner.generation,
        config.name,
        marketSourceKey(config.source),
        config.addedAt,
        config.lastRevision,
        plugin.ghostId,
        plugin.version,
        ghostManifestDigest(plugin.manifest),
        iconFingerprint,
        projectionToken,
      ]),
    )
    .digest('hex');
  const digestHead = digest[0] ?? '2';
  const stableHead = projectionUncertain
    ? '1'
    : digestHead === '0' || digestHead === '1'
      ? '2'
      : digestHead;
  return `${stableHead}${customMarketIconSourceToken(owner, config)}${projectionToken}${digest.slice(0, 31)}`;
}

function localIconMissing(request: PluginMarketLocalIconRequest): PluginMarketLocalIconResult {
  return { ...request, status: 'missing' };
}

function localIconRetryable(request: PluginMarketLocalIconRequest): PluginMarketLocalIconResult {
  return { ...request, status: 'retryable' };
}

function isDeterministicLocalIconReadFailure(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP';
}



function serverRecordMatchesInstalledGhost(pluginId: string, ghost: InstalledGhost, record: PluginMarketInstallationRecord | null,
  identity = readInstalledMarketManifestIdentity(ghost.dir)) {
  return compat.serverRecordMatchesInstalledGhost(pluginId, ghost, record, identity);
}

function serverRecordMatchesDelivery(ports: PluginMarketServicePorts, plugin: VisiblePluginSummary, ghost: InstalledGhost, record: PluginMarketInstallationRecord | null,
  identity = readInstalledMarketManifestIdentity(ghost.dir)) {
  return compat.serverRecordMatchesDelivery(plugin, ghost, record, identity, () => ports.getGhostManager());
}

function seededBuiltinYieldsToRelease(ports: PluginMarketServicePorts, plugin: VisiblePluginSummary, ghost: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null | undefined) {
  return compat.seededBuiltinYieldsToRelease(plugin, ghost, record, () => ports.getGhostManager(), (id, version) => ports.builtinSeedYieldsToStoreVersion(id, version));
}

function validateServerInstallSource(
  ports: PluginMarketServicePorts,
  plugin: VisiblePluginSummary,
  installed: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null,
  mode: ServerSourceReplacementMode,
  identity?: InstalledMarketManifestIdentity | null,
): boolean {
  if (!installed) return false;
  const matchesDelivery = serverRecordMatchesDelivery(ports, plugin, installed, record, identity);
  const sourceChanged = !matchesDelivery && mode !== 'preserve-existing-source';
  if (!sourceChanged && !matchesDelivery && !seededBuiltinYieldsToRelease(ports, plugin, installed, record)) {
    throwIpcError('ALREADY_EXISTS', 'A local Plugin already uses this Plugin ID');
  }
  if (
    installed.approval.state === 'approved' &&
    isPluginDowngrade(plugin.currentRelease.version, installed) &&
    (!sourceChanged || seededBuiltinYieldsToRelease(ports, plugin, installed, record))
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin downgrade is not allowed');
  }
  return sourceChanged;
}

function seedShadowsInstalledRelease(
  ports: PluginMarketServicePorts,
  plugin: VisiblePluginSummary,
  ghost: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null | undefined,
): boolean {
  if (!ghost || !record || record.releaseId !== plugin.currentRelease.id) return false;
  const evidence = ports.getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost));
  return Boolean(
    evidence?.packageSha256 &&
    evidence.packageSha256 !== record.sha256 &&
    seededBuiltinYieldsToRelease(ports, plugin, ghost, record),
  );
}

function canBackfillOfficialCindyGithubTrust(
  record: PluginMarketInstallationRecord,
  installed: InstalledGhost,
): boolean {
  return (
    record.installed &&
    record.source === 'market' &&
    record.scope === 'public' &&
    record.namespace == null &&
    record.manifestDigest !== undefined &&
    installed.approval.state === 'approved' &&
    (!isCindyOfficialTrustInfo(installed.trust) || !hasCindyOfficialTrustMetadata(installed.dir)) &&
    serverRecordMatchesInstalledGhost(record.pluginId, installed, record)
  );
}

function sameMarketInstallation(
  current: PluginMarketInstallationRecord,
  expected: PluginMarketInstallationRecord,
): boolean {
  return (
    current.pluginId === expected.pluginId &&
    current.releaseId === expected.releaseId &&
    current.version === expected.version &&
    current.sha256 === expected.sha256 &&
    current.manifestDigest === expected.manifestDigest &&
    current.rawManifestSha256 === expected.rawManifestSha256
  );
}

function sameDisconnectedMarketInstallation(
  current: PluginMarketInstallationRecord | null,
  expected: PluginMarketInstallationRecord,
): current is PluginMarketInstallationRecord {
  return Boolean(
    current
    && !current.installed
    && current.pluginId === expected.pluginId
    && current.ghostId === expected.ghostId
    && current.releaseId === expected.releaseId
    && current.version === expected.version
    && current.sha256 === expected.sha256
    && current.scope === expected.scope
    && current.organizationId === expected.organizationId
    && current.source === expected.source
    && current.updatedAt === expected.updatedAt
    && current.sourceKey === expected.sourceKey
    && current.manifestDigest === expected.manifestDigest
    && current.rawManifestSha256 === expected.rawManifestSha256,
  );
}

type MarketCatalog = Awaited<ReturnType<PluginMarketApi['listAll']>>;
interface MarketSnapshotFlight {
  promise: Promise<PluginMarketSnapshot>;
  generation: string;
  listeners: Set<PluginMarketSnapshotOptions>;
  outcome: 'completed' | 'failed' | null;
  rateLimited: PluginMarketRateLimitEvent | null;
  deferredSettled: boolean;
  deferredStarted: boolean;
}

function marketOwnerKey(ports: PluginMarketServicePorts, owner: ActiveAppSession): string {
  return JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation, ports.endpoint()]);
}

function listMarketInstallations(ports: PluginMarketServicePorts): InstalledGhost[] {
  if (marketOperation()) {
    marketOperation()!.check();
    const roster = ports.readInitializedGhostUninstallRoster();
    if (!roster) throwIpcError('PRECONDITION_FAILED', 'Plugin installation view is unavailable');
    return roster;
  }
  const manager = ports.getGhostManager();
  let installed: InstalledGhost[];
  try {
    installed = manager.list();
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Plugin installation scan is unavailable');
  }
  if (manager.isInstallationScanComplete?.() === false) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin installation scan is incomplete');
  }
  return installed;
}

function createMarketBackgroundRefresh(ports: PluginMarketServicePorts): GhostBackgroundRefresh {
  if (marketOperation()) {
    const ghosts = listMarketInstallations(ports);
    return {
      async list() { marketOperation()?.check(); return ghosts; },
      async registry() { throwIpcError('PRECONDITION_FAILED', 'Plugin maintenance requires the profile writer'); },
    };
  }
  const manager = ports.getGhostManager();
  const refresh = manager.createBackgroundRefresh();
  return {
    registry: () => refresh.registry(),
    async list() {
      let ghosts: InstalledGhost[];
      try {
        ghosts = await refresh.list();
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation scan is unavailable');
      }
      if (manager.isInstallationScanComplete?.() === false) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation scan is incomplete');
      }
      return ghosts;
    },
  };
}

function catalogReconciliationFingerprint(catalog: MarketCatalog): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    plugins: catalog.plugins.map((plugin) => ({
      id: plugin.id, ghostId: plugin.ghostId, namespace: plugin.namespace,
      scope: plugin.scope, organizationId: plugin.organizationId,
      defaultInstall: plugin.defaultInstall, organizationAdopted: plugin.organizationAdopted === true,
      release: { ...plugin.currentRelease, icon: undefined },
    })).sort((a, b) => a.id.localeCompare(b.id)),
    removals: [...catalog.removals].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
    organization: catalog.currentOrganization,
    organizationAccessError: catalog.organizationAccessError,
  })).digest('hex');
}

interface LocalInstallSnapshot {
  ghosts: readonly InstalledGhost[];
  ghostsById: ReadonlyMap<string, readonly InstalledGhost[]>;
  installations: Readonly<Record<string, PluginMarketInstallationRecord>>;
  installedRecordsByGhostId: ReadonlyMap<string, readonly PluginMarketInstallationRecord[]>;
  manifestIdentityByStoragePart: ReadonlyMap<string, InstalledMarketManifestIdentity | null>;
}

interface PluginMarketRefreshContext {
  installed: GhostBackgroundRefresh;
  identities?: {
    ghosts: readonly InstalledGhost[];
    values: LocalInstallSnapshot['manifestIdentityByStoragePart'];
  };
  onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
}

const EMPTY_LOCAL_INSTALL_SNAPSHOT: LocalInstallSnapshot = {
  ghosts: [],
  ghostsById: new Map(),
  installations: {},
  installedRecordsByGhostId: new Map(),
  manifestIdentityByStoragePart: new Map(),
};

const itemInstallSnapshots = new WeakMap<object, LocalInstallSnapshot>();
const customAttentionContentKeys = new WeakMap<object, string>();

function withInstallSnapshot<T extends object>(item: T, local: LocalInstallSnapshot): T {
  itemInstallSnapshots.set(item, local);
  return item;
}

function carryInstallSnapshot<T extends object>(from: object, to: T): T {
  const local = itemInstallSnapshots.get(from);
  if (local) itemInstallSnapshots.set(to, local);
  return to;
}

function marketInstanceKey(entry: { pluginId: string; ghostId: string; namespace?: string | null }): string {
  return JSON.stringify([entry.pluginId, entry.ghostId, entry.namespace ?? null]);
}

function operationEvidenceByInstance(
  local: LocalInstallSnapshot,
  controllerTag: string,
  keyId: string,
): Map<string, InstalledOperationEvidence> {
  const evidence = new Map<string, InstalledOperationEvidence>();
  for (const record of Object.values(local.installations)) {
    const binding: unknown = record.remoteOperationBinding;
    if (!record.installed || !binding || typeof binding !== 'object' || Array.isArray(binding)) continue;
    const value = binding as Record<string, unknown>;
    if (
      !isPluginMarketOperationId(value.operationId) || value.controller !== controllerTag || value.keyId !== keyId ||
      typeof record.rawManifestSha256 !== 'string' || value.rawManifestSha256 !== record.rawManifestSha256
    ) continue;
    const ghost = snapshotGhost(local, record);
    const identity = ghost ? local.manifestIdentityByStoragePart.get(installedGhostStoragePart(ghost)) : null;
    if (!identity || !verifyInstalledMarketManifest(record, identity)) continue;
    if (typeof value.approval !== 'string' || value.approval !== ghostInstallApprovalToken(ghost!.approval)) continue;
    evidence.set(marketInstanceKey(record), { operationId: value.operationId, ghost: ghost!, record });
  }
  return evidence;
}

function marketPartOlderThanInstances(items: readonly PluginMarketItem[], liveGhosts: readonly InstalledGhost[]): boolean {
  const live: LocalInstallSnapshot = {
    ...EMPTY_LOCAL_INSTALL_SNAPSHOT,
    ghosts: [...liveGhosts],
    ghostsById: indexByGhostId(liveGhosts, (ghost) => ghost.manifest.id),
  };
  return items.some((item) => {
    const local = itemInstallSnapshots.get(item);
    if (!local) return false;
    const now = snapshotGhost(live, item);
    if (!now) return false;
    const then = snapshotGhost(local, item);
    if (!then) return true;
    const a = instanceFactsOf(then), b = instanceFactsOf(now);
    return a.storagePart !== b.storagePart || a.approval !== b.approval || a.version !== b.version;
  });
}

interface InstalledOperationEvidence {
  operationId: string;
  ghost: InstalledGhost;
  record: PluginMarketInstallationRecord;
}

function evidenceStillCurrent(
  evidence: InstalledOperationEvidence,
  ledgerNow: Readonly<Record<string, PluginMarketInstallationRecord>> | null,
  current: InstalledInstanceFacts | undefined | 'unchecked',
): 'current' | 'changed' | 'unverifiable' {
  if (!ledgerNow) return 'unverifiable';
  if (JSON.stringify(ledgerNow[pluginLedgerRecordKey(evidence.record)]) !== JSON.stringify(evidence.record)) return 'changed';
  if (current === 'unchecked') return 'current';
  if (!current) return 'unverifiable';
  const verified = instanceFactsOf(evidence.ghost);
  return current.storagePart === verified.storagePart && current.approval === verified.approval &&
    current.version === verified.version
    ? 'current'
    : 'changed';
}

function instanceFactsOf(ghost: InstalledGhost): InstalledInstanceFacts {
  return {
    storagePart: installedGhostStoragePart(ghost),
    approval: ghostInstallApprovalToken(ghost.approval),
    version: ghost.manifest.version,
  };
}

function mayCarryOperationEvidence(items: readonly PluginMarketItem[]): boolean {
  const bound = new Map<LocalInstallSnapshot, Set<string>>();
  return items.some((item) => {
    if (item.installState !== 'installed' && item.installState !== 'update-available') return false;
    const local = itemInstallSnapshots.get(item);
    if (!local) return false;
    let keys = bound.get(local);
    if (!keys) {
      keys = new Set(Object.values(local.installations)
        .filter((record) => record.installed && record.remoteOperationBinding !== undefined)
        .map(marketInstanceKey));
      bound.set(local, keys);
    }
    return keys.has(marketInstanceKey(item));
  });
}

function indexByGhostId<T>(items: readonly T[], ghostId: (item: T) => string): Map<string, T[]> {
  const indexed = new Map<string, T[]>();
  for (const item of items) {
    const id = ghostId(item);
    const matches = indexed.get(id) ?? [];
    matches.push(item);
    indexed.set(id, matches);
  }
  return indexed;
}

function removalNoticeKey(owner: ActiveAppSession): string {
  return `${owner.mode}:${owner.dataOwnerId}`;
}

export class PluginMarketService {
  private byokBindingFlight: Promise<void> | null = null;
  private byokBindingQueued = false;
  private readonly byokInstallReviews = new Map<string, Promise<void>>();
  private readonly pendingByokExitReconciliations = new Set<string>();
  private readonly snapshotFlights = new Map<string, MarketSnapshotFlight>();
  private readonly officialModelPage = createOfficialModelPager();
  private readonly catalogFlights = new Map<string, { promise: Promise<MarketCatalog>; generation: string }>();
  private readonly localReadFlights = new Map<string, { promise: Promise<LocalInstallSnapshot>; generation: string }>();
  private readonly localRefreshContexts = new Map<string, { context: PluginMarketRefreshContext; lastUsed: number }>();
  private readonly countDeductionMaxBatches = MARKET_COUNT_DEDUCTION_MAX_BATCHES;
  private lastMaintenanceCatalog: { owner: string; fingerprint: string } | null = null;
  private readonly mutations = new Map<string, Promise<unknown>>();
  private readonly customGitRefreshRetries = new Map<string, { failures: number; retryAfter: number }>();
  private ledgerMutation: Promise<void> = Promise.resolve();
  private readonly pendingRemovalNotices = new Map<string, PluginRemovalUserNotice>();
  private readonly automaticUpgradeRetries = new Map<
    string,
    { releaseKey: string; failures: number; retryAfter: number }
  >();
  private attentionDiscoveryGeneration = 0;
  private readonly automaticUpgradeConsentHolds = new Map<
    string,
    { releaseKey: string; contentKey: string; ownerGeneration: number; runtimeId?: string; organization: boolean; discoveryGeneration: number }
  >();
  private consentHoldsChangedListener: (() => void) | null = null;
  private attentionAvailabilityOwnerKey: string | null = null;
  private attentionAvailabilityGenerations = { custom: 0, server: 0, organization: 0 };
  private attentionDiscoveryAppliedGenerations = { custom: 0, server: 0 };
  private unavailableCustomSourceNames = new Set<string>();
  private serverCatalogUnavailable = false;
  private organizationCatalogUnavailable = false;
  private attentionBusyHoldKeys = new Set<string>();
  private attentionBusyTimer: ReturnType<typeof setInterval> | null = null;
  private idleUpgradeCoordinator: PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry> | null = null;
  private idleUpgradeWriteHeld: (() => boolean) | null = null;
  private readonly deferredManualUpgrades = new Map<string, DeferredManualUpgradeEntry>();
  private readonly deferredManualUpgradeInFlight = new Map<string, DeferredManualUpgradeEntry>();
  private deferredManualUpgradeTimer: ReturnType<typeof setInterval> | null = null;
  private customIconProjectionGeneration = crypto
    .randomBytes(PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH / 2)
    .toString('hex');

  private readonly api: PluginMarketApi;
  private readonly ports: PluginMarketServicePorts;

  constructor(
    api: PluginMarketApi | undefined = undefined,
    private readonly ledger = new PluginMarketLedger(() =>
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    ),
    private readonly sourceStore = new MarketSourceStore(() =>
      ownerScopedUserDataPath('plugin-market', 'sources.v1.json'),
    ),
    private readonly rateLimits = new PluginMarketRateLimitTracker(),
    ports?: PluginMarketServicePorts,
  ) {
    if (ports && !api) throwIpcError('PRECONDITION_FAILED', 'An explicit market service needs its own API');
    this.api = api ?? desktopMarketFactory().createApi();
    const runtime = ports ?? desktopMarketFactory().ports();
    this.ports = Object.freeze({
      ...runtime,
      desktopEffects: runtime.desktopEffects && Object.freeze({ ...runtime.desktopEffects }),
    });
  }

  private get effects() {
    return requireDesktopEffects(this.ports);
  }

  private checkReadScope(): void {
    if (this.ports.desktopEffects) return;
    const operation = marketOperation();
    if (!operation) throwIpcError('PRECONDITION_FAILED', 'An authorized market operation is required');
    operation.check();
    const session = captureMarketOwner();
    const auth = this.ports.getAuthState();
    if (!operation.original.document || operation.original.owner !== JSON.stringify([session.mode, session.dataOwnerId, session.generation]) ||
        auth.mode !== session.mode || auth.dataOwnerId !== session.dataOwnerId ||
        auth.ownerGeneration !== session.generation || (session.mode === 'cloud' && !auth.isAuthenticated) ||
        operation.original.serverRoot.replace(/\/+$/, '') !== this.ports.endpoint().replace(/\/+$/, '')) {
      throwIpcError('PRECONDITION_FAILED', 'The market account or server has changed');
    }
  }

  configureIdleUpgradeGate(config: PluginIdleUpgradeRuntimeConfig | null): void {
    requireDesktopEffects(this.ports);
    this.idleUpgradeCoordinator?.dispose();
    if (!config) {
      this.idleUpgradeCoordinator = null;
      this.idleUpgradeWriteHeld = null;
      return;
    }
    this.idleUpgradeWriteHeld = config.isWriteHeld ?? null;
    this.idleUpgradeCoordinator = new PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry>({
      ...config,
      readPluginBusy: id => isGhostBusyByRuntimeId(this.ports, id),
      currentOwnerKey: () =>
        canCaptureMarketOwner() ? marketOwnerKey(this.ports, getActiveAppSession()) : null,
      drainReady: (entries) => {
        const run = () => this.drainIdleAutomaticUpgrades(entries);
        return config.runDrain ? config.runDrain(run) : run();
      },
      log,
    });
  }

  notifyIdleGlobalBusyActivity(): void {
    this.idleUpgradeCoordinator?.notifyGlobalBusyActivity();
    this.reconcileAttentionBusyState(true);
  }

  notifyIdleSystemResume(): void {
    this.idleUpgradeCoordinator?.notifySystemResume();
  }

  notifyIdleScreenLocked(): void {
    this.idleUpgradeCoordinator?.notifyScreenLocked();
  }

  notifyPluginEngineIdle(runtimeId: string): void {
    if (this.deferredManualUpgrades.size > 0) {
      void this.drainDeferredManualUpgrades(runtimeId);
    }
    if (this.idleUpgradeCoordinator && this.idleUpgradeCoordinator.pendingCount() > 0) {
      void this.idleUpgradeCoordinator.tick();
    }
    this.reconcileAttentionBusyState(true);
  }

  setConsentHoldsChangedListener(listener: (() => void) | null): void {
    this.consentHoldsChangedListener = listener;
  }

  notifyIdleOwnerChanged(): void {
    this.idleUpgradeCoordinator?.notifyOwnerChanged();
    this.clearAllDeferredManualUpgrades();
    const active = canCaptureMarketOwner() ? getActiveAppSession() : null;
    let removed = false;
    for (const [key, held] of this.automaticUpgradeConsentHolds) {
      if (
        !active
        || !key.startsWith([active.mode, active.dataOwnerId].join('\u0000') + '\u0000')
        || held.ownerGeneration !== active.generation
      ) {
        this.automaticUpgradeConsentHolds.delete(key);
        removed = true;
      }
    }
    this.attentionAvailabilityOwnerKey = null;
    this.attentionAvailabilityGenerations = { custom: 0, server: 0, organization: 0 };
    this.attentionDiscoveryAppliedGenerations = { custom: 0, server: 0 };
    this.unavailableCustomSourceNames.clear();
    this.serverCatalogUnavailable = false;
    this.organizationCatalogUnavailable = false;
    this.syncAttentionBusyWatcher();
    if (removed) this.consentHoldsChangedListener?.();
  }

  pendingIdleUpgradeCount(): number {
    return this.idleUpgradeCoordinator?.pendingCount() ?? 0;
  }

  pendingManualUpgradeCount(): number {
    return this.deferredManualUpgrades.size;
  }

  async runIdleUpgradeCheck(): Promise<void> {
    requireDesktopEffects(this.ports);
    await this.idleUpgradeCoordinator?.tick();
  }

  private isSameMarketOwner(a: ActiveAppSession, b: ActiveAppSession): boolean {
    return a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
  }

  private completedInstallReleaseId(pluginId: string, owner?: ActiveAppSession): string | undefined {
    if (!canCaptureMarketOwner()) return undefined;
    const active = getActiveAppSession();
    if (owner && !this.isSameMarketOwner(active, owner)) return undefined;
    const record = Object.values(this.ledgerForOwner(active).read().installations)
      .find(item => item.pluginId === pluginId && item.installed);
    return record?.installed ? record.releaseId : undefined;
  }

  private settleCompletedInstallAttention(
    pluginId: string,
    runtimeId?: string,
    releaseId?: string,
    owner?: ActiveAppSession,
  ): void {
    const completedReleaseId = releaseId ?? this.completedInstallReleaseId(pluginId, owner);
    if (completedReleaseId || runtimeId) {
      this.clearCompletedAutomaticUpgradeConsentHolds(pluginId, completedReleaseId, runtimeId, owner);
    }
  }

  settleManualMarketInstall(
    pluginId: string,
    deferred: boolean,
    runtimeId?: string,
    releaseId?: string,
    owner?: ActiveAppSession,
  ): void {
    const active = canCaptureMarketOwner() ? getActiveAppSession() : null;
    const targetOwner = owner ?? active;
    if (!targetOwner) return;
    if (owner && (!active || !this.isSameMarketOwner(active, owner))) {
      if (!deferred) {
        this.clearCompletedAutomaticUpgradeConsentHolds(pluginId, releaseId, runtimeId, owner);
      }
      return;
    }
    const ownerKey = marketOwnerKey(this.ports, targetOwner);
    if (!deferred) {
      this.clearDeferredManualUpgradeForPlugin(pluginId, ownerKey);
      this.settleCompletedInstallAttention(pluginId, runtimeId, releaseId, targetOwner);
    }
    this.idleUpgradeCoordinator?.resolveWhere(
      (pending) => pending.pluginId === pluginId && pending.ownerKey === ownerKey,
    );
  }

  resolvePendingIdleUpgradeByRuntimeId(runtimeId: string): void {
    this.idleUpgradeCoordinator?.resolveWhere((pending) => pending.runtimeId === runtimeId);
  }

  disposeIdleUpgradeGate(): void {
    this.idleUpgradeCoordinator?.dispose();
    this.idleUpgradeCoordinator = null;
    this.idleUpgradeWriteHeld = null;
    this.clearAllDeferredManualUpgrades();
    this.clearAttentionBusyTimer();
    this.attentionBusyHoldKeys.clear();
  }

  private deferredManualUpgradeKey(owner: ActiveAppSession, pluginId: string): string {
    return `${marketOwnerKey(this.ports, owner)}:${pluginId}`;
  }

  private scheduleDeferredManualUpgrade(entry: DeferredManualUpgradeEntry): void {
    const previous = this.deferredManualUpgrades.get(entry.key);
    if (previous) this.removeDeferredManualUpgrade(previous);
    this.deferredManualUpgrades.set(entry.key, entry);
    this.idleUpgradeCoordinator?.resolveWhere((pending) => pending.pluginId === entry.pluginId);
    this.ensureDeferredManualUpgradeTimer();
    this.consentHoldsChangedListener?.();
    log.info('manual Plugin update scheduled after active engine turns finish', {
      pluginId: entry.pluginId,
      runtimeId: entry.runtimeId,
      releaseId: entry.releaseId,
    });
  }

  private removeDeferredManualUpgrade(entry: DeferredManualUpgradeEntry): boolean {
    if (this.deferredManualUpgrades.get(entry.key) !== entry) return false;
    this.deferredManualUpgrades.delete(entry.key);
    if (this.deferredManualUpgradeInFlight.get(entry.key) !== entry) {
      void this.removeDeferredPackage(entry);
    }
    return true;
  }

  private async removeDeferredPackage(entry: DeferredManualUpgradeEntry): Promise<void> {
    await fs.promises.rm(entry.tempPath, { force: true }).catch(() => undefined);
  }

  private clearDeferredManualUpgradeForPlugin(pluginId: string, ownerKey?: string): void {
    let removed = false;
    for (const entry of this.deferredManualUpgrades.values()) {
      if (entry.pluginId === pluginId && (ownerKey === undefined || entry.ownerKey === ownerKey)) {
        removed = this.removeDeferredManualUpgrade(entry) || removed;
      }
    }
    if (this.deferredManualUpgrades.size === 0) this.clearDeferredManualUpgradeTimer();
    if (removed) this.consentHoldsChangedListener?.();
  }

  private clearAllDeferredManualUpgrades(): void {
    const hadEntries = this.deferredManualUpgrades.size > 0;
    for (const entry of this.deferredManualUpgrades.values()) this.removeDeferredManualUpgrade(entry);
    this.clearDeferredManualUpgradeTimer();
    if (hadEntries) this.consentHoldsChangedListener?.();
  }

  private ensureDeferredManualUpgradeTimer(): void {
    if (this.deferredManualUpgradeTimer !== null) return;
    const timer = setInterval(() => {
      void this.drainDeferredManualUpgrades();
    }, DEFERRED_MANUAL_UPGRADE_POLL_MS);
    timer.unref?.();
    this.deferredManualUpgradeTimer = timer;
  }

  private clearDeferredManualUpgradeTimer(): void {
    if (this.deferredManualUpgradeTimer === null) return;
    clearInterval(this.deferredManualUpgradeTimer);
    this.deferredManualUpgradeTimer = null;
  }

  async drainDeferredManualUpgrades(targetRuntimeId?: string): Promise<void> {
    requireDesktopEffects(this.ports);
    if (this.deferredManualUpgrades.size === 0) return;
    const activeOwnerKey = canCaptureMarketOwner() ? marketOwnerKey(this.ports, getActiveAppSession()) : null;
    if (!activeOwnerKey) {
      this.clearAllDeferredManualUpgrades();
      return;
    }
    let droppedStale = false;
    for (const entry of this.deferredManualUpgrades.values()) {
      if (entry.ownerKey !== activeOwnerKey) {
        droppedStale = this.removeDeferredManualUpgrade(entry) || droppedStale;
      }
    }
    if (droppedStale) this.consentHoldsChangedListener?.();
    if (this.deferredManualUpgrades.size === 0) {
      this.clearDeferredManualUpgradeTimer();
      return;
    }
    const candidates = [...this.deferredManualUpgrades.values()].filter(
      (entry) =>
        entry.ownerKey === activeOwnerKey &&
        (!targetRuntimeId || entry.runtimeId === targetRuntimeId) &&
        !this.deferredManualUpgradeInFlight.has(entry.key) &&
        countRunningPluginEngineTurns(entry.runtimeId) === 0,
    );
    for (const entry of candidates) {
      if (this.deferredManualUpgrades.get(entry.key) !== entry ||
          this.deferredManualUpgradeInFlight.has(entry.key) ||
          countRunningPluginEngineTurns(entry.runtimeId) > 0) continue;
      this.deferredManualUpgradeInFlight.set(entry.key, entry);
      const assertCurrent = () => {
        requireSameMarketOwner(entry.owner);
        if (this.deferredManualUpgrades.get(entry.key) !== entry) {
          throwIpcError('PRECONDITION_FAILED', 'Scheduled Plugin update was superseded');
        }
        if (countRunningPluginEngineTurns(entry.runtimeId) > 0) {
          throw new DeferredManualUpgradeBusyError();
        }
      };
      try {
        assertCurrent();
        await entry.commit(assertCurrent);
        this.settleCompletedInstallAttention(entry.pluginId, entry.runtimeId, entry.releaseId, entry.owner);
        if (this.removeDeferredManualUpgrade(entry)) {
          this.idleUpgradeCoordinator?.resolveWhere(
            (pending) => pending.pluginId === entry.pluginId && pending.ownerKey === entry.ownerKey,
          );
          this.consentHoldsChangedListener?.();
        }
        log.info('deferred manual Plugin update completed after active engine turns finished', {
          pluginId: entry.pluginId,
          runtimeId: entry.runtimeId,
          releaseId: entry.releaseId,
        });
      } catch (error) {
        if (error instanceof DeferredManualUpgradeBusyError) continue;
        if (this.removeDeferredManualUpgrade(entry)) {
          entry.progress?.reportDeferredFailure(entry.pluginName);
          this.consentHoldsChangedListener?.();
          log.warn('deferred manual Plugin update cancelled due to state change or error', {
            pluginId: entry.pluginId,
            runtimeId: entry.runtimeId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        this.deferredManualUpgradeInFlight.delete(entry.key);
        if (this.deferredManualUpgrades.get(entry.key) !== entry) await this.removeDeferredPackage(entry);
        if (this.deferredManualUpgrades.size === 0) this.clearDeferredManualUpgradeTimer();
      }
    }
  }

  private assertIdleUpgradeAllowedSync(
    plugin: { ghostId: string; namespace?: string | null },
    ghosts: readonly InstalledGhost[],
    installed: InstalledGhost | null | undefined,
    trigger: PluginIdleUpgradeTrigger,
  ): void {
    const resolved = installed ?? installedGhostMatchingMarketPlugin(plugin, ghosts);
    const runtimeId = resolved ? installedGhostStoragePart(resolved) : plugin.ghostId;
    if (isGhostBusyByRuntimeId(this.ports, runtimeId)) {
      throw new SilentUpgradeBusyError('Plugin is busy');
    }
    if (!this.idleUpgradeCoordinator) return;
    const statefulPlugin = resolved ? isStatefulPluginForIdleUpdate(resolved.manifest) : false;
    const reason = this.idleUpgradeCoordinator.evaluateSyncForCommit(
      { runtimeId, statefulPlugin },
      trigger,
    );
    if (reason !== null) {
      throw new SilentUpgradeBusyError(`Plugin upgrade deferred (${reason})`);
    }
  }

  private rateLimitOwnerKey(owner: ActiveAppSession | null): string {
    return owner ? removalNoticeKey(owner) : 'guest';
  }

  getActiveRateLimitRetryAt(
    owner: ActiveAppSession | null = canCaptureMarketOwner() ? captureMarketOwner() : null,
    baseUrl = this.ports.endpoint(),
  ): number | null {
    return this.rateLimits.getActiveCooldown(this.rateLimitOwnerKey(owner), baseUrl);
  }

  private rateLimitHooks(
    owner: ActiveAppSession | null,
    enforceCooldown: boolean,
  ): PluginMarketRateLimitHooks {
    const ownerKey = this.rateLimitOwnerKey(owner);
    return {
      ...(enforceCooldown ? {
        beforeHop: (resolvedBaseUrl: string) => {
          const activeUntil = this.rateLimits.getActiveCooldown(ownerKey, resolvedBaseUrl);
          if (activeUntil !== null) {
            throw new PluginMarketRateLimitCooldownError(activeUntil, resolvedBaseUrl);
          }
        },
      } : {}),
      onRateLimited: ({ retryAt, servedBaseUrl }) => {
        this.rateLimits.record(ownerKey, servedBaseUrl, retryAt);
      },
    };
  }

  private recordCaughtRateLimit(
    owner: ActiveAppSession | null,
    error: unknown,
    fallbackBaseUrl: string,
  ): PluginMarketRateLimitEvent | null {
    marketOperation()?.check();
    const info = extractPluginMarketRateLimitInfo(error);
    if (!info.isRateLimited) return null;
    if (info.suppressedByCooldown && info.retryAt !== undefined) {
      return { retryAt: info.retryAt, suppressedByCooldown: true };
    }
    const recorded = this.rateLimits.record(
      this.rateLimitOwnerKey(owner),
      info.servedBaseUrl ?? fallbackBaseUrl,
      info.retryAt,
    );
    return {
      retryAt: recorded ?? (Date.now() + DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS),
      suppressedByCooldown: false,
    };
  }

  private automaticUpgradeRetryKey(
    owner: ActiveAppSession,
    source: 'server' | 'custom' | 'organization-default' | 'byok-binding',
    pluginId: string,
  ): string {
    return [owner.mode, owner.dataOwnerId, source, pluginId].join('\u0000');
  }

  private shouldDeferAutomaticUpgrade(retryKey: string, releaseKey: string): boolean {
    const state = this.automaticUpgradeRetries.get(retryKey);
    if (!state) return false;
    if (state.releaseKey !== releaseKey) {
      this.automaticUpgradeRetries.delete(retryKey);
      return false;
    }
    return Date.now() < state.retryAfter;
  }

  private recordAutomaticUpgradeFailure(retryKey: string, releaseKey: string) {
    const previous = this.automaticUpgradeRetries.get(retryKey);
    const failures = previous?.releaseKey === releaseKey ? previous.failures + 1 : 1;
    const delay = Math.min(
      AUTOMATIC_UPGRADE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 16),
      AUTOMATIC_UPGRADE_RETRY_MAX_MS,
    );
    const state = { releaseKey, failures, retryAfter: Date.now() + delay };
    this.automaticUpgradeRetries.set(retryKey, state);
    return state;
  }

  private clearAutomaticUpgradeFailure(retryKey: string, releaseKey: string): void {
    if (this.automaticUpgradeRetries.get(retryKey)?.releaseKey === releaseKey) {
      this.automaticUpgradeRetries.delete(retryKey);
    }
  }

  private isAutomaticUpgradeHeldForConsent(
    retryKey: string,
    releaseKey: string,
    contentKey: string,
    ownerGeneration: number,
  ): boolean {
    const held = this.automaticUpgradeConsentHolds.get(retryKey);
    if (held === undefined) return false;
    if (
      held.releaseKey === releaseKey
      && held.contentKey === contentKey
      && held.ownerGeneration === ownerGeneration
    ) return true;
    this.automaticUpgradeConsentHolds.delete(retryKey);
    this.syncAttentionBusyWatcher();
    this.consentHoldsChangedListener?.();
    return false;
  }

  private holdAutomaticUpgradeForConsent(
    retryKey: string,
    releaseKey: string,
    contentKey: string,
    ownerGeneration: number,
    runtimeId?: string,
    organization = false,
  ): void {
    const held = this.automaticUpgradeConsentHolds.get(retryKey);
    if (
      held?.releaseKey === releaseKey
      && held.contentKey === contentKey
      && held.ownerGeneration === ownerGeneration
      && held.runtimeId === runtimeId
      && held.organization === organization
    ) return;
    this.automaticUpgradeConsentHolds.set(retryKey, {
      releaseKey,
      contentKey,
      ownerGeneration,
      organization,
      discoveryGeneration: ++this.attentionDiscoveryGeneration,
      ...(runtimeId ? { runtimeId } : {}),
    });
    this.syncAttentionBusyWatcher();
    this.consentHoldsChangedListener?.();
  }

  clearUninstalledPluginAttention(runtimeId: string, owner?: ActiveAppSession): void {
    const targetOwner = owner ?? (canCaptureMarketOwner() ? getActiveAppSession() : null);
    if (!targetOwner) return;
    const ownerPrefix = [targetOwner.mode, targetOwner.dataOwnerId].join('\u0000') + '\u0000';
    let removed = false;
    for (const [key, hold] of this.automaticUpgradeConsentHolds) {
      if (
        key.startsWith(ownerPrefix)
        && hold.ownerGeneration === targetOwner.generation
        && hold.runtimeId === runtimeId
      ) {
        this.automaticUpgradeConsentHolds.delete(key);
        removed = true;
      }
    }
    if (removed) {
      this.syncAttentionBusyWatcher();
      this.consentHoldsChangedListener?.();
    }
  }

  private clearCompletedAutomaticUpgradeConsentHolds(
    pluginId: string,
    releaseId?: string,
    runtimeId?: string,
    owner?: ActiveAppSession,
  ): void {
    const targetOwner = owner ?? (canCaptureMarketOwner() ? getActiveAppSession() : null);
    if (!targetOwner) return;
    const ownerPrefix = [targetOwner.mode, targetOwner.dataOwnerId].join('\u0000') + '\u0000';
    let removed = false;
    for (const [key, held] of this.automaticUpgradeConsentHolds) {
      if (!key.startsWith(ownerPrefix) || held.ownerGeneration !== targetOwner.generation) continue;
      const rest = key.slice(ownerPrefix.length).split('\u0000');
      const source = rest[0];
      const heldPluginId = rest.slice(1).join('\u0000');
      const sameRoute = (source === 'server' || source === 'custom' || source === 'organization-default' || source === 'byok-binding')
        && heldPluginId === pluginId
        && releaseId !== undefined
        && held.releaseKey === releaseId;
      const replacedRoute = runtimeId !== undefined && held.runtimeId === runtimeId && heldPluginId !== pluginId;
      if (sameRoute || replacedRoute) {
        this.automaticUpgradeConsentHolds.delete(key);
        removed = true;
      }
    }
    if (removed) {
      this.syncAttentionBusyWatcher();
      this.consentHoldsChangedListener?.();
    }
  }

  private clearAutomaticUpgradeConsentHold(retryKey: string, ownerGeneration: number, releaseKey?: string): void {
    const held = this.automaticUpgradeConsentHolds.get(retryKey);
    if (!held || held.ownerGeneration !== ownerGeneration || (releaseKey !== undefined && held.releaseKey !== releaseKey)) return;
    if (this.automaticUpgradeConsentHolds.delete(retryKey)) {
      this.syncAttentionBusyWatcher();
      this.consentHoldsChangedListener?.();
    }
  }

  private clearAutomaticUpgradeConsentHoldsForPlugin(pluginId: string, owner?: ActiveAppSession): void {
    let removed = false;
    if (owner) {
      for (const source of ['server', 'custom', 'organization-default', 'byok-binding'] as const) {
        const key = this.automaticUpgradeRetryKey(owner, source, pluginId);
        const held = this.automaticUpgradeConsentHolds.get(key);
        if (held?.ownerGeneration === owner.generation && this.automaticUpgradeConsentHolds.delete(key)) {
          removed = true;
        }
      }
    } else {
      for (const key of this.automaticUpgradeConsentHolds.keys()) {
        const parts = key.split('\u0000');
        const source = parts[2];
        const heldPluginId = parts.slice(3).join('\u0000');
        if (
          (source === 'server' || source === 'custom' || source === 'organization-default' || source === 'byok-binding')
          && heldPluginId === pluginId
        ) {
          this.automaticUpgradeConsentHolds.delete(key);
          removed = true;
        }
      }
    }
    if (removed) {
      this.syncAttentionBusyWatcher();
      this.consentHoldsChangedListener?.();
    }
  }

  private clearAutomaticUpgradeConsentHoldsForCustomSource(owner: ActiveAppSession, marketName: string): void {
    const prefix = [owner.mode, owner.dataOwnerId, 'custom'].join('\u0000') + '\u0000';
    let changed = false;
    for (const [key, held] of this.automaticUpgradeConsentHolds) {
      if (!key.startsWith(prefix) || held.ownerGeneration !== owner.generation) continue;
      const pluginId = key.slice(prefix.length);
      if (parseCustomMarketPluginId(pluginId)?.marketName === marketName) {
        this.automaticUpgradeConsentHolds.delete(key);
        changed = true;
      }
    }
    if (
      this.attentionAvailabilityOwnerKey === this.attentionOwnerKey(owner)
      && this.unavailableCustomSourceNames.delete(marketName)
    ) {
      changed = true;
    }
    if (changed) {
      this.syncAttentionBusyWatcher();
      this.consentHoldsChangedListener?.();
    }
  }

  private isAttentionHoldBusy(held: { runtimeId?: string }): boolean {
    return Boolean(
      this.ports.desktopEffects
      && held.runtimeId
      && isGhostBusyByRuntimeId(this.ports, held.runtimeId),
    );
  }

  private clearAttentionBusyTimer(): void {
    if (this.attentionBusyTimer === null) return;
    clearInterval(this.attentionBusyTimer);
    this.attentionBusyTimer = null;
  }

  private syncAttentionBusyWatcher(): void {
    if (!this.ports.desktopEffects || this.automaticUpgradeConsentHolds.size === 0) {
      this.clearAttentionBusyTimer();
      this.attentionBusyHoldKeys.clear();
      return;
    }
    this.reconcileAttentionBusyState(false);
    if (this.attentionBusyTimer !== null) return;
    const timer = setInterval(() => {
      this.reconcileAttentionBusyState(true);
    }, DEFERRED_MANUAL_UPGRADE_POLL_MS);
    timer.unref?.();
    this.attentionBusyTimer = timer;
  }

  private reconcileAttentionBusyState(notify: boolean): void {
    if (!this.ports.desktopEffects || this.automaticUpgradeConsentHolds.size === 0) {
      this.clearAttentionBusyTimer();
      this.attentionBusyHoldKeys.clear();
      return;
    }
    const nextBusy = new Set<string>();
    for (const [key, held] of this.automaticUpgradeConsentHolds) {
      if (this.isAttentionHoldBusy(held)) nextBusy.add(key);
    }
    const changed = nextBusy.size !== this.attentionBusyHoldKeys.size
      || [...nextBusy].some((key) => !this.attentionBusyHoldKeys.has(key));
    this.attentionBusyHoldKeys = nextBusy;
    if (notify && changed) this.consentHoldsChangedListener?.();
  }

  private attentionOwnerKey(owner: ActiveAppSession): string {
    return [owner.mode, owner.dataOwnerId, String(owner.generation)].join('\u0000');
  }

  private serverDefaultInstallUpdateConsent(
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    plugin: VisiblePluginSummary | VisiblePluginDetail,
  ): GhostInstallConsentPolicy {
    const record = serverInstallation(ledger, plugin);
    if (record?.installed && record.byokManaged) {
      return acceptsByokBinding(this.ports, owner, plugin, record.byokBindingId)
        ? { mode: 'exempt', reason: 'byok-binding' } : { mode: 'automatic' };
    }
    if (plugin.defaultInstall !== true) return { mode: 'automatic' };
    try {
      if (ledger.isDefaultInstallSuppressed(this.ports.defaultInstallSubject(owner), plugin.id)) {
        return { mode: 'automatic' };
      }
    } catch {
      return { mode: 'automatic' };
    }
    return { mode: 'exempt', reason: 'server-default-install' };
  }

  private needsDefaultUiRecovery(
    plugin: VisiblePluginSummary,
    binding: ReturnType<PluginMarketService['serverMarketBinding']>,
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
  ): boolean {
    const ghost = binding.ghost;
    return plugin.defaultInstall === true && binding.installState === 'installed' && binding.matchesUpdateRoute &&
      !isPluginDowngrade(plugin.currentRelease.version, ghost) &&
      ghost?.approval.state === 'approved' && ghost.uiCapabilityApproved !== true &&
      pluginHasToolUi(ghost.manifest) && this.ports.isGhostAvailableForActiveSession(plugin.ghostId) &&
      this.ports.getGhostManager().readApprovedInstallOriginStrict(installedGhostPhysicalRelId(ghost)) !== 'agent-forge' &&
      this.serverDefaultInstallUpdateConsent(owner, ledger, plugin).mode === 'exempt';
  }

  private withUpdateConsentHolds(
    items: PluginMarketItem[],
    owner: ActiveAppSession,
    includeAttentionIdentity = false,
  ): PluginMarketItem[] {
    if (!includeAttentionIdentity && this.automaticUpgradeConsentHolds.size === 0 && this.deferredManualUpgrades.size === 0) {
      return items;
    }
    return items.map((item) => {
      if (item.installState !== 'update-available') return item;
      const retryKey = this.automaticUpgradeRetryKey(
        owner,
        item.sourceType === 'server' ? 'server' : 'custom',
        item.pluginId,
      );
      const rawHeld = this.automaticUpgradeConsentHolds.get(retryKey);
      const held = rawHeld?.ownerGeneration === owner.generation ? rawHeld : undefined;
      const scheduled = this.deferredManualUpgrades.get(
        this.deferredManualUpgradeKey(owner, item.pluginId),
      );
      const contentKey = item.sourceType === 'server'
        ? item.releaseId
        : customAttentionContentKeys.get(item);
      const needsConsent = automaticUpdateRequiresConsent(held, item.releaseId, contentKey);
      const isScheduled = scheduled?.releaseId === item.releaseId
        && (scheduled.kind !== 'custom' || scheduled.contentKey === contentKey);
      const includeContentKey = includeAttentionIdentity && contentKey !== undefined;
      if (!needsConsent && !isScheduled && !includeContentKey) return item;
      return carryInstallSnapshot(item, {
        ...item,
        ...(needsConsent ? { updateRequiresConsent: true as const } : {}),
        ...(includeContentKey ? { automaticUpdateContentKey: contentKey } : {}),
        ...(isScheduled ? { updateScheduled: true as const } : {}),
      });
    });
  }

  listAutomaticUpdateAttention(): PluginUpdateAttentionHold[] {
    if (!canCaptureMarketOwner()) return [];
    const owner = getActiveAppSession();
    const prefix = [owner.mode, owner.dataOwnerId].join('\u0000') + '\u0000';
    const holds: PluginUpdateAttentionHold[] = [];
    const sameAvailabilityOwner = this.attentionAvailabilityOwnerKey === this.attentionOwnerKey(owner);
    for (const [key, held] of this.automaticUpgradeConsentHolds) {
      if (!key.startsWith(prefix) || held.ownerGeneration !== owner.generation) continue;
      const rest = key.slice(prefix.length).split('\u0000');
      const source = rest[0];
      const pluginId = rest.slice(1).join('\u0000');
      if (source !== 'server' && source !== 'custom') continue;
      const scheduled = this.deferredManualUpgrades.get(this.deferredManualUpgradeKey(owner, pluginId));
      if (scheduled?.releaseId === held.releaseKey
        && (scheduled.kind !== 'custom' || scheduled.contentKey === held.contentKey)) continue;
      const sourceUnavailable = sameAvailabilityOwner && (source === 'server'
        ? this.serverCatalogUnavailable || (held.organization && this.organizationCatalogUnavailable)
        : this.unavailableCustomSourceNames.has(parseCustomMarketPluginId(pluginId)?.marketName ?? ''));
      holds.push({
        source, pluginId, releaseKey: held.releaseKey, contentKey: held.contentKey,
        ...(this.isAttentionHoldBusy(held) ? { busy: true } : {}),
        ...(sourceUnavailable ? { sourceUnavailable: true } : {}),
      });
    }
    return holds;
  }

  beginAttentionDiscovery(): number | undefined {
    if (this.ports.beginAttentionDiscovery) return this.ports.beginAttentionDiscovery();
    this.attentionDiscoveryGeneration += 1;
    return this.attentionDiscoveryGeneration;
  }

  noteAttentionAvailability(
    owner: ActiveAppSession | null,
    input: {
      unavailableCustomSourceNames?: readonly string[];
      customDiscovery?: CustomMarketDiscovery;
      serverUnavailable?: boolean;
      organizationUnavailable?: boolean;
      discoveredServerPlugins?: readonly VisiblePluginSummary[];
      discoveryGeneration?: number;
    },
  ): void {
    if (!owner) return;
    this.ports.onAttentionAvailability?.(owner, input);
    const unavailableCustom = input.customDiscovery
      ? input.customDiscovery.unavailableSourceNames
      : input.unavailableCustomSourceNames;
    if (
      unavailableCustom === undefined
      && input.serverUnavailable === undefined
      && input.organizationUnavailable === undefined
      && input.customDiscovery === undefined
      && input.discoveredServerPlugins === undefined
    ) return;
    const ownerKey = this.attentionOwnerKey(owner);
    const ownerChanged = this.attentionAvailabilityOwnerKey !== ownerKey;
    if (ownerChanged) {
      this.attentionAvailabilityGenerations = { custom: 0, server: 0, organization: 0 };
      this.attentionDiscoveryAppliedGenerations = { custom: 0, server: 0 };
    }
    const generation = input.discoveryGeneration;
    const accept = (source: 'custom' | 'server' | 'organization', supplied: boolean): boolean => {
      if (!supplied) return false;
      if (generation === undefined) return true;
      if (generation < this.attentionAvailabilityGenerations[source]) return false;
      this.attentionAvailabilityGenerations[source] = generation;
      return true;
    };
    const acceptCustom = accept('custom', unavailableCustom !== undefined);
    const acceptServer = accept('server', input.serverUnavailable !== undefined);
    const acceptOrganization = accept('organization', input.organizationUnavailable !== undefined);
    const acceptDiscovery = (source: 'custom' | 'server', supplied: boolean): boolean => {
      if (!supplied) return false;
      if (generation === undefined) return true;
      if (generation < this.attentionDiscoveryAppliedGenerations[source]) return false;
      this.attentionDiscoveryAppliedGenerations[source] = generation;
      return true;
    };
    const acceptCustomDiscovery = acceptDiscovery('custom', input.customDiscovery !== undefined);
    const acceptServerDiscovery = acceptDiscovery('server', input.discoveredServerPlugins !== undefined);
    const prevCustom = ownerChanged ? new Set<string>() : this.unavailableCustomSourceNames;
    const prevServer = ownerChanged ? false : this.serverCatalogUnavailable;
    const prevOrganization = ownerChanged ? false : this.organizationCatalogUnavailable;
    const nextOrganization = acceptOrganization ? input.organizationUnavailable! : prevOrganization;
    const nextCustom = acceptCustom
      ? new Set(unavailableCustom!)
      : new Set(prevCustom);
    const nextServer = acceptServer
      ? input.serverUnavailable!
      : prevServer;
    const sameCustom = nextCustom.size === prevCustom.size
      && [...nextCustom].every((name) => prevCustom.has(name));
    const sameServer = nextServer === prevServer && nextOrganization === prevOrganization;
    this.attentionAvailabilityOwnerKey = ownerKey;
    this.unavailableCustomSourceNames = nextCustom;
    this.serverCatalogUnavailable = nextServer;
    this.organizationCatalogUnavailable = nextOrganization;
    let pruned = false;
    if (acceptCustomDiscovery && input.customDiscovery !== undefined) {
      const discoveredCustom = new Map<string, { releaseKey: string; contentKey: string }>();
      for (const entry of input.customDiscovery.entries) {
        const pluginId = customMarketPluginId(entry.config.name, entry.plugin.ghostId);
        discoveredCustom.set(pluginId, {
          releaseKey: customMarketReleaseId(entry.config.name, entry.plugin.ghostId, entry.plugin.version),
          contentKey: ghostManifestDigest(entry.plugin.manifest),
        });
      }
      const unavailableSet = new Set(input.customDiscovery.unavailableSourceNames);
      const customPrefix = [owner.mode, owner.dataOwnerId, 'custom'].join('\u0000') + '\u0000';
      for (const [key, held] of this.automaticUpgradeConsentHolds) {
        if (!key.startsWith(customPrefix) || held.ownerGeneration !== owner.generation) continue;
        const pluginId = key.slice(customPrefix.length);
        const marketName = parseCustomMarketPluginId(pluginId)?.marketName;
        if (marketName !== undefined && unavailableSet.has(marketName)) continue;
        const current = discoveredCustom.get(pluginId);
        const observedGeneration = input.discoveryGeneration;
        if (observedGeneration !== undefined && held.discoveryGeneration > observedGeneration) continue;
        if (
          current === undefined
          || current.releaseKey !== held.releaseKey
          || current.contentKey !== held.contentKey
        ) {
          this.automaticUpgradeConsentHolds.delete(key);
          pruned = true;
        }
      }
    }
    if (acceptServerDiscovery && input.discoveredServerPlugins !== undefined) {
      const discoveredServer = new Map<string, string>();
      for (const plugin of input.discoveredServerPlugins) {
        discoveredServer.set(plugin.id, plugin.currentRelease.id);
      }
      const serverPrefix = [owner.mode, owner.dataOwnerId, 'server'].join('\u0000') + '\u0000';
      for (const [key, held] of this.automaticUpgradeConsentHolds) {
        if (!key.startsWith(serverPrefix) || held.ownerGeneration !== owner.generation) continue;
        if (nextOrganization && held.organization) continue;
        const pluginId = key.slice(serverPrefix.length);
        const observedGeneration = input.discoveryGeneration;
        if (observedGeneration !== undefined && held.discoveryGeneration > observedGeneration) continue;
        const currentReleaseId = discoveredServer.get(pluginId);
        if (
          currentReleaseId === undefined
          || currentReleaseId !== held.releaseKey
          || currentReleaseId !== held.contentKey
        ) {
          this.automaticUpgradeConsentHolds.delete(key);
          pruned = true;
        }
      }
    }
    if (pruned) this.syncAttentionBusyWatcher();
    if (sameCustom && sameServer && !pruned) return;
    this.consentHoldsChangedListener?.();
  }

  snapshot(options: PluginMarketSnapshotOptions = {}): Promise<PluginMarketSnapshot> {
    if (this.ports.desktopEffects) return this.requestSnapshot(options);
    if (options.discoveryOnly !== true) throwIpcError('UNSUPPORTED_CAPABILITY', 'Market maintenance is unavailable');
    this.checkReadScope();
    return this.requestSnapshot({ ...options, discoveryOnly: true });
  }

  private installGeneration(): string {
    if (marketOperation() && !this.ports.readInitializedGhostUninstallRoster()) return 'unavailable';
    let ghosts = 0;
    try {
      ghosts = (this.ports.getGhostManager() as { installationRevision?: () => number }).installationRevision?.() ?? 0;
    } catch {
      ghosts = -1;
    }
    return `${pluginMarketLedgerRevision()}:${ghosts}`;
  }

  private loadCatalog(
    owner: ActiveAppSession,
    legacyCatalog = false,
    refresh?: PluginMarketRefreshContext,
    enforceRateLimitCooldown = false,
  ): Promise<MarketCatalog> {
    const key = JSON.stringify([marketOwnerKey(this.ports, owner), legacyCatalog]);
    const generation = this.installGeneration();
    const existing = marketOperation() ? undefined : this.catalogFlights.get(key);
    if (existing && existing.generation === generation) return existing.promise;
    const endpoint = this.ports.endpoint();
    if (enforceRateLimitCooldown) {
      const activeUntil = this.rateLimits.getActiveCooldown(this.rateLimitOwnerKey(owner), endpoint);
      if (activeUntil !== null) {
        return Promise.reject(new PluginMarketRateLimitCooldownError(activeUntil, endpoint));
      }
    }
    const hooks = this.rateLimitHooks(owner, enforceRateLimitCooldown);
    const request = Promise.resolve().then(() => {
      requireSameMarketOwner(owner);
      return runWithPluginMarketRateLimitHooks(hooks, () => {
        if (legacyCatalog) return this.api.listAll();
        return this.loadMaintenanceCatalog(owner, refresh).catch((error: unknown) => {
          if (!(error instanceof PluginMarketEndpointUnsupportedError)) throw error;
          requireSameMarketOwner(owner);
          return this.api.listAll();
        });
      });
    }).catch((error: unknown) => {
      this.recordCaughtRateLimit(owner, error, endpoint);
      throw error;
    });
    const flight = { promise: request, generation };
    if (!marketOperation()) this.catalogFlights.set(key, flight);
    const clear = () => { if (this.catalogFlights.get(key) === flight) this.catalogFlights.delete(key); };
    void request.then(clear, clear);
    return request;
  }

  private async loadMaintenanceCatalog(owner: ActiveAppSession, refresh?: PluginMarketRefreshContext): Promise<MarketCatalog> {
    const plugins = new Map<string, VisiblePluginSummary>();
    const removals = new Map<string, PluginRemovalNotice>();
    let currentOrganization: MarketCatalog['currentOrganization'] = null;
    let organizationAccessError: MarketCatalog['organizationAccessError'];
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = await this.api.defaults(cursor);
      requireSameMarketOwner(owner);
      if (currentOrganization && page.currentOrganization
        && JSON.stringify(currentOrganization) !== JSON.stringify(page.currentOrganization))
        throwIpcError('PRECONDITION_FAILED', 'Plugin organization changed while reading defaults');
      currentOrganization ??= page.currentOrganization;
      organizationAccessError ??= page.organizationAccessError;
      for (const plugin of page.plugins) plugins.set(plugin.id, plugin);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throwIpcError('PRECONDITION_FAILED', 'Plugin default cursor did not advance');
      if (cursor) seen.add(cursor);
    } while (cursor);
    const targets = new Map<string, PluginResolveTarget>();
    const records = this.ledgerForOwner(owner).read().installations;
    const ghosts = refresh ? await refresh.installed.list() : [];
    requireSameMarketOwner(owner);
    const physicalIds = new Set(ghosts.map(ghost => ghost.manifest.id));
    const unknownNamespaces = new Set(ghosts.filter(ghost => ghost.namespace === undefined).map(ghost => ghost.manifest.id));
    const physicalKeys = new Set(ghosts.map(ghost => JSON.stringify([ghost.manifest.id, ghost.namespace])));
    for (const record of Object.values(records)) {
      const physicallyPresent = record.namespace === undefined ? physicalIds.has(record.ghostId)
        : unknownNamespaces.has(record.ghostId) || physicalKeys.has(JSON.stringify([record.ghostId, record.namespace]));
      if ((!record.installed && !physicallyPresent)
        || !isValidPluginResourceId(record.pluginId)) continue;
      targets.set(record.pluginId, { key: record.pluginId, pluginId: record.pluginId });
    }
    for (const ghost of ghosts) {
      if (ghost.namespace === 'local') continue;
      const namespaces = ghost.namespace === undefined
        ? [null, ...(currentOrganization?.orgSlug ? [currentOrganization.orgSlug]
          : isValidPluginNamespace(this.ports.getAuthState().user?.orgSlug) ? [this.ports.getAuthState().user!.orgSlug!] : [])]
        : [ghost.namespace];
      for (const namespace of namespaces) {
        const key = JSON.stringify([ghost.manifest.id, namespace]);
        targets.set(key, { key, ghostId: ghost.manifest.id, namespace });
        if (ghost.manifest.id === LEGACY_SIMULATOR_ID && namespace === null) {
          const renamedKey = JSON.stringify([SIMULATOR_ID, null]);
          targets.set(renamedKey, { key: renamedKey, ghostId: SIMULATOR_ID, namespace: null });
        }
      }
    }
    const entries = [...targets.values()].map((target, index) => ({ ...target, key: String(index) }));
    for (let offset = 0; offset < entries.length; offset += 100) {
      const result = await this.api.resolve(entries.slice(offset, offset + 100));
      requireSameMarketOwner(owner);
      if (currentOrganization && result.currentOrganization
        && JSON.stringify(currentOrganization) !== JSON.stringify(result.currentOrganization))
        throwIpcError('PRECONDITION_FAILED', 'Plugin organization changed while resolving installations');
      currentOrganization ??= result.currentOrganization;
      organizationAccessError ??= result.organizationAccessError;
      for (const row of result.results) if (row.status === 'available') plugins.set(row.plugin.id, row.plugin);
      for (const notice of result.removals) removals.set(notice.pluginId, notice);
    }
    return { plugins: [...plugins.values()], removals: [...removals.values()].filter(row => !plugins.has(row.pluginId)),
      currentOrganization, ...(organizationAccessError ? { organizationAccessError } : {}) };
  }

  private async resolveSummary(pluginId: string): Promise<MarketCatalog> {
    const result = await this.api.resolve([{ key: 'selected', pluginId }]);
    return { plugins: result.results.flatMap(row => row.status === 'available' ? [row.plugin] : []),
      removals: result.removals, currentOrganization: result.currentOrganization,
      ...(result.organizationAccessError ? { organizationAccessError: result.organizationAccessError } : {}) };
  }

  async officialModelPlugins(cursor: unknown = null, active = () => true): Promise<OfficialModelPluginPage> {
    this.checkReadScope();
    if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4_096))
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin catalog cursor');
    this.requireConfigured();
    const endpoint = this.ports.endpoint();
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const assertCurrent = () => {
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
      if (endpoint !== this.ports.endpoint()) throwIpcError('PRECONDITION_FAILED', 'Plugin endpoint changed');
    };
    assertCurrent();
    return this.officialModelPage(cursor, JSON.stringify([endpoint, owner?.dataOwnerId, getActiveAppSession().generation,
      this.ports.locale()]), { catalog: options => this.api.catalog(options), detail: id => this.api.detail(id) }, active, assertCurrent);
  }

  async query(input: PluginMarketQuery = {}): Promise<PluginMarketPage> {
    this.checkReadScope();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin market query');
    if (input.query !== undefined && typeof input.query !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid Plugin query');
    const query = input.query?.trim() ?? '';
    const scope = input.scope ?? 'all';
    const limit = input.limit ?? 12;
    if (typeof query !== 'string' || query.length > 100 || !['all', 'public', 'organization', 'personal', 'custom'].includes(scope)
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || (input.excludeInstalled !== undefined && typeof input.excludeInstalled !== 'boolean')
      || (input.counts !== undefined && typeof input.counts !== 'boolean')
      || (input.sort !== undefined && !isPluginMarketSort(input.sort))
      || (input.cursor !== undefined && input.cursor !== null && (typeof input.cursor !== 'string' || input.cursor.length > 2048)))
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin market query');
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    if (!owner && isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner is changing');
    const endpoint = this.ports.endpoint();
    const assertCurrent = () => {
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
      if (this.ports.endpoint() !== endpoint) throwIpcError('PRECONDITION_FAILED', 'Plugin endpoint changed');
    };
    const sort = scope === 'custom' ? undefined : input.sort;
    const signatureFor = (order?: string) => crypto.createHash('sha256').update(JSON.stringify([
      owner ? marketOwnerKey(this.ports, owner) : 'guest', query, scope, !!input.excludeInstalled, ...(order ? [order] : []),
    ])).digest('hex');
    const signature = signatureFor(sort);
    let state = { signature, serverCursor: null as string | null, serverDone: !endpoint, customOffset: 0,
      sort: undefined as string | undefined };
    if (input.cursor) {
      try {
        const value = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
        if (value.signature !== signature || typeof value.serverDone !== 'boolean'
          || (value.serverCursor !== null && (typeof value.serverCursor !== 'string' || value.serverCursor.length > 1024))
          || (value.sort !== undefined && !isPluginMarketSort(value.sort))
          || !Number.isSafeInteger(value.customOffset) || value.customOffset < 0)
          throwIpcError('INVALID_PARAMS', 'Invalid Plugin market cursor');
        state = value;
      } catch { throwIpcError('INVALID_PARAMS', 'Invalid Plugin market cursor'); }
    }
    const local = owner ? await this.readLocalInstallSnapshot(owner, !input.cursor) : EMPTY_LOCAL_INSTALL_SNAPSHOT;
    assertCurrent();
    const customSourceNames = owner ? this.customSourceNamesSafe(owner) : [];
    const includeCounts = !input.cursor && input.counts !== false;
    if (scope === 'custom' && !includeCounts) state.serverDone = true;
    const discoveryGeneration = this.beginAttentionDiscovery();
    const serverPage = state.serverDone ? null : runWithPluginMarketRateLimitHooks(
      this.rateLimitHooks(owner, false),
      () => this.api.catalog({ scope: scope === 'custom' ? 'all' : scope,
        query: query || undefined, limit: scope === 'custom' ? 1 : limit, cursor: state.serverCursor, counts: includeCounts, ...(sort ? { sort } : {}) }),
    )
      .then(page => ({ page }), error => ({ error }));
    let discovered = !!owner && customSourceNames.length > 0 && (includeCounts || scope === 'custom' || (scope === 'all' && state.serverDone));
    let discovery = discovered ? await this.discoverCustomEntriesBounded(owner!, this.nextCustomIconProjectionGeneration(), customSourceNames)
      : { entries: [], unavailableSourceNames: [] };
    assertCurrent();
    const isInstalled = (item: PluginMarketItem) => item.installState === 'installed' || item.installState === 'update-available';
    const matches = (item: PluginMarketItem) => `${item.name} ${item.description ?? ''} ${item.whenToUse ?? ''} ${item.ghostId} ${item.author ?? ''}`.toLocaleLowerCase().includes(query.toLocaleLowerCase());
    let custom = this.projectCustomItems(discovery.entries, local).filter(item => matches(item) && (!input.excludeInstalled || !isInstalled(item)));
    const items: PluginMarketItem[] = [];
    let counts: PluginMarketCounts | null = null;
    let organizationAccessError: string | null = null;
    let unavailableReason: string | null = null;
    let sortFields: PluginMarketSortFields = {};
    try {
    if (!state.serverDone) {
      const result = (await serverPage)!;
      if ('error' in result) throw result.error;
      const page = result.page;
      assertCurrent();
      if (owner) this.rememberCurrentOrganization(page.currentOrganization);
      organizationAccessError = organizationAccessErrorCode(page.organizationAccessError);
      const visible = owner ? visiblePluginsForOwner(owner, page.plugins) : page.plugins.filter(item => item.scope === 'public');
      if (scope !== 'custom') items.push(...visible.map(plugin => this.toItem(plugin, local)).filter(item => !input.excludeInstalled || !isInstalled(item)));
      if (includeCounts && page.counts) {
        const publicCounts = { ...page.counts };
        delete publicCounts.organizationAdopted;
        const queryCounts: PluginMarketCounts = !owner || owner.mode !== 'cloud'
          ? { ...publicCounts, all: page.counts.public + custom.length, organization: 0, personal: 0, custom: custom.length }
          : { ...page.counts, custom: custom.length, all: page.counts.all + custom.length };
        counts = queryCounts;
        if (input.excludeInstalled && owner) {
          const installedTargets = Object.values(local.installations).filter(record => record.installed && isValidPluginResourceId(record.pluginId))
            .map(record => ({ key: record.pluginId, pluginId: record.pluginId }));
          const targets = [...new Map(installedTargets.map(target => [target.key, target])).values()];
          if (targets.length > this.countDeductionMaxBatches * 100) {
            counts = null;
            log.warn('plugin market installed count deduction skipped', { installedTargets: targets.length });
          } else {
            const deducted = new Set<string>();
            const deduct = (plugin: VisiblePluginSummary) => {
              if (!deducted.has(plugin.id) && isInstalled(this.toItem(plugin, local))) {
                deducted.add(plugin.id);
                queryCounts[plugin.scope]--; queryCounts.all--;
                const group = pluginCatalogPublisherGroup(plugin.scope, plugin.publisherKind);
                if (group && queryCounts[group] !== undefined) queryCounts[group]--;
                if (plugin.organizationAdopted && queryCounts.organizationAdopted !== undefined) queryCounts.organizationAdopted--;
              }
            };
            if (page.legacyQueryPlugins) {
              const installedIds = new Set(targets.map(target => target.pluginId));
              for (const plugin of page.legacyQueryPlugins) if (installedIds.has(plugin.id)
                && (owner.mode === 'cloud' || plugin.scope === 'public')) deduct(plugin);
            } else {
              for (let offset = 0; offset < targets.length; offset += 100) {
                const result = await this.api.resolve(targets.slice(offset, offset + 100), query || undefined);
                assertCurrent();
                for (const row of result.results) if (row.status === 'available' && row.matchesQuery) deduct(row.plugin);
              }
            }
            if (Object.values(queryCounts).some(value => value < 0) || (queryCounts.official ?? 0) + (queryCounts.community ?? 0) > queryCounts.public
              || (queryCounts.organizationAdopted ?? 0) > queryCounts.public)
              throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin query changed while counting installed matches');
          }
        }
      }
      if (page.nextCursor && page.nextCursor === state.serverCursor) throwIpcError('PRECONDITION_FAILED', 'Plugin cursor did not advance');
      if (sort) {
        if (state.serverCursor && state.sort !== page.sort)
          throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin sort cursor changed');
        if (page.sort) sortFields = { sort: page.sort, ...(page.sorts ? { sorts: page.sorts } : {}) };
        state.sort = page.sort;
        state.signature = signatureFor(state.sort ?? DEFAULT_PLUGIN_MARKET_SORT);
      }
      state.serverCursor = page.nextCursor;
      state.serverDone = scope === 'custom' || !page.nextCursor;
    }
    } catch (error) {
      assertCurrent();
      this.recordCaughtRateLimit(owner, error, endpoint);
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : null;
      if (code === 'PLUGIN_NAMESPACE_CLIENT_REQUIRED' || code === 'PLUGIN_NAMESPACE_CONFIG_REQUIRED'
        || code === 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE')
        organizationAccessError = code;
      else if (state.serverCursor && sort && code === 'INVALID_PARAMS'
        && (error as { statusCode?: number }).statusCode === 400)
        throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin sort cursor changed');
      else if (isIpcError(error) || code === 'PLUGIN_LIST_CHANGED') throw error;
      else unavailableReason = 'unavailable';
      state.serverDone = true;
      counts = null;
    }
    if (state.serverDone && (scope === 'all' || scope === 'custom')) {
      if (!discovered && owner && customSourceNames.length) {
        discovery = await this.discoverCustomEntriesBounded(owner, this.nextCustomIconProjectionGeneration(), customSourceNames);
        discovered = true;
        assertCurrent();
        custom = this.projectCustomItems(discovery.entries, local).filter(item => matches(item) && (!input.excludeInstalled || !isInstalled(item)));
      }
      const selected = custom.slice(state.customOffset, state.customOffset + limit - items.length);
      items.push(...selected);
      state.customOffset += selected.length;
    }
    if (includeCounts && counts === null && (scope === 'custom' || !endpoint))
      counts = { all: custom.length, public: 0, organization: 0, personal: 0, custom: custom.length };
    assertCurrent();
    const moreCustom = (scope === 'all' || scope === 'custom') && state.customOffset < custom.length;
    const customCounts = new Map<string, number>();
    for (const item of custom) if (item.sourceMarketName) customCounts.set(item.sourceMarketName, (customCounts.get(item.sourceMarketName) ?? 0) + 1);
    this.noteAttentionAvailability(owner, {
      discoveryGeneration,
      ...(discovered || (owner && customSourceNames.length === 0) ? { customDiscovery: discovery } : {}),
      ...(serverPage !== null ? { serverUnavailable: unavailableReason != null } : {}),
      ...(organizationAccessError || (serverPage && !unavailableReason && (scope === 'all' || scope === 'organization'))
        ? { organizationUnavailable: organizationAccessError !== null } : {}),
    });
    return { items: this.withUpdateConsentHolds(items, owner ?? getActiveAppSession()),
      ...(!unavailableReason ? sortFields : {}),
      nextCursor: !state.serverDone || moreCustom ? Buffer.from(JSON.stringify(state)).toString('base64url') : null,
      counts, customSourceCounts: [...customCounts].map(([name, count]) => ({ name, count })),
      unavailableReason: unavailableReason ?? (!endpoint && !customSourceNames.length ? 'not-configured' : null),
      customSourceNames, unavailableCustomSourceNames: discovery.unavailableSourceNames, organizationAccessError };
  }

  async recommendations(pluginIds?: unknown, publishers: PluginRecommendationPublishers = 'official'): Promise<PluginMarketItem[]> {
    this.checkReadScope();
    const renewalIds = Array.isArray(pluginIds) ? pluginIds : null;
    if (pluginIds !== undefined && (!renewalIds || renewalIds.length > 3 || !renewalIds.every(isValidPluginResourceId))) {
      throwIpcError('INVALID_PARAMS', 'Invalid recommendation Plugin IDs');
    }
    if (renewalIds?.length === 0) return [];
    if (!this.ports.endpoint()) return [];
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const key = owner ? marketOwnerKey(this.ports, owner) : this.ports.endpoint();
    try {
      const plugins = renewalIds
        ? (await this.api.resolve([...new Set<string>(renewalIds)].map((pluginId, index) => ({ key: String(index), pluginId })))).results
          .flatMap(row => row.status === 'available' && isPluginRecommendationSource(row.plugin.scope, row.plugin.publisherKind, publishers) ? [row.plugin] : [])
        : (await this.api.recommendations(publishers)).plugins;
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) return [];
      if (key !== (owner ? marketOwnerKey(this.ports, owner) : this.ports.endpoint())) return [];
      const local = owner ? await this.readLocalInstallSnapshot(owner) : EMPTY_LOCAL_INSTALL_SNAPSHOT;
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) return [];
      if (key !== (owner ? marketOwnerKey(this.ports, owner) : this.ports.endpoint())) return [];
      return plugins.map(plugin => this.toItem(plugin, local));
    } catch (error) {
      if (renewalIds) throw error;
      return [];
    }
  }

  async installedServerMarketRecords(): Promise<Array<{ pluginId: string; ghostId: string; namespace?: string | null }>> {
    this.checkReadScope();
    const owner = captureMarketOwner();
    const local = await this.readLocalInstallSnapshot(owner);
    requireSameMarketOwner(owner);
    return Object.values(local.installations).flatMap((record) => {
      if (!record.installed || (record.source !== 'market' && record.source !== 'legacy-adopted')
        || !isValidPluginResourceId(record.pluginId)) return [];
      const verified = (local.ghostsById.get(record.ghostId) ?? []).find((ghost) =>
        ghost.namespace !== 'local'
        && (record.namespace === undefined || ghost.namespace === undefined || ghost.namespace === record.namespace)
        && serverRecordMatchesInstalledGhost(record.pluginId, ghost, record, snapshotManifestIdentity(local, ghost)));
      if (!verified) return [];
      const namespace = verified.namespace !== undefined ? verified.namespace : record.namespace;
      return [{ pluginId: record.pluginId, ghostId: record.ghostId, ...(namespace !== undefined ? { namespace } : {}) }];
    });
  }

  async lookup(ghostIds: string[]): Promise<PluginMarketSnapshot> {
    this.checkReadScope();
    if (!Array.isArray(ghostIds) || ghostIds.length > 100 || ghostIds.some(id => !isValidGhostId(id)))
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin identities');
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const check = () => { if (owner) requireSameMarketOwner(owner); else if (canCaptureMarketOwner()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed'); };
    const namespaces: Array<string | null> = [null];
    let nextTargetKey = 0;
    const orgSlug = this.ports.getAuthState().user?.orgSlug;
    if (owner?.mode === 'cloud' && isValidPluginNamespace(orgSlug)) namespaces.push(orgSlug);
    const targets = [...new Set(ghostIds)].flatMap(ghostId => namespaces.map(namespace => ({
      key: String(nextTargetKey++), ghostId, namespace,
    })));
    const local = owner ? await this.readLocalInstallSnapshot(owner) : EMPTY_LOCAL_INSTALL_SNAPSHOT;
    check();
    const items: PluginMarketItem[] = [];
    let organizationAccessError: string | null = null;
    let unavailableReason: string | null = null;
    const discoveryGeneration = this.beginAttentionDiscovery();
    if (this.ports.endpoint()) {
      try {
      for (let offset = 0; offset < targets.length;) {
        const batch = targets.slice(offset, offset + 100);
        const response = await this.api.resolve(batch);
        offset += batch.length;
        check();
        organizationAccessError ??= organizationAccessErrorCode(response.organizationAccessError);
        const resolvedNamespace = response.currentOrganization?.orgSlug;
        if (owner?.mode === 'cloud' && isValidPluginNamespace(resolvedNamespace) && !namespaces.includes(resolvedNamespace)) {
          namespaces.push(resolvedNamespace);
          for (const ghostId of new Set(ghostIds)) targets.push({ key: String(nextTargetKey++), ghostId, namespace: resolvedNamespace });
        }
        for (const row of response.results) if (row.status === 'available') {
          if (owner) requirePluginVisibleForOwner(owner, row.plugin);
          else if (row.plugin.scope !== 'public') continue;
          items.push(this.toItem(row.plugin, local));
        }
      }
      } catch (error) {
        check();
        unavailableReason = error instanceof Error ? error.message : String(error);
      }
    }
    const customSourceNames = owner ? this.customSourceNamesSafe(owner) : [];
    const custom = owner ? await this.discoverCustomEntriesBounded(owner, this.nextCustomIconProjectionGeneration(), customSourceNames)
      : { entries: [], unavailableSourceNames: [] };
    check();
    items.push(...this.projectCustomItems(custom.entries, local).filter(item => ghostIds.includes(item.ghostId)));
    this.noteAttentionAvailability(owner, {
      discoveryGeneration,
      ...(owner ? { customDiscovery: custom } : {}),
      ...(this.ports.endpoint() && targets.length ? {
        serverUnavailable: unavailableReason != null,
        ...(organizationAccessError || (!unavailableReason && namespaces.length > 1)
          ? { organizationUnavailable: organizationAccessError !== null } : {}),
      } : {}),
    });
    return { items, unavailableReason, organizationAccessError, customSourceNames, unavailableCustomSourceNames: custom.unavailableSourceNames };
  }

  async refreshCatalogForForeground(): Promise<'completed' | 'failed'> {
    requireDesktopEffects(this.ports);
    const owner = captureMarketOwner();
    const endpoint = this.ports.endpoint();
    if (!endpoint) return 'completed';
    const key = marketOwnerKey(this.ports, owner);
    let catalog: MarketCatalog;
    const discoveryGeneration = this.beginAttentionDiscovery();
    try {
      catalog = await this.loadCatalog(owner, false, undefined, true);
    } catch (error) {
      if (canCaptureMarketOwner() && !isAppSessionBoundaryPending()) {
        const current = getActiveAppSession();
        if (
          current.mode === owner.mode
          && current.dataOwnerId === owner.dataOwnerId
          && current.generation === owner.generation
          && marketOwnerKey(this.ports, current) === key
        ) {
          this.noteAttentionAvailability(owner, { serverUnavailable: true, discoveryGeneration });
        }
      }
      const rateLimit = this.recordCaughtRateLimit(owner, error, endpoint);
      if (rateLimit) {
        const retryAfterMs = Math.max(0, rateLimit.retryAt - Date.now());
        if (rateLimit.suppressedByCooldown) {
          log.debug?.('foreground market refresh skipped during rate-limit cooldown', { retryAfterMs });
        } else {
          log.warn('foreground market refresh rate limited', { retryAfterMs });
        }
        return 'failed';
      }
      throw error;
    }
    requireSameMarketOwner(owner);
    if (marketOwnerKey(this.ports, owner) !== key) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    const fingerprint = catalogReconciliationFingerprint(catalog);
    let outcome: 'completed' | 'failed' = 'completed';
    const snapshotOptions: PluginMarketSnapshotOptions = {
      trigger: 'foreground',
      onDefaultReconciliationOutcome: (value) => { outcome = value; },
    };
    const inFlight = this.snapshotFlights.get(this.snapshotFlightKey(key, snapshotOptions));
    if (inFlight) {
      await inFlight.promise;
      requireSameMarketOwner(owner);
      if (marketOwnerKey(this.ports, owner) !== key) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    }
    const organizationAccessError = organizationAccessErrorCode(catalog.organizationAccessError);
    this.noteAttentionAvailability(owner, {
      discoveryGeneration,
      serverUnavailable: false,
      organizationUnavailable: organizationAccessError !== null,
      discoveredServerPlugins: visiblePluginsForOwner(owner, catalog.plugins),
    });
    if (this.lastMaintenanceCatalog?.owner === key && this.lastMaintenanceCatalog.fingerprint === fingerprint) return 'completed';
    await this.requestSnapshot(snapshotOptions, catalog);
    return outcome;
  }

  private snapshotFlightKey(
    ownerKey: string,
    options: Pick<PluginMarketSnapshotOptions, 'discoveryOnly' | 'deferReconciliation' | 'includeAttentionIdentity' | 'legacyCatalog' | 'customSourcesOnly'>,
  ): string {
    return JSON.stringify([
      ownerKey,
      !!options.discoveryOnly,
      !!options.deferReconciliation,
      !!options.includeAttentionIdentity,
      ...(options.legacyCatalog ? [true] : []),
      ...(options.customSourcesOnly ? ['custom-only'] : []),
    ]);
  }

  private requestSnapshot(options: PluginMarketSnapshotOptions, catalog?: MarketCatalog): Promise<PluginMarketSnapshot> {
    if (options.onConsentHoldsChanged) this.consentHoldsChangedListener = options.onConsentHoldsChanged;
    const owner = getActiveAppSession();
    const ownerKey = marketOwnerKey(this.ports, owner);
    const key = this.snapshotFlightKey(ownerKey, options);
    const generation = this.installGeneration();
    const existing = marketOperation() ? undefined : this.snapshotFlights.get(key);
    if (existing && (!options.discoveryOnly || existing.generation === generation)) {
      existing.listeners.add(options);
      if (existing.outcome) options.onDefaultReconciliationOutcome?.(existing.outcome);
      if (existing.rateLimited) options.onRateLimited?.(existing.rateLimited);
      return existing.promise;
    }
    let flight!: MarketSnapshotFlight;
    const clear = () => { if (this.snapshotFlights.get(key) === flight) this.snapshotFlights.delete(key); };
    const runId = crypto.randomBytes(6).toString('hex');
    const startedAt = Date.now();
    const promise = Promise.resolve().then(() => {
      requireSameMarketOwner(owner, { allowPendingBoundary: true });
      if (marketOwnerKey(this.ports, owner) !== ownerKey) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
      return this.buildSnapshot({
        ...options,
        onDefaultReconciliationOutcome: (outcome) => {
          flight.outcome = outcome;
          for (const listener of flight.listeners) listener.onDefaultReconciliationOutcome?.(outcome);
        },
        onRateLimited: (info) => {
          flight.rateLimited = info;
          for (const listener of flight.listeners) listener.onRateLimited?.(info);
        },
        onDeferredReconciliationSettled: () => {
          flight.deferredSettled = true;
          for (const listener of flight.listeners) listener.onDeferredReconciliationSettled?.();
          clear();
        },
      }, catalog, () => { flight.deferredStarted = true; });
    }).then((snapshot) => {
      log.info('plugin market refresh completed', {
        runId, trigger: options.trigger ?? (options.discoveryOnly ? 'catalog-query' : 'background'),
        mode: options.discoveryOnly ? 'discovery' : 'reconciliation',
        elapsedMs: Date.now() - startedAt, items: snapshot.items.length, outcome: flight.outcome,
        requests: flight.listeners.size,
      });
      return snapshot;
    }).finally(() => {
      if (!flight.deferredStarted || flight.deferredSettled) clear();
    });
    flight = { promise, generation, listeners: new Set([options]), outcome: null, rateLimited: null, deferredStarted: false, deferredSettled: false };
    if (!marketOperation()) this.snapshotFlights.set(key, flight);
    void flight.promise.catch(clear);
    return flight.promise;
  }

  private async buildSnapshot(options: PluginMarketSnapshotOptions, prefetchedCatalog?: MarketCatalog, onDeferredStarted?: () => void): Promise<PluginMarketSnapshot> {
    let owner: ActiveAppSession;
    try {
      owner = captureMarketOwner();
    } catch {
      if (isAppSessionBoundaryPending()) {
        return {
          items: [],
          unavailableReason: 'session-switching',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      if (!this.ports.endpoint()) {
        return {
          items: [],
          unavailableReason: 'not-configured',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      return this.snapshotPublicCatalogWithoutOwner();
    }
    if (!options.discoveryOnly) await this.ledgerForOwner(owner).recoverInterruptedWriteAsync(() => requireSameMarketOwner(owner));
    const refresh: PluginMarketRefreshContext = {
      installed: createMarketBackgroundRefresh(this.ports),
    };
    const iconProjectionGeneration = this.nextCustomIconProjectionGeneration();
    const customSourceNames = this.customSourceNamesSafe(owner);
    const discoveryGeneration = this.beginAttentionDiscovery();
    const customDiscoveryPromise = this.discoverCustomEntriesBounded(
      owner,
      iconProjectionGeneration,
      customSourceNames,
    );
    const customOnlySnapshot = async (
      customDiscovery: CustomMarketDiscovery,
      unavailableReason: string | null,
    ): Promise<PluginMarketSnapshot> => {
      requireSameMarketOwner(owner);
      const ledger = this.ledgerForOwner(owner);
      await this.ledgerMutation;
      if (!options.discoveryOnly) {
        await this.backfillInstalledManifestIdentities(ledger, owner, refresh);
      }
      const upgradeTrigger: PluginIdleUpgradeTrigger = options.trigger ?? 'background';
      const reconcileCustomUpdates = async (): Promise<'completed' | 'failed'> => {
        const completed = await this.applyAutomaticUpgrades(
          [],
          customDiscovery.entries,
          owner,
          ledger,
          refresh,
          upgradeTrigger,
        );
        const outcome = completed ? 'completed' : 'failed';
        options.onDefaultReconciliationOutcome?.(outcome);
        return outcome;
      };
      if (!options.discoveryOnly && !options.deferReconciliation) {
        await reconcileCustomUpdates();
        await yieldMarketReconciliation(owner);
      }
      const local = await this.localInstallSnapshotAsync(owner, ledger, refresh);
      requireSameMarketOwner(owner);
      if (!options.discoveryOnly && !options.customSourcesOnly) {
        this.ports.getGhostManager().resumePendingResidentsOffline?.(local.ghosts);
      }
      const snapshot: PluginMarketSnapshot = {
        items: this.withUpdateConsentHolds(
          this.projectCustomItems(customDiscovery.entries, local),
          owner,
          options.includeAttentionIdentity,
        ),
        unavailableReason,
        customSourceNames,
        unavailableCustomSourceNames: customDiscovery.unavailableSourceNames,
      };
      this.noteAttentionAvailability(owner, {
        discoveryGeneration,
        customDiscovery,
        ...(!options.customSourcesOnly ? { serverUnavailable: unavailableReason != null } : {}),
      });
      if (!options.discoveryOnly && options.deferReconciliation) {
        onDeferredStarted?.();
        void Promise.resolve()
          .then(reconcileCustomUpdates)
          .catch((error) => {
            log.warn('deferred custom Plugin update reconciliation failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(options.onDeferredReconciliationSettled);
      }
      return snapshot;
    };
    const endpointConfigured = !!this.ports.endpoint();
    if (!endpointConfigured || options.customSourcesOnly) {
      const customDiscovery = await customDiscoveryPromise;
      return customOnlySnapshot(
        customDiscovery,
        endpointConfigured || customSourceNames.length > 0 ? null : 'not-configured',
      );
    }
    let plugins: VisiblePluginSummary[];
    let removals: PluginRemovalNotice[];
    let currentOrganization: PluginCurrentOrganization | null | undefined;
    let organizationAccessError: string | null = null;
    let customDiscovery: CustomMarketDiscovery;
    let catalogFingerprint: string | null = null;
    const catalogOwnerKey = marketOwnerKey(this.ports, owner);
    const catalogServerRoot = this.ports.endpoint().replace(/\/+$/, '');
    try {
      const [catalog, discovered] = await Promise.all([
        prefetchedCatalog ?? this.loadCatalog(owner, options.legacyCatalog, refresh, !options.discoveryOnly),
        customDiscoveryPromise,
      ]);
      catalogFingerprint = catalogReconciliationFingerprint(catalog);
      plugins = visiblePluginsForOwner(owner, catalog.plugins);
      removals = catalog.removals;
      currentOrganization = catalog.currentOrganization;
      organizationAccessError = organizationAccessErrorCode(catalog.organizationAccessError);
      customDiscovery = discovered;
    } catch (error) {
      const rateLimit = this.recordCaughtRateLimit(owner, error, catalogServerRoot);
      if (rateLimit?.suppressedByCooldown) {
        log.debug?.('market list skipped during rate-limit cooldown', {
          retryAfterMs: Math.max(0, rateLimit.retryAt - Date.now()),
        });
      } else {
        log.warn('market list unavailable', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (rateLimit) {
        options.onRateLimited?.(rateLimit);
      }
      customDiscovery = await customDiscoveryPromise;
      return customOnlySnapshot(
        customDiscovery,
        error instanceof Error ? error.message : String(error),
      );
    }

    requireSameMarketOwner(owner);
    if (marketOwnerKey(this.ports, owner) !== catalogOwnerKey) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    const ledger = this.ledgerForOwner(owner);
    let namespaceReconciliationFailed = false;
    if (!options.discoveryOnly) {
      this.lastMaintenanceCatalog = { owner: catalogOwnerKey, fingerprint: catalogFingerprint! };
      this.rememberCurrentOrganization(currentOrganization);
      await this.backfillInstalledManifestIdentities(ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      await this.adoptLegacyInstallations(plugins, ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      await this.recoverDisconnectedMarketInstallations(plugins, ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      await this.clearStaleDefaultInstallOptOuts(ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      await this.withLedgerMutation(owner, () => ledger.backfillMissingNamespacesFromCatalog(plugins));
      try {
        await this.ports.getGhostManager().reconcilePendingRootNamespaces?.(true, refresh.installed);
      } catch (error) {
        namespaceReconciliationFailed = true;
        log.warn('namespace migration market reconcile failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await yieldMarketReconciliation(owner);
      if (catalogServerRoot === this.ports.endpoint().replace(/\/+$/, '')) {
        let rebound = false;
        let placementChanged = false;
        try {
          await this.withCapturedLedgerMutation(ledger, () => {
            requireSameMarketOwner(owner);
            const installations = ledger.read().installations;
            const pluginsById = new Map(plugins.map(plugin => [plugin.id, plugin]));
            for (const [key, record] of Object.entries(installations)) {
              const plugin = pluginsById.get(record.pluginId);
              if (!plugin || !record.installed || (record.source !== 'market' && record.source !== 'legacy-adopted')
                || record.ghostId !== plugin.ghostId || record.scope !== plugin.scope || record.organizationId !== plugin.organizationId
                || (record.serverRoot && record.serverRoot !== catalogServerRoot) || knownDeliveryNamespacesDiffer(record, plugin)) continue;
              let current = record;
              if (current.defaultInstall !== plugin.defaultInstall && ledger.updateDefaultInstall(current, plugin.defaultInstall)) {
                current = { ...current, defaultInstall: plugin.defaultInstall };
                installations[key] = current;
                placementChanged = true;
              }
              const adopted = plugin.organizationAdopted === true;
              if ((current.organizationAdopted === true) !== adopted && ledger.updateOrganizationAdopted(current, adopted)) {
                installations[key] = withOrganizationAdopted(current, adopted);
                placementChanged = true;
              }
            }
            for (const plugin of plugins) {
              const record = installations[pluginLedgerRecordKey(plugin)];
              if (record?.installed && !record.serverRoot && record.source !== 'git-market'
                && record.source !== 'local-market' && record.pluginId === plugin.id
                && record.scope === plugin.scope && record.organizationId === plugin.organizationId
                && record.releaseId === plugin.currentRelease.id && record.sha256 === plugin.currentRelease.sha256) {
                rebound = ledger.backfillServerRoot(record, catalogServerRoot) || rebound;
              }
            }
          });
        } catch {
          requireSameMarketOwner(owner);
          log.warn('plugin usage reporting provenance unavailable');
        }
        if (placementChanged) this.effects.republishGhostRoster({ projectionOnly: true });
        if (rebound) await this.effects.refreshPluginUsageBindings(true);
      }
      await yieldMarketReconciliation(owner);
      await this.backfillOfficialCindyGithubTrust(ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      await this.applyServerRemovals(removals, owner, ledger);
    }
    await this.ledgerMutation;
    const upgradeTrigger: PluginIdleUpgradeTrigger = options.trigger ?? 'background';
    const reconcileMarketInstallations = async (): Promise<'completed' | 'failed'> => {
      let completed = !namespaceReconciliationFailed;
      const reconcileRateLimit: { event: PluginMarketRateLimitEvent | null } = { event: null };
      refresh.onRateLimited = (info) => {
        if (
          !reconcileRateLimit.event
          || info.retryAt > reconcileRateLimit.event.retryAt
          || (reconcileRateLimit.event.suppressedByCooldown && !info.suppressedByCooldown)
        ) {
          reconcileRateLimit.event = info;
        }
      };
      return runWithPluginMarketRateLimitHooks(this.rateLimitHooks(owner, true), async () => {
        await yieldMarketReconciliation(owner);
        try {
          if (!(await this.applyDefaultInstalls(plugins, currentOrganization, owner, ledger, refresh, upgradeTrigger))) {
            completed = false;
          }
        } catch (error) {
          completed = false;
          const rateLimit = this.recordCaughtRateLimit(owner, error, catalogServerRoot);
          if (rateLimit) {
            refresh.onRateLimited?.(rateLimit);
          } else {
            log.warn('default plugin install reconciliation failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await yieldMarketReconciliation(owner);
        try {
          if (!(await this.applyAutomaticUpgrades(plugins, customDiscovery.entries, owner, ledger, refresh, upgradeTrigger))) {
            completed = false;
          }
        } catch (error) {
          completed = false;
          const rateLimit = this.recordCaughtRateLimit(owner, error, catalogServerRoot);
          if (rateLimit) {
            refresh.onRateLimited?.(rateLimit);
          } else {
            log.warn('automatic plugin upgrade reconciliation failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!completed && reconcileRateLimit.event) {
          options.onRateLimited?.(reconcileRateLimit.event);
        }
        const outcome = completed ? 'completed' : 'failed';
        options.onDefaultReconciliationOutcome?.(outcome);
        return outcome;
      });
    };
    if (!options.discoveryOnly && !options.deferReconciliation) {
      await reconcileMarketInstallations();
      await yieldMarketReconciliation(owner);
    }
    requireSameMarketOwner(owner);
    const local = await this.localInstallSnapshotAsync(owner, ledger, refresh);
    requireSameMarketOwner(owner);
    const serverItems = plugins.map((plugin) => this.toItem(plugin, local));
    const items = this.withUpdateConsentHolds(
      [...serverItems, ...this.projectCustomItems(customDiscovery.entries, local)],
      owner,
      options.includeAttentionIdentity,
    );
    requireSameMarketOwner(owner);
    const snapshot = {
      items,
      unavailableReason: null,
      customSourceNames,
      unavailableCustomSourceNames: customDiscovery.unavailableSourceNames,
      organizationAccessError,
    };
    this.noteAttentionAvailability(owner, {
      discoveryGeneration,
      customDiscovery,
      serverUnavailable: false,
      organizationUnavailable: organizationAccessError !== null,
      discoveredServerPlugins: plugins,
    });
    if (!options.discoveryOnly && options.deferReconciliation) {
      onDeferredStarted?.();
      void Promise.resolve()
        .then(reconcileMarketInstallations)
        .catch((error) => {
          log.warn('deferred Plugin market reconciliation failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(options.onDeferredReconciliationSettled);
    }
    return snapshot;
  }

  private async snapshotPublicCatalogWithoutOwner(): Promise<PluginMarketSnapshot> {
    try {
      const catalog = await this.api.catalog({ scope: 'public', counts: false });
      return {
        items: catalog.plugins
          .filter((plugin) => plugin.scope === 'public')
          .map((plugin) => this.toItem(plugin, EMPTY_LOCAL_INSTALL_SNAPSHOT)),
        unavailableReason: null,
        customSourceNames: [],
        unavailableCustomSourceNames: [],
        organizationAccessError: organizationAccessErrorCode(catalog.organizationAccessError),
      };
    } catch (error) {
      log.warn('public market list unavailable', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        items: [],
        unavailableReason: error instanceof Error ? error.message : String(error),
        customSourceNames: [],
        unavailableCustomSourceNames: [],
      };
    }
  }

  private async readCatalogDetail(
    pluginId: string, includeReadme: boolean, includeUpdates: boolean, usage: 'none' | 'week',
  ) {
    try {
      return await this.api.detail(pluginId, ...detailRequestArgs(this.ports, includeReadme, includeUpdates, usage));
    } catch (error) {
      if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404) {
        throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
      }
      throw error;
    }
  }

  private async detailPublicCatalogWithoutOwner(
    pluginId: string,
    includeReadme: boolean,
    includeUpdates: boolean,
    usage: 'none' | 'week',
  ): Promise<PluginMarketDetail> {
    const catalog = await this.resolveSummary(pluginId);
    const requested = catalog.plugins.find(
      (plugin) => plugin.id === pluginId && plugin.scope === 'public',
    );
    const plugin = await this.readCatalogDetail(pluginId, includeReadme, includeUpdates, usage);
    const summary = requested ?? catalog.plugins.find(
      (item) => item.id === plugin.id && item.scope === 'public',
    );
    if (!summary) {
      throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
    }
    assertDetailMatchesSummary(summary, plugin);
    if (plugin.scope !== 'public') {
      throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
    }
    const compatible = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
    if (!compatible.ok) {
      throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
    }
    return {
      ...this.toItem(plugin, EMPTY_LOCAL_INSTALL_SNAPSHOT),
      manifest: compatible.manifest,
      ...serverReadmeField(plugin, includeReadme),
      ...(includeUpdates ? { updates: plugin.updates ?? [] } : {}),
    };
  }

  consumeRemovalNotice(): PluginRemovalUserNotice | null {
    requireDesktopEffects(this.ports);
    const key = removalNoticeKey(captureMarketOwner());
    const notice = this.pendingRemovalNotices.get(key) ?? null;
    if (notice) this.pendingRemovalNotices.delete(key);
    return notice;
  }

  hasPendingRemovalNotice(): boolean {
    requireDesktopEffects(this.ports);
    if (this.pendingRemovalNotices.size === 0) return false;
    try {
      return this.pendingRemovalNotices.has(removalNoticeKey(captureMarketOwner()));
    } catch {
      return false;
    }
  }

  async detail(
    pluginId: string,
    options?: { includeReadme?: boolean; includeUpdates?: boolean; usage?: 'none' | 'week' },
  ): Promise<PluginMarketDetail> {
    this.checkReadScope();
    const includeReadme = options?.includeReadme === true;
    const includeUpdates = options?.includeUpdates === true;
    const usage = options?.usage ?? 'week';
    const customRef = parseCustomMarketPluginId(pluginId);
    if (customRef) {
      const detail = await this.customDetail(customRef, includeReadme);
      return includeUpdates ? carryInstallSnapshot(detail, { ...detail, updates: [] }) : detail;
    }
    if (!isValidPluginResourceId(pluginId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    }
    this.requireConfigured();
    if (!canCaptureMarketOwner()) {
      if (isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin market requires a stable app session');
      }
      return this.detailPublicCatalogWithoutOwner(pluginId, includeReadme, includeUpdates, usage);
    }
    return this.runForOwner(async (owner) => {
      const listed = await this.resolveSummary(pluginId);
      requireSameMarketOwner(owner);
      this.rememberCurrentOrganization(listed.currentOrganization);
      const catalog = visiblePluginsForOwner(owner, listed.plugins);
      const requested = catalog.find((candidate) => candidate.id === pluginId);
      if (!requested && listed.organizationAccessError) {
        throwListedPluginUnavailable(listed.organizationAccessError);
      }
      const plugin = await this.readCatalogDetail(pluginId, includeReadme, includeUpdates, usage);
      requireSameMarketOwner(owner);
      const summary = requested ?? catalog.find((candidate) => candidate.id === plugin.id);
      if (!summary) throwListedPluginUnavailable(listed.organizationAccessError);
      assertDetailMatchesSummary(summary, plugin);
      requirePluginVisibleForOwner(owner, plugin);
      const compatible = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
      if (!compatible.ok) {
        throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
      }
      const ledger = this.ledgerForOwner(owner);
      const local = includeUpdates && !includeReadme
        ? await this.recentUpdatesInstallSnapshot(owner, ledger, plugin)
        : this.localInstallSnapshot(ledger);
      requireSameMarketOwner(owner);
      const item = this.toItem(plugin, local);
      return carryInstallSnapshot(item, {
        ...item,
        manifest: compatible.manifest,
        ...serverReadmeField(plugin, includeReadme),
        ...(includeUpdates ? { updates: plugin.updates ?? [] } : {}),
      });
    });
  }

  private reviewOwnerKey(owner: ActiveAppSession): string {
    return crypto.createHash('sha256').update(JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation])).digest('hex');
  }

  private reviewContext(owner: ActiveAppSession, target?: PluginReviewTarget) {
    this.requireConfigured();
    const serverRoot = this.ports.endpoint().replace(/\/+$/, '');
    const revision = marketOperation() ? this.installGeneration() : undefined;
    const assertCurrent = () => {
      this.checkReadScope();
      requireSameMarketOwner(owner);
      if ((revision !== undefined && revision !== this.installGeneration()) || this.ports.endpoint().replace(/\/+$/, '') !== serverRoot ||
          (target && (target.serverRoot !== serverRoot || target.ownerKey !== this.reviewOwnerKey(owner)))) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin review target changed');
      }
    };
    assertCurrent();
    return { serverRoot, token: owner.mode === 'cloud' ? this.ports.getAccessToken() : null, currentToken: () => this.ports.getAccessToken(), assertCurrent };
  }

  async authorUsage(pluginId: string) {
    this.checkReadScope();
    if (!isValidPluginResourceId(pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner);
      if (!context.token) return null;
      return this.api.authorUsage(pluginId, {
        ...context, token: context.token, ownerScope: this.reviewOwnerKey(owner),
      });
    });
  }

  async reviewTarget(request: PluginReviewTargetRequest): Promise<PluginReviewTarget> {
    this.checkReadScope();
    return this.runForOwner(async (owner) => {
      const context = this.reviewContext(owner);
      let pluginId: string;
      if ('instanceId' in request) {
        if (typeof request.instanceId !== 'string' || request.instanceId.length > 512) throwIpcError('INVALID_PARAMS', 'Invalid Plugin instance');
        const local = await this.readLocalInstallSnapshot(owner);
        context.assertCurrent();
        const ghost = local.ghosts.find(candidate => installedGhostStoragePart(candidate) === request.instanceId);
        const record = ghost ? snapshotInstallation(local, installedGhostLogicalIdentity(ghost)) : undefined;
        if (!ghost || !record?.installed || (record.source !== 'market' && record.source !== 'legacy-adopted') ||
            (record.serverRoot && record.serverRoot !== context.serverRoot)) throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
        pluginId = record.pluginId;
      } else pluginId = request.pluginId;
      if (!isValidPluginResourceId(pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      const listed = await this.resolveSummary(pluginId);
      context.assertCurrent();
      const plugin = visiblePluginsForOwner(owner, listed.plugins).find(candidate => candidate.id === pluginId);
      if (!plugin) throwIpcError('instanceId' in request ? 'PLUGIN_NOT_INSTALLED' : 'NOT_FOUND', 'Plugin is unavailable');
      const local = await this.readLocalInstallSnapshot(owner);
      context.assertCurrent();
      const binding = this.serverMarketBinding(plugin, local);
      const installed = binding.matchesUpdateRoute && binding.record?.installed && binding.ghost &&
        (!binding.record.serverRoot || binding.record.serverRoot === context.serverRoot);
      if ('instanceId' in request && (!installed || installedGhostStoragePart(binding.ghost!) !== request.instanceId)) {
        throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
      }
      return { pluginId, serverRoot: context.serverRoot, ownerKey: this.reviewOwnerKey(owner),
        installedVersion: installed ? binding.ghost!.manifest.version : null, canReadOwnReview: Boolean(context.token) };
    });
  }

  async reviews(target: PluginReviewTarget, cursor: string | null = null, textOnly?: boolean) {
    const page = await this.reviewsV3(target, cursor, textOnly);
    return { ...page, items: page.items.map(({ isMine: _isMine, ...item }) => item) };
  }

  async reviewsV3(target: PluginReviewTarget, cursor: string | null = null, textOnly?: boolean) {
    this.checkReadScope();
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (!isValidPluginResourceId(target.pluginId) || (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4096))) throwIpcError('INVALID_PARAMS', 'Invalid reviews request');
      return this.api.reviews(target.pluginId, cursor, context, textOnly);
    });
  }

  async myReview(target: PluginReviewTarget) {
    this.checkReadScope();
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      return this.api.myReview(target.pluginId, context);
    });
  }

  async putMyReview(target: PluginReviewTarget, input: { anonymous: boolean; stars: PluginReviewStars; text: string }) {
    requireDesktopEffects(this.ports);
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      let draft: import('@cindy/plugin-protocol').PutMyPluginReview;
      try { draft = parsePutMyPluginReview({ anonymous: input.anonymous, stars: input.stars, text: input.text, installedVersion: 'pending' }); }
      catch { throwIpcError('INVALID_PARAMS', 'Invalid Plugin review'); }
      const listed = await this.resolveSummary(target.pluginId);
      context.assertCurrent();
      const plugin = visiblePluginsForOwner(owner, listed.plugins).find(candidate => candidate.id === target.pluginId);
      if (!plugin) throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
      const local = await this.readLocalInstallSnapshot(owner, true);
      context.assertCurrent();
      const binding = this.serverMarketBinding(plugin, local);
      if (!binding.matchesUpdateRoute || !binding.ghost || !binding.record?.installed ||
          (binding.record.serverRoot && binding.record.serverRoot !== context.serverRoot)) {
        throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
      }
      const writeContext = this.reviewContext(owner, target);
      const ghost = binding.ghost;
      const record = binding.record;
      const revision = pluginMarketLedgerRevision();
      const checkInstall = () => {
        writeContext.assertCurrent();
        const current = listMarketInstallations(this.ports).find(item => installedGhostStoragePart(item) === installedGhostStoragePart(ghost));
        if (revision !== pluginMarketLedgerRevision() || current?.dir !== ghost.dir || current.manifest.version !== ghost.manifest.version ||
            JSON.stringify(current.approval) !== JSON.stringify(ghost.approval) ||
            JSON.stringify(this.ledgerForOwner(owner).read().installations[pluginLedgerRecordKey(record)]) !== JSON.stringify(record)) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed before submitting the review');
        }
      };
      return this.api.putMyReview(target.pluginId, { anonymous: draft.anonymous, stars: draft.stars, text: draft.text,
        installedVersion: binding.ghost.manifest.version,
        ...(binding.record.version === binding.ghost.manifest.version ? { installedReleaseId: binding.record.releaseId } : {}) }, { ...writeContext, assertCurrent: checkInstall });
    });
  }

  async deleteMyReview(target: PluginReviewTarget): Promise<void> {
    requireDesktopEffects(this.ports);
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to withdraw a review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      await this.api.deleteMyReview(target.pluginId, context);
    });
  }

  async localIcons(
    requests: readonly PluginMarketLocalIconRequest[],
  ): Promise<PluginMarketLocalIconResult[]> {
    this.checkReadScope();
    return this.runForOwner(async (owner) => {
      const manager = marketOperation() ? this.readOnlySources(owner) : this.sourceManagerForOwner(owner);
      const results = new Array<PluginMarketLocalIconResult>(requests.length);
      const groups = new Map<
        string,
        Array<{
          index: number;
          request: PluginMarketLocalIconRequest;
          ref: { marketName: string; ghostId: string };
        }>
      >();

      requests.forEach((request, index) => {
        const ref = parseCustomMarketPluginId(request.pluginId);
        if (!ref) {
          results[index] = localIconMissing(request);
          return;
        }
        const group = groups.get(ref.marketName) ?? [];
        group.push({ index, request, ref });
        groups.set(ref.marketName, group);
      });

      for (const [marketName, group] of groups) {
        try {
          await manager.withDiscoveredSource(marketName, async (discovered) => {
            if (!discovered.result.ok) {
              for (const entry of group) {
                results[entry.index] = localIconRetryable(entry.request);
              }
              return;
            }
            const pluginsByGhostId = new Map(
              discovered.result.marketplace.plugins.map((plugin) => [plugin.ghostId, plugin]),
            );
            for (const entry of group) {
              const plugin = pluginsByGhostId.get(entry.ref.ghostId);
              if (!plugin) {
                results[entry.index] =
                  discovered.result.marketplace.unreadableCount > 0
                    ? localIconRetryable(entry.request)
                    : localIconMissing(entry.request);
                continue;
              }
              const expectedProjectionToken = pluginMarketCustomIconProjectionToken(
                entry.request.expectedIconKey,
              );
              if (expectedProjectionToken === null) {
                results[entry.index] = localIconMissing(entry.request);
                continue;
              }
              const currentIconKey = await customMarketIconKey(
                owner,
                discovered.config,
                plugin,
                expectedProjectionToken,
              );
              if (currentIconKey?.startsWith('1')) {
                results[entry.index] = localIconRetryable(entry.request);
                continue;
              }
              if (
                currentIconKey !== entry.request.expectedIconKey &&
                !entry.request.expectedIconKey.startsWith('1')
              ) {
                results[entry.index] = localIconMissing(entry.request);
                continue;
              }
              const icon = plugin.manifest.icon;
              const iconPath = customMarketIconPath(plugin);
              const mime = icon === undefined ? null : ghostIconMimeType(icon);
              if (iconPath === null || mime === null) {
                results[entry.index] = localIconMissing(entry.request);
                continue;
              }
              try {
                const reads = discoveredPackageReads.get(plugin);
                if (marketOperation() && !reads) {
                  results[entry.index] = localIconRetryable(entry.request);
                  continue;
                }
                const read = reads
                  ? await reads.read(iconPath, GHOST_ICON_MAX_BYTES)
                  : await readBoundedFileNoFollowWithStat(iconPath, GHOST_ICON_MAX_BYTES, {
                    containWithin: plugin.dir, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
                  });
                if (read === null) {
                  results[entry.index] =
                    discovered.result.marketplace.unreadableCount > 0
                      ? localIconRetryable(entry.request)
                      : localIconMissing(entry.request);
                } else if (
                  (await customMarketIconKey(
                    owner,
                    discovered.config,
                    plugin,
                    expectedProjectionToken,
                    read.stat,
                  )) !== entry.request.expectedIconKey
                ) {
                  results[entry.index] = entry.request.expectedIconKey.startsWith('1')
                    ? localIconRetryable(entry.request)
                    : localIconMissing(entry.request);
                } else {
                  results[entry.index] = {
                    ...entry.request,
                    status: 'loaded',
                    dataUrl: `data:${mime};base64,${read.bytes.toString('base64')}`,
                  };
                }
              } catch (error) {
                results[entry.index] = isDeterministicLocalIconReadFailure(error)
                  ? localIconMissing(entry.request)
                  : localIconRetryable(entry.request);
                if (!isDeterministicLocalIconReadFailure(error)) {
                  log.warn('custom marketplace icon read failed', {
                    market: marketName,
                    ghostId: entry.ref.ghostId,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
            }
          });
        } catch (error) {
          if (isIpcError(error) && error.code === 'PRECONDITION_FAILED') throw error;
          const status = isIpcError(error) && error.code === 'NOT_FOUND' ? 'missing' : 'retryable';
          for (const entry of group) {
            results[entry.index] =
              status === 'missing'
                ? localIconMissing(entry.request)
                : localIconRetryable(entry.request);
          }
          if (status === 'retryable') {
            log.warn('custom marketplace icon source unavailable', {
              market: marketName,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      return results;
    });
  }

  captureInstallationReporter(): PluginMarketInstallReporter | null {
    try { return this.effects.capturePluginInstallationReporter() ?? null; }
    catch { return null; }
  }

  async install(
    pluginId: string,
    options: PluginMarketInstallOptions,
    context: PluginMarketInstallContext,
  ): Promise<PluginMarketInstallResult> {
    requireDesktopEffects(this.ports);
    if (context.installReporter === undefined) context = { ...context, installReporter: this.captureInstallationReporter() };
    if (!context.onProgress) {
      const { result, owner } = await this.installReviewed(pluginId, options, context);
      this.settleManualMarketInstall(pluginId, Boolean(result.deferred), installedGhostStoragePart(result.ghost), options.expectedReleaseId, owner);
      return result;
    }
    const progress = createPluginInstallProgress(pluginId, context.onProgress);
    try {
      const { result, owner } = await this.installReviewed(
        pluginId,
        options,
        { ...context, consent: { ...context.consent, prompt: progress.consentPrompt(context.consent.prompt) } },
        progress,
      );
      this.settleManualMarketInstall(pluginId, Boolean(result.deferred), installedGhostStoragePart(result.ghost), options.expectedReleaseId, owner);
      progress.settle('completed');
      return result;
    } catch (error) {
      progress.settle(isIpcError(error) && error.code === 'MUTATION_CANCELLED' ? 'cancelled' : 'failed');
      throw error;
    }
  }

  private async installReviewed(
    pluginId: string,
    options: PluginMarketInstallOptions,
    context: PluginMarketInstallContext,
    progress?: PluginInstallProgress,
  ): Promise<{ result: PluginMarketInstallResult; owner: ActiveAppSession }> {
    const { assertCurrent, assertScope = assertCurrent } = context;
    assertCurrent?.();
    const operationEvidence = context.remoteOperation
      ? await this.remoteOperationEvidence(context.remoteOperation)
      : null;
    if (context.remoteOperation) assertCurrent?.();
    const customRef = parseCustomMarketPluginId(pluginId);
    if (customRef) {
      const owner = captureMarketOwner();
      const result = await this.finishRemoteOperation(operationEvidence, await this.customInstall(
        customRef,
        options,
        {
          mode: 'prompt',
          prompt: context.consent.prompt,
          initiator: context.consent.initiator,
          origin: 'custom-market',
          originLabel: customRef.marketName,
        },
        owner,
        assertCurrent,
        assertScope,
        progress,
        operationEvidence,
      ));
      return { result, owner };
    }
    if (!isValidPluginResourceId(pluginId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    }
    this.requireConfigured();
    const owner = captureMarketOwner();
    const ledger = this.ledgerForOwner(owner);
    requireSameMarketOwner(owner);
    const listed = await this.resolveSummary(pluginId);
    requireSameMarketOwner(owner);
    this.rememberCurrentOrganization(listed.currentOrganization);
    const catalog = visiblePluginsForOwner(owner, listed.plugins);
    const selected = catalog.find((candidate) => candidate.id === pluginId);
    if (!selected) throwListedPluginUnavailable(listed.organizationAccessError);
    if (!this.ports.isGhostAvailableForActiveSession(selected.ghostId)) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account');
    }
    const plugin = await this.api.detail(pluginId);
    requireSameMarketOwner(owner);
    assertDetailMatchesSummary(selected, plugin);
    requirePluginVisibleForOwner(owner, plugin);
    if (plugin.currentRelease.id !== options.expectedReleaseId) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
    }
    const local = this.localInstallSnapshot(ledger, undefined, plugin.ghostId);
    const target = organizationDeliveryTarget(this.ports, plugin, local, owner);
    const existing = snapshotGhost(local, target);
    const result = await this.finishRemoteOperation(operationEvidence, await this.installDetail(
      plugin,
      {
        consent: {
          mode: 'prompt',
          prompt: context.consent.prompt,
          initiator: context.consent.initiator,
          origin: 'market',
          communityMarket: plugin.scope === 'public' && plugin.publisherKind === 'personal' ? true : undefined,
        },
        beforeCommitInLock: assertCurrent,
        assertCurrent: assertScope,
        expectedInstalled: Boolean(existing),
        acquireMutation: true,
        installSource: context.installSource ?? options.installSource,
        installInitiator: context.installInitiator ?? (context.remoteOperation || context.consent.initiator === 'agent' ? 'unknown' : 'desktop'),
        agentSource: context.agentSource,
        isRemoteInstall: Boolean(context.remoteOperation),
        installReporter: context.installReporter,
        ...(options.expectedInstalledApproval !== undefined
          ? { expectedInstalledApproval: options.expectedInstalledApproval }
          : {}),
        sourceReplacementMode:
          options.allowSourceReplacement === true
            ? 'user-requested-source-change'
            : 'preserve-existing-source',
        ...(progress ? { progress } : {}),
        ...(operationEvidence ? { remoteOperation: operationEvidence } : {}),
      },
      owner,
      ledger,
      local,
    ));
    return { result, owner };
  }

  private async finishRemoteOperation<T>(evidence: RemoteOperationEvidence | null, result: T): Promise<T> {
    const placed = evidence?.placed;
    if (!placed) return result;
    try {
      const attached = await this.withCapturedLedgerMutation(placed.ledger,
        () => placed.ledger.attachRemoteOperationBinding(placed.record, placed.binding));
      if (!attached) {
        log.info('remote operation evidence not recorded: the installation changed before the operation finished', {
          ghostId: placed.record.ghostId,
        });
      }
    } catch (error) {
      log.warn('remote operation evidence was not recorded', {
        ghostId: placed.record.ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return result;
  }

  reconcileByokBindings(): Promise<void> {
    requireDesktopEffects(this.ports);
    if (this.byokBindingFlight) {
      this.byokBindingQueued = true;
      return this.byokBindingFlight;
    }
    const run = (async () => {
      do {
        this.byokBindingQueued = false;
        await this.reconcileByokBindingsOnce();
      } while (this.byokBindingQueued);
    })();
    this.byokBindingFlight = run;
    void run.finally(() => { if (this.byokBindingFlight === run) this.byokBindingFlight = null; }).catch(() => {});
    return run;
  }

  async retryByokBinding(pluginId: string, prompt: GhostInstallConsentPrompt): Promise<void> {
    requireDesktopEffects(this.ports);
    if (!isValidPluginResourceId(pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    if (!canCaptureMarketOwner()) return;
    const owner = captureMarketOwner();
    const key = this.automaticUpgradeRetryKey(owner, 'byok-binding', pluginId);
    const pending = this.byokInstallReviews.get(key);
    if (pending) return pending;
    const review = this.reconcileByokBindingsOnce({ pluginId, prompt, owner });
    this.byokInstallReviews.set(key, review);
    try {
      await review;
    } finally {
      this.byokInstallReviews.delete(key);
    }
  }

  private async reconcileByokBindingsOnce(explicit?: { pluginId: string; prompt: GhostInstallConsentPrompt; owner: ActiveAppSession }): Promise<void> {
    const directory = readByokPluginDirectory();
    if (!directory.live || !directory.authoritative || !canCaptureMarketOwner()) return;
    const owner = explicit?.owner ?? captureMarketOwner();
    requireSameMarketOwner(owner);
    const ledger = this.ledgerForOwner(owner);
    const auth = this.ports.getAuthState();
    const namespace = auth.user?.orgSlug;
    if (owner.mode !== 'cloud' || auth.user?.orgId !== directory.organizationId || !isValidPluginNamespace(namespace)) return;
    const desired = new Map<string, ByokProvider[]>();
    for (const provider of directory.providers) {
      const pluginId = provider.pluginEngine?.pluginId;
      if (!pluginId || provider.invalidPluginEngine) continue;
      const group = desired.get(pluginId);
      if (group) group.push(provider);
      else desired.set(pluginId, [provider]);
    }
    const retryPrefix = this.automaticUpgradeRetryKey(owner, 'byok-binding', '');
    for (const key of this.automaticUpgradeRetries.keys()) {
      if (key.startsWith(retryPrefix) && !desired.get(key.slice(retryPrefix.length))?.some(hasEligibleByokPluginBinding)) {
        this.automaticUpgradeRetries.delete(key);
      }
    }
    const currentBindingRows = (pluginId: string, deliveryId = pluginId) => {
      requireSameMarketOwner(owner);
      const current = readByokPluginDirectory();
      return current.live && current.authoritative && current.organizationId === directory.organizationId
        ? current.providers.filter(p => !p.invalidPluginEngine
            && matchesByokBindingId({ pluginId: deliveryId, byokBindingId: pluginId }, p.pluginEngine?.pluginId)) : [];
    };
    const currentRows = (pluginId: string) => currentBindingRows(pluginId).filter(hasEligibleByokPluginBinding);
    const verifiedBindingProviderIds = (pluginId: string, deliveryId: string, ghostId: string) =>
      currentBindingRows(pluginId, deliveryId).filter(p => p.pluginEngine?.ghostId === ghostId).map(p => p.id).sort();
    const mayRemove = (record: PluginMarketInstallationRecord) => {
      const current = readByokPluginDirectory();
      return current.authoritative && current.organizationId === directory.organizationId
        && !hasUnidentifiedByokPluginBinding(current.providers)
        && !referencesByokBinding(current.providers, record);
    };
    for (const record of explicit ? [] : Object.values(ledger.read().installations)) {
      if (record.installed && !record.byokManaged && record.byokBindingProviderIds?.length
        && record.organizationId === directory.organizationId && record.namespace === namespace
        && !referencesByokBinding(directory.providers, record)) {
        const removedAssociation = await this.withCapturedLedgerMutation(ledger, () => {
          requireSameMarketOwner(owner);
          const current = readByokPluginDirectory();
          if (!current.live || !current.authoritative || current.organizationId !== directory.organizationId) return false;
          const latest = ledger.installationForAuthorization(record);
          if (!latest?.installed || latest.byokManaged || latest.pluginId !== record.pluginId || latest.sha256 !== record.sha256
            || referencesByokBinding(current.providers, latest)) return false;
          const { byokBindingProviderIds: _priorProviders, ...independent } = latest;
          ledger.upsertInstallation(independent);
          return true;
        });
        if (removedAssociation) reconcilePluginHarnesses();
      }
      if (!record.installed || !record.byokManaged || record.organizationId !== directory.organizationId
        || record.namespace !== namespace || !mayRemove(record)) continue;
      try {
        await this.withMutation(record.pluginId, async () => {
          requireSameMarketOwner(owner);
          const current = ledger.installationForAuthorization(record);
          if (!current?.installed || !current.byokManaged || current.pluginId !== record.pluginId || current.sha256 !== record.sha256) return;
          const assertUnbound = () => {
            requireSameMarketOwner(owner);
            if (!mayRemove(current)) throwIpcError('PRECONDITION_FAILED', 'BYOK binding removal is not authoritative');
          };
          assertUnbound();
          const roster = this.ports.readInitializedGhostUninstallRoster();
          if (!roster) return;
          const installed = installedGhostMatchingMarketPlugin(current, roster);
          if (installed) {
            if (!serverRecordMatchesInstalledGhost(record.pluginId, installed, current)) return;
            const instanceId = installedGhostStoragePart(installed);
            const approval = ghostInstallApprovalToken(installed.approval);
            const reconcileAfterExit = async () => {
              requireSameMarketOwner(owner);
              const latest = ledger.installationForAuthorization(current);
              if (!latest?.installed || !latest.byokManaged || !sameMarketInstallation(latest, current) || !mayRemove(latest)) return;
              const latestRoster = this.ports.readInitializedGhostUninstallRoster();
              const stillInstalled = latestRoster && installedGhostMatchingMarketPlugin(latest, latestRoster);
              if (!stillInstalled || installedGhostStoragePart(stillInstalled) !== instanceId
                || ghostInstallApprovalToken(stillInstalled.approval) !== approval) return;
              await this.reconcileByokBindings();
            };
            try {
              await waitForRevokedByokEngineStops(instanceId);
            } catch (error) {
              const key = JSON.stringify([owner, instanceId, current.pluginId, approval]);
              if (!this.pendingByokExitReconciliations.has(key)) {
                this.pendingByokExitReconciliations.add(key);
                void waitForRevokedByokEngineExits(instanceId).finally(() => {
                  this.pendingByokExitReconciliations.delete(key);
                }).then(reconcileAfterExit).catch(() => {});
              }
              throw error;
            }
            assertUnbound();
            const physicalId = installedGhostPhysicalRelId(installed);
            await this.effects.uninstallGhostAndCleanup(physicalId, {
              skipMarketLedger: true,
              confirmed: {
                owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
                physicalId, approval, version: installed.manifest.version,
              },
              assertCurrent: assertUnbound,
              onNodeStopSettledLate: () => { void reconcileAfterExit().catch(() => {}); },
            }, this.trackMarketRemoval(ledger, current, null, owner));
          } else {
            await ledger.removeWithInstallation(current, null, assertUnbound, async publish => publish());
          }
        });
      } catch { log.warn('BYOK managed Plugin removal deferred', { ghostId: record.ghostId }); }
    }
    const endpoint = this.ports.endpoint();
    if (!endpoint) return;
    for (const [pluginId, providers] of desired) {
      if (explicit && pluginId !== explicit.pluginId) continue;
      const retryKey = this.automaticUpgradeRetryKey(owner, 'byok-binding', pluginId);
      const bindingKey = JSON.stringify(providers.filter(hasEligibleByokPluginBinding).map(p => [p.id, p.pluginEngine, p.models.filter(m => m.pluginEngine).map(m => m.id)]).sort(([a], [b]) => String(a).localeCompare(String(b))));
      let verifiedGhostId: string | undefined;
      const matchesIdentity = (ghostId: string) => {
        const rows = currentRows(pluginId);
        setByokPluginInstallState(rows.filter(p => p.pluginEngine?.ghostId !== ghostId), 'identity-mismatch');
        return rows.filter(p => p.pluginEngine?.ghostId === ghostId);
      };
      try {
        const installBinding = async () => {
          if (!currentBindingRows(pluginId).length) return;
          const local = this.localInstallSnapshot(ledger);
          const mappedRecord = Object.values(local.installations).find(record =>
            record.installed && record.source === 'market' && record.scope === 'organization'
            && record.organizationId === directory.organizationId && record.namespace === namespace
            && matchesByokBindingId(record, pluginId));
          const mappedGhost = mappedRecord && snapshotGhost(local, mappedRecord);
          const rememberBinding = async (record: PluginMarketInstallationRecord) => {
            const bindingId = pluginId === record.pluginId ? record.byokBindingId : pluginId;
            const matchingProviderIds = () => verifiedBindingProviderIds(bindingId ?? record.pluginId, record.pluginId, record.ghostId);
            const providerIds = matchingProviderIds();
            if (!providerIds.length || (record.byokBindingId === bindingId && JSON.stringify(record.byokBindingProviderIds) === JSON.stringify(providerIds))) return;
            await this.withCapturedLedgerMutation(ledger, () => {
              const currentIds = matchingProviderIds();
              if (!currentIds.length) return;
              const latest = ledger.installationForAuthorization(record);
              if (latest?.installed && latest.pluginId === record.pluginId && latest.sha256 === record.sha256) {
                ledger.upsertInstallation({ ...latest, byokBindingId: bindingId,
                  byokBindingProviderIds: [...new Set([...currentIds, ...retainedInvalidBindingProviderIds(latest)])].sort() });
              }
            });
            this.effects.republishGhostRoster();
          };
          const needsBindingReview = (ghost: InstalledGhost, record: PluginMarketInstallationRecord, rows: readonly ByokProvider[]) =>
            (!isByokAcpBridgeManifest(ghost.manifest)
              && !approvedGhostHarnesses(ghost).some(harness => harness.byokModelRelay
                && ghost.approvedByokModelRelay?.includes(harness.id)))
            || (record.byokManaged === true && rows.some(row => readByokPluginInstallState(row) === 'confirmation-required'));
          const markInstalled = (rows: readonly ByokProvider[], ghost?: InstalledGhost) => {
            setByokPluginInstallState(rows.filter(row => !ghost?.deferredDownloadHosts?.length ||
              readByokPluginInstallState(row) !== 'confirmation-required'), 'installed');
          };
          const mappedReview = mappedGhost && mappedRecord && needsBindingReview(mappedGhost, mappedRecord, currentRows(pluginId));
          if (mappedGhost && mappedRecord && serverRecordMatchesInstalledGhost(mappedRecord.pluginId, mappedGhost, mappedRecord)) {
            verifiedGhostId = mappedRecord.ghostId;
            await rememberBinding(mappedRecord);
            assertByokAcpBridgePermissions(mappedGhost.manifest);
            if (!mappedReview) {
              this.clearAutomaticUpgradeFailure(retryKey, bindingKey);
              markInstalled(matchesIdentity(mappedRecord.ghostId), mappedGhost);
              return;
            }
            if (!explicit && currentRows(pluginId).length) {
              setByokPluginInstallState(matchesIdentity(mappedRecord.ghostId), 'confirmation-required');
              return;
            }
          }
          if (!currentRows(pluginId).length) return;
          if (this.getActiveRateLimitRetryAt(owner, endpoint) !== null
            || (!explicit && (this.byokInstallReviews.has(retryKey) || this.shouldDeferAutomaticUpgrade(retryKey, bindingKey)))) return;
          if (!mappedReview)
            setByokPluginInstallState(currentRows(pluginId).filter(p => readByokPluginInstallState(p) !== 'identity-mismatch'), 'installing');
          const detail = await this.api.detail(pluginId, { usage: 'none' });
          requireSameMarketOwner(owner);
          if (detail.scope !== 'organization' || detail.organizationId !== directory.organizationId
            || trustedOrganizationNamespace(this.ports, detail, owner) !== namespace
            || (hasDeliveryNamespace(detail) && detail.namespace !== namespace)) throwIpcError('PRECONDITION_FAILED', 'BYOK binding is no longer eligible');
          verifiedGhostId = detail.ghostId;
          const eligible = matchesIdentity(detail.ghostId);
          if (!eligible.length) {
            if (currentRows(pluginId).length) this.recordAutomaticUpgradeFailure(retryKey, bindingKey);
            return;
          }
          const target = { ghostId: detail.ghostId, namespace, scope: 'organization' };
          const existing = snapshotGhost(local, target);
          const record = snapshotInstallation(local, target);
          let installedResult: PluginMarketInstallResult | undefined;
          if (existing) {
            if (record?.source !== 'market' || record.organizationId !== directory.organizationId || record.namespace !== namespace
              || !serverRecordMatchesInstalledGhost(detail.id, existing, record)) throwIpcError('PRECONDITION_FAILED', 'BYOK binding conflicts with an installed Plugin');
            await rememberBinding(record);
            assertByokAcpBridgePermissions(existing.manifest);
            if (needsBindingReview(existing, record, eligible)) {
              if (!explicit) {
                setByokPluginInstallState(eligible, 'confirmation-required');
                return;
              }
              installedResult = await this.installDetail(detail, {
                consent: { mode: 'prompt', initiator: 'user', origin: 'market', prompt: explicit.prompt },
                byokBindingId: pluginId,
                byokBindingProviderIds: verifiedBindingProviderIds(pluginId, detail.id, detail.ghostId),
                grantByokNetwork: record.releaseId === detail.currentRelease.id,
                installSource: 'organization_assignment',
                expectedInstalled: true,
                expectedInstalledApproval: ghostInstallApprovalToken(existing.approval),
                acquireMutation: true,
                assertCurrent: () => {
                  if (!acceptsByokBinding(this.ports, owner, detail, pluginId)) {
                    throwIpcError('PRECONDITION_FAILED', 'BYOK binding changed during permission review');
                  }
                },
              }, owner, ledger, local);
            } else {
              markInstalled(eligible, existing);
              return;
            }
          } else {
            installedResult = await this.installDetail(detail, {
              consent: { mode: 'exempt', reason: 'byok-binding' },
              byokBindingId: pluginId,
              byokBindingProviderIds: verifiedBindingProviderIds(pluginId, detail.id, detail.ghostId),
              byokPrompt: explicit?.prompt,
              installSource: 'organization_assignment',
              expectedInstalled: false,
              acquireMutation: Boolean(explicit),
            }, owner, ledger, local);
          }
          const installedRows = matchesIdentity(detail.ghostId);
          if (installedRows.length) {
            this.clearAutomaticUpgradeFailure(retryKey, bindingKey);
            if (!installedResult?.deferred) {
              const installedRuntimeId = installedResult ? installedGhostStoragePart(installedResult.ghost) : detail.ghostId;
              this.settleCompletedInstallAttention(detail.id, installedRuntimeId, detail.currentRelease.id, owner);
            }
            setByokPluginInstallState(installedRows, 'installed');
          }
        };
        if (explicit) {
          await this.mutations.get(pluginId)?.catch(() => {});
          await installBinding();
        } else {
          await this.withMutation(pluginId, installBinding);
        }
      } catch (error) {
        const retry = this.recordAutomaticUpgradeFailure(retryKey, bindingKey);
        if (isGhostInstallConsentRequiredError(error)
          || (isIpcError(error) && (error.code === 'GHOST_HOST_UNSUPPORTED' || error.code === 'MUTATION_CANCELLED'))) retry.retryAfter = Infinity;
        else if (error instanceof ByokAcpBridgePermissionsError || (isIpcError(error) && error.code === 'NOT_FOUND') || (error instanceof ServerApiError && error.statusCode === 404)) retry.retryAfter = Date.now() + 30 * 60_000;
        try {
          const rows = verifiedGhostId === undefined
            ? currentRows(pluginId).filter(p => readByokPluginInstallState(p) !== 'identity-mismatch')
            : matchesIdentity(verifiedGhostId);
          const state = error instanceof ByokAcpBridgePermissionsError ? 'permissions-blocked'
            : isGhostInstallConsentRequiredError(error) || (explicit && isIpcError(error) && error.code === 'MUTATION_CANCELLED') ? 'confirmation-required'
            : isIpcError(error) && error.code === 'GHOST_HOST_UNSUPPORTED' ? 'unsupported' : 'failed';
          setByokPluginInstallState(rows, state);
        } catch { }
        log.warn('BYOK managed Plugin installation deferred', { pluginId });
        if (this.recordCaughtRateLimit(owner, error, endpoint)) break;
      }
    }
  }

  async uninstall(pluginId: string, confirmed?: ConfirmedGhostUninstall): Promise<{ ok: true }> {
    requireDesktopEffects(this.ports);
    if (!parseCustomMarketPluginId(pluginId) && !isValidPluginResourceId(pluginId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    }
    const session = peekCommittedAppSession();
    if (!session) throwIpcError('PRECONDITION_FAILED', 'Plugin installation roster is unavailable');
    const owner = captureMarketOwner(session);
    return this.withMutation(pluginId, async () => {
      requireSameMarketOwner(owner);
      if (confirmed) assertConfirmedGhostUninstallOwner(confirmed);
      const roster = this.ports.readInitializedGhostUninstallRoster();
      if (!roster) throwIpcError('PRECONDITION_FAILED', 'Plugin installation roster is unavailable');
      const ledger = this.ledgerForOwner(owner);
      const { record, installed } = selectMarketRemoval(ledger, roster, pluginId, confirmed);
      const installSubject = this.ports.defaultInstallSubject(owner);
      requireSameMarketOwner(owner);
      if (installed) {
        await this.effects.uninstallGhostAndCleanup(installedGhostPhysicalRelId(installed), {
          skipMarketLedger: true, ...(confirmed ? { confirmed } : {}),
        }, this.trackMarketRemoval(ledger, record, installSubject, owner));
      } else {
        await ledger.removeWithInstallation(record, installSubject, () => requireSameMarketOwner(owner), async publish => publish());
        this.clearRemovedPluginUpgrades(pluginId, marketOwnerKey(this.ports, owner), owner);
      }
      return { ok: true };
    });
  }

  private clearRemovedPluginUpgrades(pluginId: string, ownerKey: string, owner?: ActiveAppSession): void {
    this.clearDeferredManualUpgradeForPlugin(pluginId, ownerKey);
    this.clearAutomaticUpgradeConsentHoldsForPlugin(pluginId, owner);
    this.idleUpgradeCoordinator?.resolveWhere(entry => entry.pluginId === pluginId && entry.ownerKey === ownerKey);
  }

  private trackMarketRemoval(
    ledger: PluginMarketLedger, record: PluginMarketInstallationRecord, subject: string | null,
    owner: ActiveAppSession, onRemoved?: () => void,
  ): (remove: (publish: () => void) => Promise<void>) => Promise<void> {
    const ownerKey = marketOwnerKey(this.ports, owner);
    return async remove => {
      let removalTargetValidated = false;
      let removalFailed = false;
      try {
        await ledger.removeWithInstallation(record, subject, () => requireSameMarketOwner(owner), remove, () => {
          removalTargetValidated = true;
        });
      } catch (error) {
        removalFailed = true;
        throw error;
      } finally {
        if (removalTargetValidated) {
          try {
            onRemoved?.();
            this.clearRemovedPluginUpgrades(record.pluginId, ownerKey, owner);
          } catch (error) {
            if (!removalFailed) throw error;
            log.warn('market plugin post-removal cleanup failed', { pluginId: record.pluginId });
          }
        }
      }
    };
  }

  prepareLocalUninstallTracking(target: string | InstalledGhost): ((remove: (commit: () => void) => Promise<void>) => Promise<void>) | null {
    requireDesktopEffects(this.ports);
    let owner: ActiveAppSession;
    try {
      owner = captureMarketOwner();
    } catch {
      return null;
    }
    const ledger = this.ledgerForOwner(owner);
    const ghost = typeof target === 'string'
      ? findInstalledGhostByInstanceId(listMarketInstallations(this.ports), target)
      : target;
    if (!ghost) return null;
    const record = ledger.installationForLocalUninstall({
      ghostId: ghost.manifest.id, version: ghost.manifest.version,
      ...deliveryNamespaceFields(ghost),
    });
    if (!record) return null;
    assertMemberMayRemoveMarketPlugin(record);
    const identity = readInstalledMarketManifestIdentity(ghost.dir);
    if (!identity || identity.manifest.id !== record.ghostId || identity.manifest.version !== record.version ||
        !verifyInstalledMarketManifest(record, identity, {
      allowLegacyRecordWithoutDigest: true,
    })) return null;
    const installSubject = this.ports.defaultInstallSubject(owner);
    return this.trackMarketRemoval(ledger, record, installSubject, owner);
  }

  async listSources(): Promise<MarketSourceSummary[]> {
    this.checkReadScope();
    return this.runForOwner((owner) => this.readOnlySources(owner).listSources());
  }

  async addSource(input: {
    source: string;
    ref?: string;
    sparsePaths?: string[];
  }): Promise<MarketSourceSummary> {
    requireDesktopEffects(this.ports);
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        return this.sourceManagerForOwner(owner).addSource(input);
      }),
    );
  }

  async addLocalSourceFromPicker(
    defaultPath?: string,
  ): Promise<{ canceled: true } | { canceled: false; summary: MarketSourceSummary }> {
    requireDesktopEffects(this.ports);
    const owner = captureMarketOwner();
    const picked = await this.effects.selectDirectory({
      properties: ['openDirectory'],
      ...(defaultPath ? { defaultPath } : {}),
    });
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return { canceled: true };
    requireSameMarketOwner(owner);
    return { canceled: false, summary: await this.addSource({ source: dir }) };
  }

  async removeSource(name: string): Promise<{ ok: true }> {
    requireDesktopEffects(this.ports);
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
        const config = store.get(name);
        const result = await this.sourceManagerForOwner(owner).removeSource(name);
        if (config) this.customGitRefreshRetries.delete(this.customGitRefreshRetryKey(owner, config));
        this.clearAutomaticUpgradeConsentHoldsForCustomSource(owner, name);
        return result;
      }),
    );
  }

  async refreshSource(name: string): Promise<MarketSourceSummary> {
    requireDesktopEffects(this.ports);
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
        const config = store.get(name);
        const result = await this.sourceManagerForOwner(owner).refreshSource(name);
        if (config) this.customGitRefreshRetries.delete(this.customGitRefreshRetryKey(owner, config));
        return result;
      }),
    );
  }

  private customGitRefreshRetryKey(owner: ActiveAppSession, config: MarketSourceConfig): string {
    return JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation,
      config.name, config.addedAt, marketSourceKey(config.source)]);
  }

  async refreshCustomGitSourcesForBackground(
    options: PluginMarketSnapshotOptions = {},
  ): Promise<PluginMarketSnapshot | null> {
    requireDesktopEffects(this.ports);
    const owner = captureMarketOwner();
    const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
    const configs = store.list().filter(config => config.source.type === 'git');
    const liveRetryKeys = new Set(configs.map(config => this.customGitRefreshRetryKey(owner, config)));
    for (const key of this.customGitRefreshRetries.keys()) {
      if (!liveRetryKeys.has(key)) this.customGitRefreshRetries.delete(key);
    }
    const refreshIntervalMs = 30 * 60 * 1000;
    let refreshed = false;
    for (const config of configs) {
      requireSameMarketOwner(owner);
      const sourceKey = marketSourceKey(config.source);
      const retryKey = this.customGitRefreshRetryKey(owner, config);
      await this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        const current = store.get(config.name);
        if (!current || current.addedAt !== config.addedAt ||
            marketSourceKey(current.source) !== sourceKey) return;
        const now = Date.now();
        const syncedAt = Date.parse(current.lastSyncedAt ?? '');
        if (Number.isFinite(syncedAt) && now - syncedAt < refreshIntervalMs) return;
        const retry = this.customGitRefreshRetries.get(retryKey);
        if (retry && now < retry.retryAfter) return;
        try {
          await this.sourceManagerForOwner(owner).refreshSource(config.name);
          requireSameMarketOwner(owner);
          this.customGitRefreshRetries.delete(retryKey);
          refreshed = true;
        } catch (error) {
          requireSameMarketOwner(owner);
          const failures = (retry?.failures ?? 0) + 1;
          const retryAfter = Date.now() + Math.min(refreshIntervalMs * 2 ** Math.min(failures - 1, 4), 6 * 60 * 60 * 1000);
          this.customGitRefreshRetries.set(retryKey, { failures, retryAfter });
          log.warn('custom marketplace background refresh failed', {
            code: isIpcError(error) ? error.code : 'INTERNAL', failures, retryAfter,
          });
        }
      });
    }
    requireSameMarketOwner(owner);
    return refreshed ? this.snapshot({ ...options, customSourcesOnly: true }) : null;
  }

  async gitPreflight(): Promise<GitPreflightResult> {
    requireDesktopEffects(this.ports);
    return checkGitPreflight();
  }

  private async customDetail(
    ref: {
      marketName: string;
      ghostId: string;
    },
    includeReadme = false,
  ): Promise<PluginMarketDetail> {
    return this.runForOwner(async (owner) => {
      const iconProjectionGeneration = this.ports.desktopEffects
        ? this.customIconProjectionGeneration
        : this.nextCustomIconProjectionGeneration();
      const manager = marketOperation() ? this.readOnlySources(owner) : this.sourceManagerForOwner(owner);
      return manager.withDiscoveredSource(ref.marketName, async (discovered) => {
        if (!discovered.result.ok) {
          throwIpcError(discovered.result.code, discovered.result.detail ?? discovered.result.code);
        }
        const plugin = discovered.result.marketplace.plugins.find(
          (candidate) => candidate.ghostId === ref.ghostId,
        );
        if (!plugin) {
          throwIpcError('NOT_FOUND', 'The Plugin is no longer listed by this marketplace');
        }
        const item = this.customToItem(
          {
            config: discovered.config,
            plugin,
            sourceIdentity: discovered.sourceIdentity,
            sourceId: discovered.sourceId,
            sourceIds: customSourceIdsOf(manager),
            iconKey: await customMarketIconKey(
              owner,
              discovered.config,
              plugin,
              iconProjectionGeneration,
            ),
          },
          this.localInstallSnapshot(this.ledgerForOwner(owner)),
        );
        return carryInstallSnapshot(item, {
          ...item,
          manifest: plugin.manifest,
          ...(includeReadme
            ? {
                readme: plugin.manifest.readme
                  ? await readGhostReadmeFromDir(plugin.dir, plugin.manifest, this.ports.locale(), discoveredPackageReads.get(plugin))
                  : null,
              }
            : {}),
        });
      });
    });
  }

  private async customInstall(
    ref: { marketName: string; ghostId: string },
    options: PluginMarketInstallOptions & { automaticTrigger?: PluginIdleUpgradeTrigger },
    consent: GhostInstallConsentPolicy,
    owner = captureMarketOwner(),
    assertCurrent?: () => void,
    assertScope = assertCurrent,
    progress?: PluginInstallProgress,
    operationEvidence?: RemoteOperationEvidence | null,
  ): Promise<PluginMarketInstallResult> {
    const automatic = consent.mode === 'automatic';
    const automaticTrigger: PluginIdleUpgradeTrigger = options.automaticTrigger ?? 'background';
    if (options.expectedManifest === undefined) {
      throwIpcError(
        'INVALID_PARAMS',
        'Custom Plugin install must be bound to the selected manifest',
      );
    }
    const ledger = this.ledgerForOwner(owner);
    const manager = this.sourceManagerForOwner(owner);
    requireSameMarketOwner(owner);
    const packedAttempt = await manager.withDiscoveredSource(ref.marketName, async (discovered) => {
        if (!discovered.result.ok) {
          throwIpcError(discovered.result.code, discovered.result.detail ?? discovered.result.code);
        }
        const plugin = discovered.result.marketplace.plugins.find(
          (candidate) => candidate.ghostId === ref.ghostId,
        );
        if (!plugin) {
          throwIpcError('NOT_FOUND', 'The Plugin is no longer listed by this marketplace');
        }
        const pluginId = customMarketPluginId(ref.marketName, plugin.ghostId);
        const releaseId = customMarketReleaseId(ref.marketName, plugin.ghostId, plugin.version);
        if (releaseId !== options.expectedReleaseId) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
        }
        const existing = installedGhostMatchingMarketPluginNow(plugin, this.ports);
        if (automatic && isPluginDowngrade(plugin.version, existing)) {
          throwIpcError('PRECONDITION_FAILED', 'Automatic Plugin downgrade is not allowed');
        }
        const sourceKey = marketSourceKey(discovered.config.source);
        const currentRecord = ledger.installationForPlugin(plugin);
        const reviewInstalledIdentity = existing
          ? readInstalledMarketManifestIdentity(existing.dir)
          : null;
        const matchesSelectedRoute = Boolean(
          existing &&
          currentRecord?.installed &&
          currentRecord.pluginId === pluginId &&
          currentRecord.sourceKey === sourceKey &&
          reviewInstalledIdentity &&
          verifyInstalledMarketManifest(currentRecord, reviewInstalledIdentity),
        );
        if (existing && !matchesSelectedRoute && options.allowSourceReplacement !== true) {
          throwIpcError('ALREADY_EXISTS', 'A local Plugin already uses this Plugin ID');
        }
        const installedProofAtReview = matchesSelectedRoute && currentRecord && existing
          ? installedSourceProofOf(currentRecord, customSourceIdsOf(manager), existing)
          : null;
        const installedSourceIdAtReview = installedProofAtReview
          ? installedSourceIdFromProof(installedProofAtReview)
          : null;
        const sourceSwitch =
          installedProofAtReview?.kind === 'receipt-mismatch' ||
          isCustomSourceSwitch(installedSourceIdAtReview, discovered.sourceId);
        if (automatic && sourceSwitch) throw new CustomSourceSwitchConsentRequiredError();
        const replacesSource = Boolean(existing && (!matchesSelectedRoute || sourceSwitch));
        if (
          existing &&
          !replacesSource &&
          existing.approval.state === 'approved' &&
          isPluginDowngrade(plugin.version, existing)
        ) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin downgrade is not allowed');
        }
        const assertCustomApprovalStateUnchanged = (installedNow: InstalledGhost | null): void => {
          if (!installedNow) return;
          if (options.expectedInstalledApproval === undefined) {
            throwIpcError(
              'PRECONDITION_FAILED',
              'Plugin approval state was not bound to the market update',
            );
          }
          if (
            ghostInstallApprovalToken(installedNow.approval) !== options.expectedInstalledApproval
          ) {
            throwIpcError('PRECONDITION_FAILED', 'Plugin approval state changed during the update');
          }
        };
        assertCustomApprovalStateUnchanged(existing ?? null);
        requireSameMarketOwner(owner);
        const packed = await this.effects.packCustomMarketPlugin({
          pluginDir: plugin.dir,
          expected: options.expectedManifest,
          expectedGhostId: plugin.ghostId,
          expectedVersion: plugin.version,
        });
        return {
          packed,
          plugin,
          pluginId,
          releaseId,
          existing,
          sourceKey,
          reviewInstalledIdentity,
          sourceType: discovered.config.source.type,
          sourceIdentity: discovered.sourceIdentity,
          sourceId: discovered.sourceId,
          sourceIdKeyId: manager.sourceKeyId(),
          sourceSwitch,
          replacesSource,
          assertCustomApprovalStateUnchanged,
        };
      });
    let packageScheduled = false;
    try {
        const {
          packed,
          plugin,
          pluginId,
          releaseId,
          existing,
          sourceKey,
          reviewInstalledIdentity,
          sourceType,
          sourceIdentity,
          sourceId,
          sourceIdKeyId,
          sourceSwitch,
          replacesSource,
          assertCustomApprovalStateUnchanged,
        } = packedAttempt;
        let replacedRoute: PluginMarketInstallationRecord | null = null;
        let replacedRouteWasSuppressed = false;
        let packageLanded = false;
        let sourceChanged = false;
        requireSameMarketOwner(owner);
        const consentInstalled = installedGhostMatchingMarketPluginNow(plugin, this.ports);
        const allowDeferAfterEngineTurns =
          consent.mode === 'prompt' &&
          !operationEvidence &&
          Boolean(consentInstalled) &&
          !replacesSource;
        const consentDecision: GhostInstallConsentDecision = 'rejection' in packed.inspected
            ? { mode: 'unprompted' }
            : await obtainGhostInstallConsent(
                consent.mode === 'prompt'
                  ? {
                      ...consent,
                      trust: packed.inspected.trust.level,
                      originSource: sourceIdentity ?? undefined,
                      ...(allowDeferAfterEngineTurns ? { allowDeferAfterEngineTurns: true as const } : {}),
                      ...(replacesSource ? { force: true, freshGrant: true, originSourceChanged: true as const } : {}),
                    }
                  : consent,
                consentInstalled,
                packed.inspected.manifest,
                packed.inspected.packageSha256,
              );
        const commit = (assertScheduled?: () => void) => this.effects.commitCustomMarketPlugin(packed, {
          expectedGhostId: plugin.ghostId,
          expectedVersion: plugin.version,
          consent: consentDecision,
          sourceChanged: () => sourceChanged,
          beforeCommit: async () => {
            requireSameMarketOwner(owner);
            assertScheduled?.();
            assertCurrent?.();
            if (automatic) {
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(this.ports), existing, automaticTrigger);
            }
            const live = manager.getConfig(ref.marketName);
            if (!live || marketSourceKey(live.source) !== sourceKey) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'The marketplace source changed during the install',
              );
            }
            const current = installedGhostMatchingMarketPluginNow(plugin, this.ports);
            if (Boolean(current) !== Boolean(existing)) {
              throwIpcError(
                'PRECONDITION_FAILED',
                current
                  ? 'A local Plugin appeared with this Plugin ID during the install'
                  : 'Plugin was uninstalled while the install was packaging',
              );
            }
            const currentIdentity = current
              ? readInstalledMarketManifestIdentity(current.dir)
              : null;
            if (
              current &&
              reviewInstalledIdentity &&
              (!currentIdentity ||
                currentIdentity.rawManifestSha256 !== reviewInstalledIdentity.rawManifestSha256)
            ) {
              throwIpcError('PRECONDITION_FAILED', 'Installed Plugin changed during the install');
            }
            if (current && !reviewInstalledIdentity && options.allowSourceReplacement !== true) {
              throwIpcError('PRECONDITION_FAILED', 'Installed Plugin manifest is unreadable');
            }
            if (
              current &&
              !replacesSource &&
              current.approval.state === 'approved' &&
              isPluginDowngrade(plugin.version, current)
            ) {
              throwIpcError('PRECONDITION_FAILED', 'Plugin downgrade is not allowed');
            }
            assertCustomApprovalStateUnchanged(current ?? null);
            const record = ledger.installationForPlugin(plugin);
            const routeStillMatches = Boolean(current && record?.installed &&
              record.pluginId === pluginId && record.sourceKey === sourceKey &&
              currentIdentity && verifyInstalledMarketManifest(record, currentIdentity));
            if (current && !routeStillMatches && options.allowSourceReplacement !== true) {
              throwIpcError('PRECONDITION_FAILED', 'Installed Plugin source changed');
            }
            const installedProofAtCommit = routeStillMatches && record && current
              ? installedSourceProofOf(record, customSourceIdsOf(manager), current)
              : null;
            const actualSourceSwitch = Boolean(
              installedProofAtCommit &&
              (installedProofAtCommit.kind === 'receipt-mismatch' ||
                isCustomSourceSwitch(installedSourceIdFromProof(installedProofAtCommit), sourceId)),
            );
            if (actualSourceSwitch && (automatic || !sourceSwitch)) {
              if (automatic) throw new CustomSourceSwitchConsentRequiredError();
              throwIpcError('PRECONDITION_FAILED', 'The installed Plugin came from another source');
            }

            sourceChanged = Boolean(current && (!routeStillMatches || actualSourceSwitch));
            if (sourceChanged !== replacesSource) {
              throwIpcError('PRECONDITION_FAILED', 'The installed Plugin source changed during the update');
            }
          },
          expectedInstalledApproval: options.expectedInstalledApproval,
          assertCurrent: assertScheduled
            ? () => { assertScheduled(); assertScope?.(); }
            : assertScope,
          beforePackagePlacement: () => {
            requireSameMarketOwner(owner);
            assertScheduled?.();
            assertCurrent?.();
            if (automatic) {
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(this.ports), existing, automaticTrigger);
            }
            const record = ledger.installationForPlugin(plugin);
            const routeStillMatches = Boolean(
              existing &&
              record?.installed &&
              record.pluginId === pluginId &&
              record.sourceKey === sourceKey &&
              reviewInstalledIdentity &&
              verifyInstalledMarketManifest(record, reviewInstalledIdentity),
            );
            if (existing && !routeStillMatches && options.allowSourceReplacement !== true) {
              throwIpcError('PRECONDITION_FAILED', 'Installed Plugin source changed');
            }
            const currentInLock = installedGhostMatchingMarketPluginNow(plugin, this.ports);
            if (Boolean(currentInLock) !== Boolean(existing)) {
              throwIpcError(
                'PRECONDITION_FAILED',
                currentInLock
                  ? 'A local Plugin appeared with this Plugin ID during the install'
                  : 'Plugin was uninstalled while the install was packaging',
              );
            }
            assertCustomApprovalStateUnchanged(currentInLock ?? null);
            const installedProofInLock = routeStillMatches && record && currentInLock
              ? installedSourceProofOf(record, customSourceIdsOf(manager), currentInLock)
              : null;
            const actualSourceSwitchInLock = Boolean(
              installedProofInLock &&
              (installedProofInLock.kind === 'receipt-mismatch' ||
                isCustomSourceSwitch(installedSourceIdFromProof(installedProofInLock), sourceId)),
            );
            if (actualSourceSwitchInLock && (automatic || !sourceSwitch)) {
              if (automatic) throw new CustomSourceSwitchConsentRequiredError();
              throwIpcError('PRECONDITION_FAILED', 'The installed Plugin came from another source');
            }
            const sourceChangedInLock = Boolean(currentInLock && (!routeStillMatches || actualSourceSwitchInLock));
            if (sourceChangedInLock !== replacesSource) {
              throwIpcError('PRECONDITION_FAILED', 'The installed Plugin source changed during the update');
            }
            if (existing && record?.installed && !routeStillMatches) {
              replacedRouteWasSuppressed = this.detachMarketRouteForReplacement(
                ledger,
                record,
                this.ports.defaultInstallSubject(owner),
              );
              replacedRoute = record;
            }
          },
          ...(automatic ? {
            beforeRuntimeStopInLock: () => {
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(this.ports), existing, automaticTrigger);
            },
          } : assertScheduled ? { beforeRuntimeStopInLock: assertScheduled } : {}),
          onPackagePlaced: () => {
            packageLanded = true;
          },
          withCommitLock: (fn) =>
            this.withMutation(customMarketPluginId(ref.marketName, ref.ghostId), () =>
              this.withMutation(SOURCE_MUTATION_KEY, () =>
                withPluginDeliveryInstallLock({ ghostId: plugin.ghostId, namespace: null }, fn),
              ),
            ),
          afterCommit: async (_installed, _packagedManifest, evidence) => {
            const manifestDigest = evidence.legacyManifestDigest;
            await this.withCapturedLedgerMutation(ledger, () => {
              const record: PluginMarketInstallationRecord = {
                pluginId,
                ghostId: plugin.ghostId,
                releaseId,
                version: plugin.version,
                sha256: 'custom-unverified',
                scope: 'public',
                organizationId: null,
                namespace: null,
                source: sourceType === 'git' ? 'git-market' : 'local-market',
                installed: true,
                updatedAt: new Date().toISOString(),
                sourceKey,
                manifestDigest,
                rawManifestSha256: evidence.rawManifestSha256,
                ...(sourceId && sourceIdKeyId
                  ? {
                      sourceIdBinding: {
                        sourceId,
                        sourceKey,
                        rawManifestSha256: evidence.rawManifestSha256,
                        keyId: sourceIdKeyId,
                        ...(_installed.approval?.state === 'approved'
                          ? { approval: ghostInstallApprovalToken(_installed.approval) }
                          : {}),
                      },
                    }
                  : {}),
              };
              ledger.upsertInstallation(record);
              stageRemoteOperationBinding(operationEvidence, ledger, record, _installed);
            });
            replacedRoute = null;
          },
        }).catch((error) => {
          if (!packageLanded && replacedRoute) {
            this.restoreMarketRouteAfterFailedReplacement(
              ledger,
              replacedRoute,
              this.ports.defaultInstallSubject(owner),
              replacedRouteWasSuppressed,
            );
          }
          throw error;
        });
        requireSameMarketOwner(owner);
        if (consentDecision.mode === 'confirmed' && consentDecision.deferAfterEngineTurns && consentInstalled) {
          const runtimeId = installedGhostStoragePart(consentInstalled);
          if (countRunningPluginEngineTurns(runtimeId) > 0) {
            this.scheduleDeferredManualUpgrade({
              key: this.deferredManualUpgradeKey(owner, pluginId),
              owner,
              ownerKey: marketOwnerKey(this.ports, owner),
              pluginId,
              releaseId,
              contentKey: ghostManifestDigest(plugin.manifest),
              runtimeId,
              kind: 'custom',
              tempPath: packed.tempPath,
              pluginName: consentInstalled.manifest.name,
              progress,
              commit,
            });
            packageScheduled = true;
            return { ghost: consentInstalled, deferred: true as const };
          }
        }
        progress?.installing();
        return await commit();
    } finally {
      if (!packageScheduled) await fs.promises.rm(packedAttempt.packed.tempPath, { force: true }).catch(() => undefined);
    }
  }

  private customSourceNamesSafe(owner?: ActiveAppSession): string[] {
    try {
      if (owner) requireSameMarketOwner(owner);
      const store = owner
        ? this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'))
        : this.sourceStore;
      return store.list(marketOperation() ? { repair: false } : undefined).map((source) => source.name);
    } catch {
      return [];
    }
  }

  private nextCustomIconProjectionGeneration(): string {
    return (this.customIconProjectionGeneration = crypto
      .randomBytes(PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH / 2)
      .toString('hex'));
  }

  private async discoverCustomEntriesBounded(
    owner: ActiveAppSession,
    iconProjectionGeneration: string,
    configuredSourceNames: readonly string[],
  ): Promise<CustomMarketDiscovery> {
    const progress: CustomMarketDiscoveryProgress = {
      entries: [],
      settledSourceNames: new Set<string>(),
      unavailableSourceNames: new Set<string>(),
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const unavailable = new Promise<CustomMarketDiscovery>((resolve) => {
      timeout = setTimeout(() => {
        const unavailableSourceNames = new Set(progress.unavailableSourceNames);
        for (const name of configuredSourceNames) {
          if (!progress.settledSourceNames.has(name)) unavailableSourceNames.add(name);
        }
        log.warn('custom marketplace snapshot discovery timed out', {
          markets: configuredSourceNames.length,
        });
        resolve({
          entries: [...progress.entries],
          unavailableSourceNames: [...unavailableSourceNames],
        });
      }, CUSTOM_MARKET_SNAPSHOT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        this.discoverCustomEntriesSafe(
          owner,
          iconProjectionGeneration,
          configuredSourceNames,
          progress,
        ),
        unavailable,
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private async discoverCustomEntriesSafe(
    owner: ActiveAppSession,
    iconProjectionGeneration: string,
    configuredSourceNames: readonly string[],
    progress: CustomMarketDiscoveryProgress,
  ): Promise<CustomMarketDiscovery> {
    try {
      const manager = marketOperation() ? this.readOnlySources(owner) : this.sourceManagerForOwner(owner);
      await manager.forEachDiscoveredSource(async ({ config, result, sourceIdentity, sourceId }) => {
        if (!result.ok) {
          progress.unavailableSourceNames.add(config.name);
          progress.settledSourceNames.add(config.name);
          log.warn('custom marketplace discovery failed', {
            market: config.name,
            code: result.code,
          });
          return;
        }
        if (result.marketplace.unreadableCount > 0) {
          log.warn('custom marketplace has unreadable plugin entries', {
            market: config.name,
            unreadableCount: result.marketplace.unreadableCount,
          });
        }
        const sourceEntries: CustomMarketEntry[] = [];
        for (const plugin of result.marketplace.plugins) {
          sourceEntries.push({
            config,
            plugin,
            sourceIdentity,
            sourceId,
            sourceIds: customSourceIdsOf(manager),
            iconKey: await customMarketIconKey(owner, config, plugin, iconProjectionGeneration),
          });
        }
        progress.entries.push(...sourceEntries);
        progress.settledSourceNames.add(config.name);
      });
    } catch (error) {
      log.warn('custom marketplace enumeration failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      for (const name of configuredSourceNames) {
        if (!progress.settledSourceNames.has(name)) progress.unavailableSourceNames.add(name);
      }
    }
    return {
      entries: [...progress.entries],
      unavailableSourceNames: [...progress.unavailableSourceNames],
    };
  }

  private projectCustomItems(
    entries: readonly CustomMarketEntry[],
    local?: LocalInstallSnapshot,
  ): PluginMarketItem[] {
    const snapshot = local ?? this.localInstallSnapshot();
    return entries.map((entry) => this.customToItem(entry, snapshot));
  }

  private customToItem(entry: CustomMarketEntry, local: LocalInstallSnapshot): PluginMarketItem {
    const { config, plugin } = entry;
    const pluginId = customMarketPluginId(config.name, plugin.ghostId);
    const releaseId = customMarketReleaseId(config.name, plugin.ghostId, plugin.version);
    const ghost = snapshotGhost(local, plugin);
    const record = snapshotInstallation(local, plugin);
    const identity = snapshotManifestIdentity(local, ghost);
    const matchesUpdateRoute = Boolean(
      ghost &&
      record?.installed &&
      record.pluginId === pluginId &&
      record.sourceKey === marketSourceKey(config.source) &&
      identity &&
      verifyInstalledMarketManifest(record, identity),
    );
    const conflict = Boolean(ghost && !matchesUpdateRoute);
    const iconKey = entry.iconKey;
    const { sourceIdentity } = entry;
    const installedSourceProof = ghost && record?.installed && record.pluginId === pluginId && identity &&
      verifyInstalledMarketManifest(record, identity)
      ? installedSourceProofOf(record, entry.sourceIds, ghost)
      : null;
    const installedSourceId = installedSourceProof ? installedSourceIdFromProof(installedSourceProof) : null;
    const sourceSwitch = matchesUpdateRoute && (
      installedSourceProof?.kind === 'receipt-mismatch' ||
      isCustomSourceSwitch(installedSourceId, entry.sourceId)
    );
    const installState: PluginMarketItem['installState'] = conflict
      ? 'conflict'
      : !matchesUpdateRoute
        ? 'not-installed'
        : !sourceSwitch && (record?.releaseId === releaseId || isPluginDowngrade(plugin.version, ghost))
          ? 'installed'
          : 'update-available';
    const whenToUse = stripDirectionalControls(plugin.manifest.whenToUse ?? '').trim();
    const projected: PluginMarketItem = withInstallSnapshot({
      pluginId,
      ghostId: plugin.ghostId,
      namespace: null,
      name: stripDirectionalControls(plugin.manifest.name),
      description:
        plugin.manifest.description != null
          ? stripDirectionalControls(plugin.manifest.description)
          : null,
      ...(whenToUse && whenToUse.length <= GHOST_MANIFEST_SUMMARY_MAX_CHARS ? { whenToUse } : {}),
      author:
        plugin.manifest.author != null ? stripDirectionalControls(plugin.manifest.author) : null,
      scope: 'public',
      organizationId: null,
      defaultInstall: false,
      releaseId,
      version: plugin.version,
      publishedAt: config.lastSyncedAt ?? config.addedAt,
      icon: null,
      ...(iconKey !== null ? { customIconKey: iconKey } : {}),
      installState,
      enabled: matchesUpdateRoute ? (ghost?.enabled ?? null) : null,
      sourceType: config.source.type === 'git' ? 'git-market' : 'local-market',
      sourceMarketName: config.name,
      ...(sourceIdentity ? { sourceIdentity } : {}),
      ...(installedSourceId ? { installedSourceId } : {}),
      ...(installState === 'update-available' && sourceSwitch ? { updateRequiresConsent: true as const } : {}),
    }, local);
    customAttentionContentKeys.set(projected, ghostManifestDigest(plugin.manifest));
    return projected;
  }

  private async runForOwner<T>(operation: (owner: ActiveAppSession) => Promise<T>): Promise<T> {
    const owner = captureMarketOwner();
    let result: T;
    try {
      result = await operation(owner);
    } catch (error) {
      requireSameMarketOwner(owner);
      throw error;
    }
    requireSameMarketOwner(owner);
    return result;
  }

  private readOnlySources(owner: ActiveAppSession) {
    const check = () => requireSameMarketOwner(owner);
    check();
    const directory = ownerScopedUserDataPath('plugin-market');
    return readOnlyMarketSources(directory, check, root => marketPackageReads(root, check),
      this.sourceStore.bind(path.join(directory, 'sources.v1.json')));
  }

  private sourceManagerForOwner(owner: ActiveAppSession): MarketSourceManager {
    requireSameMarketOwner(owner);
    return ownerMarketSources(ownerScopedUserDataPath('plugin-market'),
      this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json')));
  }

  private async installDetail(
    plugin: VisiblePluginDetail,
    options: {
      consent: GhostInstallConsentPolicy;
      byokBindingId?: string;
      byokBindingProviderIds?: string[];
      byokPrompt?: GhostInstallConsentPrompt;
      grantByokNetwork?: boolean;
      installSource?: PluginInstallChannel | 'organization_assignment';
      installInitiator?: PluginInstallInitiator;
      agentSource?: PluginAgentSource;
      isRemoteInstall?: boolean;
      installReporter?: PluginMarketInstallReporter | null;
      expectedInstalledApproval?: string;
      sourceReplacementMode?: ServerSourceReplacementMode;
      beforeCommitInLock?: () => void;
      beforeRuntimeStopInLock?: () => void;
      assertCurrent?: () => void;
      expectedInstalled: boolean;
      acquireMutation?: boolean;
      progress?: PluginInstallProgress;
      remoteOperation?: RemoteOperationEvidence;
    },
    owner = captureMarketOwner(),
    ledger = this.ledgerForOwner(owner),
    preflight?: LocalInstallSnapshot,
  ): Promise<PluginMarketInstallResult> {
    requireSameMarketOwner(owner);
    const report = options.installReporter === undefined ? this.captureInstallationReporter() : options.installReporter;
    let installation: InstallationAttribution | undefined;
    if (report) {
      const source = options.installSource;
      const channel = source === 'organization_assignment' ? 'system_assignment' : source ?? 'unknown';
      const system = channel === 'system_assignment' || channel === 'system_update' || channel === 'migration_restore';
      const dimensions = channel === 'agent_recommendation'
        ? { channel, initiator: 'unknown' as const, agentSource: options.agentSource ?? 'unknown' }
        : { channel, initiator: system ? 'system' as const : options.installInitiator ?? 'unknown' };
      const legacySource = source === 'organization_assignment' ? source
        : options.isRemoteInstall && !source ? 'remote_management' : undefined;
      installation = { report: report.report, dimensions, legacySource };
    }
    const serverPlugin = plugin;
    const local = preflight ?? this.localInstallSnapshot(ledger, undefined, plugin.ghostId);
    const legacyTarget = legacyOrganizationDeliveryTarget(plugin, local);
    plugin = organizationDeliveryTarget(this.ports, plugin, local, owner);
    const namespaceFromLogin = !hasDeliveryNamespace(legacyTarget) && hasDeliveryNamespace(plugin);
    if (
      plugin === serverPlugin && plugin.scope === 'organization' &&
      !hasDeliveryNamespace(plugin) &&
      (!local.ghosts.some((ghost) => ghost.manifest.id === plugin.ghostId && !hasDeliveryNamespace(ghost)) ||
        local.ghosts.some((ghost) => ghost.manifest.id === plugin.ghostId &&
          hasDeliveryNamespace(ghost) && ghost.namespace !== null))
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Organization Plugin namespace is unavailable');
    }
    const assertInstallIdentityCurrent = (): void => {
      requireSameMarketOwner(owner);
      if (options.consent.mode === 'exempt' &&
          ((options.consent.reason === 'byok-binding'
            ? !acceptsByokBinding(this.ports, owner, serverPlugin, options.byokBindingId ?? serverInstallation(ledger, plugin)?.byokBindingId)
            : this.serverDefaultInstallUpdateConsent(owner, ledger, serverPlugin).mode !== 'exempt') ||
           !this.ports.isGhostAvailableForActiveSession(plugin.ghostId))) {
        throw new SilentDefaultInstallCancelledError('Default Plugin delivery is no longer eligible');
      }
      if (namespaceFromLogin && trustedOrganizationNamespace(this.ports, serverPlugin, owner) !== plugin.namespace) {
        throwIpcError('PRECONDITION_FAILED', 'Organization Plugin identity changed during the install');
      }
    };
    const byokBindingId = options.byokBindingId ?? (options.consent.mode === 'exempt' && options.consent.reason === 'byok-binding'
      ? serverInstallation(ledger, plugin)?.byokBindingId ?? plugin.id : undefined);
    const assertByokBindingCurrent = byokBindingId === undefined ? undefined : () => {
      requireSameMarketOwner(owner);
      if (!acceptsByokBinding(this.ports, owner, serverPlugin, byokBindingId)) {
        throwIpcError('PRECONDITION_FAILED', 'BYOK binding is no longer eligible');
      }
    };
    if (owner.mode === 'local' && plugin.scope !== 'public') {
      throwIpcError('PERMISSION_DENIED', 'Local mode can only access public Plugins');
    }
    const admissionManifest = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
    if (!admissionManifest.ok) {
      throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
    }
    if (options.consent.mode === 'exempt' && options.consent.reason === 'byok-binding' &&
      !declaredGhostHarnesses(admissionManifest.manifest).some(harness => harness.byokModelRelay?.protocol === 'anthropic-messages')) {
      throwIpcError('PRECONDITION_FAILED', 'Bound Plugin does not declare enterprise BYOK relay');
    }
    if (options.byokBindingId || (options.consent.mode === 'exempt' && options.consent.reason === 'byok-binding')) {
      assertByokAcpBridgePermissions(admissionManifest.manifest);
    }
    const brokerPortError = ghostBrokerRedirectPortInstallError(admissionManifest.manifest);
    if (brokerPortError) {
      throwIpcError(brokerPortError.code, brokerPortError.reason);
    }
    const existing = snapshotGhost(local, plugin);
    const currentRecord = serverInstallation(ledger, plugin);
    if (currentRecord?.byokManaged && currentRecord.installed &&
      !(options.consent.mode === 'exempt' && options.consent.reason === 'byok-binding') &&
      !(options.consent.mode === 'prompt' && currentRecord.pluginId === plugin.id && (options.sourceReplacementMode === undefined || options.sourceReplacementMode === 'preserve-existing-source'))) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin is managed by an enterprise BYOK supplier');
    }
    if (isLegacySimulatorListing(plugin) && existing?.manifest.id === SIMULATOR_ID) {
      throwIpcError('PRECONDITION_FAILED', 'The migrated simulator cannot be replaced by a legacy-ID package');
    }
    const sourceReplacementMode = options.sourceReplacementMode ?? 'preserve-existing-source';
    if (
      sourceReplacementMode === 'organization-default-takeover' &&
      Boolean(existing) !== options.expectedInstalled
    ) {
      throw new SilentOrganizationDefaultTakeoverSupersededError(
        'Organization default Plugin takeover target presence changed',
      );
    }
    validateServerInstallSource(
      this.ports,
      plugin, existing, currentRecord, sourceReplacementMode, snapshotManifestIdentity(local, existing),
    );
    if (existing) {
      if (options.expectedInstalledApproval === undefined) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'Plugin approval state was not bound to the market update',
        );
      }
      if (ghostInstallApprovalToken(existing.approval) !== options.expectedInstalledApproval) {
        if (sourceReplacementMode === 'organization-default-takeover') {
          throw new SilentOrganizationDefaultTakeoverSupersededError(
            'Organization default Plugin takeover target approval changed',
          );
        }
        throwIpcError('PRECONDITION_FAILED', 'Plugin approval state changed during the update');
      }
    }

    assertInstallIdentityCurrent();
    options.progress?.expect(plugin.currentRelease.sizeBytes);
    const downloadServerRoot = this.ports.endpoint().replace(/\/+$/, '');
    const download = await this.api.download(plugin.id, plugin.currentRelease.id);
    assertInstallIdentityCurrent();
    const verifiedServerRoot = downloadServerRoot === this.ports.endpoint().replace(/\/+$/, '')
      ? downloadServerRoot : undefined;
    requireSameMarketOwner(owner);
    assertReviewedMarketDownload(download, serverPlugin);

    const tempPath = path.join(
      this.effects.tempRoot(),
      `cindy-plugin-${plugin.id}-${crypto.randomUUID()}.cindy`,
    );
    let packageScheduled = false;
    try {
      await this.effects.downloadVerifiedPlugin(download.url, download, tempPath, options.progress?.callbacks);
      requireSameMarketOwner(owner);
      const inspected = await this.ports.getGhostManager().inspect(tempPath, 'stored-release');
      if (!('rejection' in inspected)) {
        if (
          inspected.canonicalManifest.id !== plugin.ghostId ||
          inspected.canonicalManifest.version !== plugin.currentRelease.version
        ) {
          throwIpcError('GHOST_FILE_INVALID', 'Downloaded Plugin package identity changed');
        }
      }
      const consentInstalled = installedGhostMatchingMarketPluginNow(plugin, this.ports);
      const reviewSourceChanged = options.consent.mode === 'prompt'
        ? Boolean(
            consentInstalled &&
            (sourceReplacementMode === 'user-requested-source-change' ||
              sourceReplacementMode === 'organization-default-takeover') &&
            !serverRecordMatchesDelivery(
              this.ports,
              plugin,
              consentInstalled,
              serverInstallation(ledger, plugin),
              await readInstalledMarketManifestIdentityAsync(consentInstalled.dir),
            ),
          )
        : undefined;
      requireSameMarketOwner(owner);
      assertByokBindingCurrent?.();
      const allowDeferAfterEngineTurns =
        options.consent.mode === 'prompt' &&
        !options.remoteOperation &&
        options.expectedInstalled &&
        Boolean(consentInstalled) &&
        !reviewSourceChanged;
      const retainDownloads = currentRecord?.byokManaged && currentRecord.installed && consentInstalled
        && sourceReplacementMode === 'preserve-existing-source' && !options.grantByokNetwork
        ? { retainByokDownloadConfirmation: true as const } : {};
      const consent: GhostInstallConsentDecision = 'rejection' in inspected
          ? { mode: 'unprompted' }
          : await obtainGhostInstallConsent(
              options.consent.mode === 'prompt'
                ? {
                    ...options.consent,
                    ...retainDownloads,
                    trust: inspected.trust.level,
                    ...(plugin.scope === 'public' || plugin.scope === 'organization' ? { pluginScope: plugin.scope } : {}),
                    ...(allowDeferAfterEngineTurns ? { allowDeferAfterEngineTurns: true as const } : {}),
                    ...(reviewSourceChanged ? { force: true, freshGrant: true, originSourceChanged: true as const } : {}),
                  }
                : options.consent.mode === 'exempt' ? { ...options.consent, ...retainDownloads } : options.consent,
              consentInstalled,
              inspected.manifest,
              inspected.packageSha256,
            ).catch(async error => {
              if (!options.byokBindingId || !options.byokPrompt || !isGhostInstallConsentRequiredError(error)) throw error;
              assertInstallIdentityCurrent();
              return obtainGhostInstallConsent({
                mode: 'prompt', prompt: options.byokPrompt, initiator: 'user', origin: 'market', trust: inspected.trust.level,
                ...retainDownloads,
                target: { namespace: plugin.namespace ?? null, sourceChanged: false,
                  otherCopies: local.ghosts.filter(ghost => ghost.manifest.id === plugin.ghostId && ghost !== consentInstalled).length },
              }, consentInstalled, inspected.manifest, inspected.packageSha256);
            });
      requireSameMarketOwner(owner);
      const reclaimLegacyBareInstance = consent.mode === 'confirmed' && !options.byokBindingId && !options.expectedInstalled &&
        plugin.scope === 'organization' && typeof plugin.namespace === 'string' &&
        await this.effects.confirmLegacyLibraryReattach({
          ghostId: plugin.ghostId,
          namespace: plugin.namespace,
          pluginId: plugin.id,
          name: plugin.name,
        }).catch((error: unknown) => {
          log.warn('legacy library reattach prompt unavailable', { ghostId: plugin.ghostId, error: String(error) });
          return false;
        });
      requireSameMarketOwner(owner);
      const commit = (assertScheduled?: () => void) =>
        this.commitDownloadedPackage(
          tempPath,
          plugin,
          {
            consent,
            explicitInstall: options.consent.mode === 'prompt' && !options.byokBindingId,
            installation,
            byokBindingId: options.byokBindingId,
            byokBindingProviderIds: options.byokBindingProviderIds,
            ...(reclaimLegacyBareInstance ? { reclaimLegacyBareInstance: true } : {}),
            expectedInstalled: options.expectedInstalled,
            verifiedServerRoot,
            ...(options.remoteOperation ? { remoteOperation: options.remoteOperation } : {}),
            ...(reviewSourceChanged !== undefined ? { reviewSourceChanged } : {}),
            ...(options.expectedInstalledApproval !== undefined
              ? { expectedInstalledApproval: options.expectedInstalledApproval }
              : {}),
            sourceReplacementMode,
            beforeRuntimeStopInLock: assertScheduled ?? options.beforeRuntimeStopInLock,
            assertMutationCurrent: assertByokBindingCurrent,
            beforeCommitInLock: namespaceFromLogin
              ? () => {
                  assertInstallIdentityCurrent();
                  options.beforeCommitInLock?.();
                }
              : options.beforeCommitInLock,
            assertCurrent: assertScheduled || options.consent.mode === 'exempt'
              ? () => {
                  assertScheduled?.();
                  assertInstallIdentityCurrent();
                  options.assertCurrent?.();
                }
              : options.assertCurrent,
          },
          owner,
          ledger,
        );
      const apply = (assertScheduled?: () => void) => options.acquireMutation
        ? this.withMutation(plugin.id, async () => {
            requireSameMarketOwner(owner);
            assertScheduled?.();
            return commit(assertScheduled);
          })
        : commit(assertScheduled);
      if (consent.mode === 'confirmed' && consent.deferAfterEngineTurns && consentInstalled) {
        const runtimeId = installedGhostStoragePart(consentInstalled);
        if (countRunningPluginEngineTurns(runtimeId) > 0) {
          this.scheduleDeferredManualUpgrade({
            key: this.deferredManualUpgradeKey(owner, plugin.id),
            owner,
            ownerKey: marketOwnerKey(this.ports, owner),
            pluginId: plugin.id,
            releaseId: plugin.currentRelease.id,
            runtimeId,
            kind: 'server',
            tempPath,
            pluginName: consentInstalled.manifest.name,
            progress: options.progress,
            commit: apply,
          });
          packageScheduled = true;
          return { ghost: consentInstalled, deferred: true as const };
        }
      }
      options.progress?.installing();
      return { ghost: await apply() };
    } finally {
      if (!packageScheduled) await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  private async commitDownloadedPackage(
    tempPath: string,
    plugin: VisiblePluginSummary | VisiblePluginDetail,
    options: {
      consent: GhostInstallConsentDecision;
      byokBindingId?: string;
      byokBindingProviderIds?: string[];
      explicitInstall: boolean;
      installation?: InstallationAttribution;
      reclaimLegacyBareInstance?: boolean;
      expectedInstalledApproval?: string;
      sourceReplacementMode: ServerSourceReplacementMode;
      beforeCommitInLock?: () => void;
      beforeRuntimeStopInLock?: () => void;
      assertCurrent?: () => void;
      assertMutationCurrent?: () => void;
      expectedInstalled: boolean;
      verifiedServerRoot?: string;
      remoteOperation?: RemoteOperationEvidence;
      reviewSourceChanged?: boolean;
    },
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
  ): Promise<InstalledGhost> {
    return withPluginDeliveryInstallLock(plugin, async () => {
      const installedNow = installedGhostMatchingMarketPluginNow(plugin, this.ports);
      const currentRecordNow = serverInstallation(ledger, plugin);
      if (isLegacySimulatorListing(plugin) && installedNow?.manifest.id === SIMULATOR_ID) {
        throwIpcError('PRECONDITION_FAILED', 'The migrated simulator cannot be replaced by a legacy-ID package');
      }
      if (Boolean(installedNow) !== options.expectedInstalled) {
        if (options.sourceReplacementMode === 'organization-default-takeover') {
          throw new SilentOrganizationDefaultTakeoverSupersededError(
            'Organization default Plugin takeover target presence changed',
          );
        }
        throwIpcError(
          'PRECONDITION_FAILED',
          installedNow
            ? 'A local Plugin appeared with this Plugin ID during the install'
            : 'Plugin was uninstalled while the update was downloading',
        );
      }
      const sourceChanged = validateServerInstallSource(
        this.ports,
        plugin, installedNow, currentRecordNow, options.sourceReplacementMode,
      );
      if (installedNow) {
        if (options.expectedInstalledApproval === undefined) {
          throwIpcError(
            'PRECONDITION_FAILED',
            'Plugin approval state was not bound to the market update',
          );
        }
        if (
          ghostInstallApprovalToken(installedNow.approval) !== options.expectedInstalledApproval
        ) {
          if (options.sourceReplacementMode === 'organization-default-takeover') {
            throw new SilentOrganizationDefaultTakeoverSupersededError(
              'Organization default Plugin takeover target approval changed',
            );
          }
          throwIpcError(
            'PRECONDITION_FAILED',
            'Plugin approval state changed while the update was downloading',
          );
        }
      }
      requireSameMarketOwner(owner);
      const resubscribeSubject = options.explicitInstall ? this.ports.defaultInstallSubject(owner) : null;
      if (options.reviewSourceChanged !== undefined && sourceChanged !== options.reviewSourceChanged) {
        throwIpcError('PRECONDITION_FAILED', 'The installed Plugin source changed during the update');
      }
      const simulatorMigration = installedNow?.manifest.id === LEGACY_SIMULATOR_ID && isSimulatorMigrationTarget(plugin);
      if (simulatorMigration && (!currentRecordNow || sourceChanged)) {
        throwIpcError('PRECONDITION_FAILED', 'Simulator migration requires its original market source');
      }
      const replacingSource = sourceChanged &&
        options.sourceReplacementMode === 'user-requested-source-change' &&
        currentRecordNow?.installed === true;
      let routeDetached = false;
      let replacedRouteWasSuppressed = false;
      let packageLanded = false;
      const detachPreviousRoute = (): void => {
        requireSameMarketOwner(owner);
        options.beforeCommitInLock?.();
        if (!replacingSource || !currentRecordNow?.installed) return;
        replacedRouteWasSuppressed = this.detachMarketRouteForReplacement(
          ledger,
          currentRecordNow,
          this.ports.defaultInstallSubject(owner),
        );
        routeDetached = true;
      };
      const installed = await this.effects.installOrUpdateMarketGhostPackage(tempPath, {
        ghostId: plugin.ghostId,
        ...(simulatorMigration && currentRecordNow
          ? { simulatorPreviousRelId: installedGhostPhysicalRelId(installedNow),
              simulatorMarketRelease: { pluginId: plugin.id, releaseId: plugin.currentRelease.id,
                previousPackageSha256: currentRecordNow.sha256 } } : {}),
        pluginId: plugin.id,
        version: plugin.currentRelease.version,
        consent: options.consent,
        assertCurrent: options.assertCurrent,
        assertMutationCurrent: options.assertMutationCurrent,
        ...(options.reclaimLegacyBareInstance && !installedNow ? { reclaimLegacyBareInstance: true } : {}),
        ...(sourceChanged ? { sourceChanged: true } : {}),
        ...deliveryNamespaceFields(plugin),
        ...(plugin.ghostId === 'cindy-github' && plugin.scope === 'public' &&
          plugin.namespace == null ? { officialCindyGithub: true } : {}),
        pendingMarketRecord: {
          scope: plugin.scope,
          organizationId: plugin.organizationId ?? null,
          source: 'market',
          installed: true,
          sha256: plugin.currentRelease.sha256,
        },
        ...(options.expectedInstalledApproval !== undefined
          ? { expectedInstalledApproval: options.expectedInstalledApproval }
          : {}),
        ...(options.beforeCommitInLock || replacingSource
          ? { beforeCommitInLock: detachPreviousRoute }
          : {}),
        ...(options.beforeRuntimeStopInLock
          ? { beforeRuntimeStopInLock: options.beforeRuntimeStopInLock }
          : {}),
        ...(replacingSource
          ? {
              onPackagePlacedInLock: () => {
                packageLanded = true;
              },
            }
          : {}),
        afterCommitInLock: async (committed, evidence) => {
          const manifestIdentity = {
            manifest: evidence.canonicalManifest,
            rawManifestSha256: evidence.rawManifestSha256,
            legacyManifestDigest: evidence.legacyManifestDigest,
            legacyManifestDigests: [],
          };
          const next = await this.withCapturedLedgerMutation(ledger, () => {
            const priorBinding = currentRecordNow?.installed ? currentRecordNow : undefined;
            const bindingProviderIds = options.byokBindingId === undefined ? priorBinding?.byokBindingProviderIds : [...new Set([
              ...(options.byokBindingProviderIds ?? []),
              ...verifiedByokBindings(this.ports, owner, plugin, options.byokBindingId).map(provider => provider.id),
              ...(priorBinding ? retainedInvalidBindingProviderIds(priorBinding) : []),
            ])].sort();
            const next = { ...recordFrom(plugin, 'market', manifestIdentity),
              ...((options.byokBindingId ?? (currentRecordNow?.installed && currentRecordNow.pluginId === plugin.id ? currentRecordNow.byokBindingId : undefined)) ? { byokBindingId: (options.byokBindingId ?? currentRecordNow?.byokBindingId)! } : {}),
              ...(bindingProviderIds ? { byokBindingProviderIds: bindingProviderIds } : {}),
              ...((!currentRecordNow?.installed && (options.byokBindingId || (options.consent.mode === 'exempt' && options.consent.reason === 'byok-binding'))) || (currentRecordNow?.installed && currentRecordNow.byokManaged) ? { byokManaged: true as const } : {}),
              ...(options.verifiedServerRoot ? { serverRoot: options.verifiedServerRoot } : {}) };
            stageRemoteOperationBinding(options.remoteOperation, ledger, next, committed);
            if (simulatorMigration) {
              if (!currentRecordNow || !ledger.migrateSimulatorInstallation(currentRecordNow, next)) {
                throwIpcError('PRECONDITION_FAILED', 'Simulator market route changed during migration');
              }
            } else if (resubscribeSubject) {
              if (ledger.upsertInstallationAndClearOptOut(next, resubscribeSubject)) {
                log.info('default-install opt-out cleared by explicit market install', {
                  pluginId: plugin.id,
                  ghostId: plugin.ghostId,
                });
              }
            } else ledger.upsertInstallation(next);
            return next;
          });
          if (!options.installation) return;
          const installation = options.installation;
          let behavior: PluginInstallBehavior = 'new_install';
          if (sourceChanged) behavior = 'source_replacement';
          else if (installedNow) {
            if (currentRecordNow?.releaseId !== next.releaseId || installedNow.manifest.version !== next.version)
              behavior = 'update';
            else if (options.explicitInstall) behavior = 'reinstall';
            else return;
          } else if (currentRecordNow?.installed === false && currentRecordNow.pluginId === next.pluginId &&
              currentRecordNow.serverRoot && currentRecordNow.serverRoot === next.serverRoot &&
              currentRecordNow.scope === next.scope && currentRecordNow.organizationId === next.organizationId &&
              (currentRecordNow.source === 'market' || currentRecordNow.source === 'legacy-adopted')) {
            behavior = 'reinstall';
          }
          try {
            if (next.serverRoot) {
              const identity = pluginUsageIdentity(committed, next, manifestIdentity, next.serverRoot);
              if (!identity) return;
              const legacySource = behavior === 'new_install' ? installation.legacySource : undefined;
              installation.report(identity, { kind: 'install', installAttribution: { ...installation.dimensions, behavior } }, legacySource);
            }
          } catch { }
        },
      }).catch((error) => {
        if (routeDetached && !packageLanded && currentRecordNow) {
          this.restoreMarketRouteAfterFailedReplacement(
            ledger,
            currentRecordNow,
            this.ports.defaultInstallSubject(owner),
            replacedRouteWasSuppressed,
          );
        }
        throw error;
      });
      return installed;
    });
  }

  private async preparedSourceIds(): Promise<MarketSourceIdOf> {
    const sourceIds = createMarketSourceIdOf(ownerScopedUserDataPath('plugin-market', SOURCE_ID_KEY_DIR));
    await sourceIds.prepare?.();
    return sourceIds;
  }

  private async remoteOperationEvidence(
    remoteOperation: PluginMarketInstallContext['remoteOperation'],
  ): Promise<RemoteOperationEvidence | null> {
    if (!remoteOperation || !isPluginMarketOperationId(remoteOperation.operationId)) return null;
    const sourceIds = await this.preparedSourceIds();
    const controller = sourceIds.controllerTag?.(remoteOperation.controller) ?? null;
    const keyId = sourceIds.keyId();
    return controller && keyId ? { operationId: remoteOperation.operationId, controller, keyId } : null;
  }

  async withInstalledOperationIds<T extends PluginMarketItem>(
    items: readonly T[],
    controller: string,
    live?: {
      ghosts?(): readonly InstalledGhost[];
      instance?(instanceKey: string): InstalledInstanceFacts | undefined;
      onChanged?(): void;
    },
  ): Promise<T[]> {
    requireDesktopEffects(this.ports);
    let tag: string | null = null;
    let keyId: string | null = null;
    let ledger: PluginMarketLedger | null = null;
    if (controller && mayCarryOperationEvidence(items) && canCaptureMarketOwner()) {
      try {
        const owner = captureMarketOwner();
        const sourceIds = await this.preparedSourceIds();
        requireSameMarketOwner(owner);
        tag = sourceIds.controllerTag?.(controller) ?? null;
        keyId = sourceIds.keyId();
        ledger = this.ledgerForOwner(owner);
      } catch {
        tag = keyId = null;
        ledger = null;
      }
    }
    const liveGhosts = live?.ghosts?.();
    if (liveGhosts && live?.onChanged && marketPartOlderThanInstances(items, liveGhosts)) live.onChanged();
    const instances = new Map<string, InstalledInstanceFacts | undefined>();
    const currentInstance = (part: string): InstalledInstanceFacts | undefined | 'unchecked' => {
      if (!live) return 'unchecked';
      if (liveGhosts) {
        const ghost = liveGhosts.find((candidate) => installedGhostStoragePart(candidate) === part);
        return ghost ? instanceFactsOf(ghost) : undefined;
      }
      if (!instances.has(part)) instances.set(part, live.instance?.(part));
      return instances.get(part);
    };
    const evidenceBySnapshot = new Map<LocalInstallSnapshot, Map<string, InstalledOperationEvidence>>();
    let ledgerNow: Readonly<Record<string, PluginMarketInstallationRecord>> | null | undefined;
    return items.map((item) => {
      const local = itemInstallSnapshots.get(item);
      let operationId: string | undefined;
      if (local && tag && keyId && ledger) {
        let evidence = evidenceBySnapshot.get(local);
        if (!evidence) {
          evidence = operationEvidenceByInstance(local, tag, keyId);
          evidenceBySnapshot.set(local, evidence);
        }
        const candidate = evidence.get(marketInstanceKey(item));
        if (candidate) {
          if (ledgerNow === undefined) {
            try { ledgerNow = ledger.read().installations; } catch { ledgerNow = null; }
          }
          const verdict = evidenceStillCurrent(candidate, ledgerNow, currentInstance(installedGhostStoragePart(candidate.ghost)));
          if (verdict === 'current') operationId = candidate.operationId;
          else if (verdict === 'changed') live?.onChanged?.();
        }
      }
      return projectInstalledOperationAttribution(item, operationId);
    });
  }

  private requireConfigured(): void {
    if (!this.ports.endpoint()) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin market is not configured');
    }
  }

  private serverMarketBinding(
    plugin: VisiblePluginSummary,
    local: LocalInstallSnapshot,
  ) {
    const target = organizationDeliveryTarget(this.ports, plugin, local);
    const ghost = snapshotGhost(local, target);
    const record = snapshotInstallation(local, target);
    const identity = snapshotManifestIdentity(local, ghost);
    const matchesDelivery = Boolean(
      ghost
      && serverRecordMatchesDelivery(this.ports, plugin, ghost, record ?? null, identity)
      && serverRecordMatchesSummaryRoute(plugin, record ?? null),
    );
    const seedYield = matchesDelivery
      ? seedShadowsInstalledRelease(this.ports, plugin, ghost, record)
      : seededBuiltinYieldsToRelease(this.ports, plugin, ghost, record);
    const matchesUpdateRoute = matchesDelivery || seedYield;
    const conflict = Boolean((ghost && !matchesUpdateRoute) ||
      (!hasDeliveryNamespace(plugin) && plugin.scope === 'organization' &&
        local.ghosts.some((candidate) => candidate.manifest.id === plugin.ghostId &&
          hasDeliveryNamespace(candidate) && candidate.namespace !== null) && target === plugin));
    let needsSourceRecovery = false;
    if (matchesUpdateRoute && ghost?.approval.state === 'approved' && identity && record &&
        record.releaseId === plugin.currentRelease.id &&
        record.sha256 === plugin.currentRelease.sha256 &&
        record.scope === 'organization') {
      const user = this.ports.getAuthState().user;
      const manager = this.ports.getGhostManager();
      const physicalId = installedGhostPhysicalRelId(ghost);
      const evidence = manager.approvedInstallEvidence(physicalId);
      if (user?.membershipKind === 'org' && record.organizationId === user.orgId &&
          evidence && manager.readApprovedInstallOriginStrict(physicalId) !== 'agent-forge' &&
          installedIdentityMatchesEvidence(identity, evidence)) {
        needsSourceRecovery = evidence.packageSha256 === null
          ? evidence.legacyMigrated
          : record.source === 'legacy-adopted' && evidence.packageSha256 === record.sha256;
      }
    }
    const installState: PluginMarketItem['installState'] = conflict
      ? 'conflict'
      : !matchesUpdateRoute
        ? 'not-installed'
        : isPluginDowngrade(plugin.currentRelease.version, ghost)
          ? 'installed'
          : record?.releaseId === plugin.currentRelease.id && !needsSourceRecovery && !seedYield
            ? 'installed'
            : 'update-available';
    const projectedTarget = matchesUpdateRoute && !hasDeliveryNamespace(target) &&
      target.scope !== 'organization' && ghost && hasDeliveryNamespace(ghost) && ghost.namespace === null
      ? { ...target, namespace: null }
      : target;
    return { target: projectedTarget, ghost, record, matchesUpdateRoute, installState };
  }

  private toItem(
    plugin: VisiblePluginSummary & Pick<PluginMarketItem, 'sortValue'>,
    local = this.localInstallSnapshot(),
  ): PluginMarketItem {
    const { target, ghost, record, matchesUpdateRoute, installState } = this.serverMarketBinding(plugin, local);
    const evidence = plugin.scope === 'public' && matchesUpdateRoute && ghost?.approval.state === 'approved'
      ? this.ports.getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost))
      : null;
    const author = plugin.displayAuthor === undefined ? plugin.author : plugin.displayAuthor;
    return withInstallSnapshot({
      ...(plugin.usageStatistics ? { usageStatistics: plugin.usageStatistics } : {}),
      ...(plugin.downloadStatistics ? { downloadStatistics: plugin.downloadStatistics } : {}),
      ...(plugin.ratingStatistics ? { ratingStatistics: plugin.ratingStatistics } : {}),
      reviewSource: { serverRoot: this.ports.endpoint().replace(/\/+$/, ''),
        ownerKey: this.reviewOwnerKey(getActiveAppSession()) },
      ...(plugin.sortValue === undefined ? {} : { sortValue: plugin.sortValue }),
      pluginId: plugin.id,
      ghostId: plugin.ghostId,
      ...deliveryNamespaceFields(target),
      name: plugin.name,
      description: plugin.description,
      ...(plugin.whenToUse ? { whenToUse: plugin.whenToUse } : {}),
      author,
      ...(plugin.scope === 'public' && plugin.marketCategory ? { marketCategory: plugin.marketCategory } : {}),
      ...(plugin.scope === 'public' && plugin.publisherKind !== undefined ? { publisherKind: plugin.publisherKind } : {}),
      ...(evidence?.packageSha256 && evidence.packageSha256 === record?.sha256
        ? { installedAuthor: record.releaseId === plugin.currentRelease.id
          && record.sha256 === plugin.currentRelease.sha256 ? author : null }
        : {}),
      scope: plugin.scope,
      organizationId: plugin.organizationId,
      defaultInstall: plugin.defaultInstall,
      ...(plugin.scope === 'public' && plugin.organizationAdopted === true ? { organizationAdopted: true as const } : {}),
      releaseId: plugin.currentRelease.id,
      version: plugin.currentRelease.version,
      sizeBytes: plugin.currentRelease.sizeBytes,
      publishedAt: plugin.currentRelease.publishedAt,
      icon: plugin.currentRelease.icon,
      installState,
      enabled: matchesUpdateRoute ? (ghost?.enabled ?? null) : null,
      sourceType: 'server',
      sourceMarketName: null,
    }, local);
  }

  private async backfillInstalledManifestIdentities(
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const installations = ledger.read().installations;
    await this.recoverSimulatorInstallation(ledger, owner, installations);
    const candidates = Object.values(installations).filter(
      (record) => record.installed && record.rawManifestSha256 === undefined,
    );
    if (candidates.length === 0) return;
    const ghosts = await refresh.installed.list();
    requireSameMarketOwner(owner);
    for (const candidate of candidates) {
      await yieldMarketReconciliation(owner);
      if (!this.manifestIdentityForBackfill(candidate, installedGhostMatchingMarketPlugin(candidate, ghosts))) continue;
      await this.withMutation(candidate.pluginId, () =>
        withGhostInstallLock(candidate.ghostId, async () => {
          requireSameMarketOwner(owner);
          const record = ledger.installationForPlugin(candidate);
          if (!record?.installed || record.rawManifestSha256 !== undefined) return;
          const installed = installedGhostMatchingMarketPluginNow(record, this.ports);
          const identity = this.manifestIdentityForBackfill(record, installed);
          if (!identity) return;

          const backfilled = await this.withLedgerMutation(owner, () =>
            ledger.backfillRawManifestSha256(record, identity.rawManifestSha256),
          );
          if (backfilled) {
            log.info('plugin manifest raw identity backfilled', {
              pluginId: record.pluginId,
              ghostId: record.ghostId,
              source: record.source,
            });
          }
        }),
      );
    }
  }

  private async recoverSimulatorInstallation(ledger: PluginMarketLedger, owner: ActiveAppSession,
    installations: Readonly<Record<string, PluginMarketInstallationRecord>>): Promise<void> {
    const previous = Object.values(installations).filter(record => record.installed &&
      record.ghostId === LEGACY_SIMULATOR_ID && record.namespace == null && record.scope === 'public' &&
      (record.source === 'market' || record.source === 'legacy-adopted'));
    if (previous.length !== 1) return;
    const record = previous[0]!;
    await this.withMutation(record.pluginId, () => withGhostInstallLock('cindy-simulator', () =>
      withGhostInstallLock(LEGACY_SIMULATOR_ID, async () => {
        requireSameMarketOwner(owner);
        const manager = this.ports.getGhostManager();
        const installed = findInstalledGhostByIdentity(manager.list(), createPluginLogicalIdentity(null, 'cindy-simulator'));
        if (!installed || installed.approval.state !== 'approved') return;
        const evidence = manager.approvedInstallEvidence(installedGhostPhysicalRelId(installed));
        const migration = evidence?.simulatorMarketRelease;
        if (!migration || !evidence?.packageSha256 || migration.pluginId !== record.pluginId ||
            migration.previousPackageSha256 !== record.sha256) return;
        const identity = readInstalledMarketManifestIdentity(installed.dir);
        if (!identity || !installedIdentityMatchesEvidence(identity, evidence)) return;
        await this.withLedgerMutation(owner, () => ledger.migrateSimulatorInstallation(record, {
          ...record, ghostId: 'cindy-simulator', namespace: null,
          releaseId: migration.releaseId, version: evidence.approvedManifest.version,
          sha256: evidence.packageSha256!, source: 'market',
          manifestDigest: identity.legacyManifestDigest, rawManifestSha256: identity.rawManifestSha256,
          updatedAt: new Date().toISOString(),
        }));
      })));
  }

  private manifestIdentityForBackfill(
    record: PluginMarketInstallationRecord,
    installed: InstalledGhost | undefined,
  ): InstalledMarketManifestIdentity | null {
    if (!installed || installed.approval.state === 'invalid') return null;
    const identity = readInstalledMarketManifestIdentity(installed.dir);
    if (!identity) return null;
    const isServerRecord = record.source === 'market' || record.source === 'legacy-adopted';
    const approvalEvidence = this.ports.getGhostManager().approvedInstallEvidence?.(installedGhostPhysicalRelId(installed)) ?? null;
    if (isServerRecord && installed.approval.state === 'approved' && !approvalEvidence) return null;
    const approvedManifestMatches = Boolean(
      approvalEvidence && installedIdentityMatchesEvidence(identity, approvalEvidence),
    );
    if (isServerRecord && approvalEvidence) {
      if (!approvedManifestMatches) return null;
      if (approvalEvidence.packageSha256 !== null && approvalEvidence.packageSha256 !== record.sha256) return null;
      if (approvalEvidence.packageSha256 === null && !approvalEvidence.legacyMigrated) return null;
    }
    const legacyDigestMatches = legacyManifestIdentityMatches(record, identity);
    const strongReceiptCanFillMissingLegacyDigest = Boolean(
      isServerRecord && record.manifestDigest === undefined && approvalEvidence &&
      approvalEvidence.packageSha256 === record.sha256 && approvedManifestMatches,
    );
    return legacyDigestMatches || strongReceiptCanFillMissingLegacyDigest ? identity : null;
  }

  private async adoptLegacyInstallations(
    plugins: readonly VisiblePluginSummary[],
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const counts = ghostIdCounts(plugins);
    const installations = ledger.read().installations;
    const ghosts = await refresh.installed.list();
    requireSameMarketOwner(owner);
    for (const ghost of ghosts) {
      if (installations[pluginLedgerRecordKey({
        ghostId: ghost.manifest.id,
        ...deliveryNamespaceFields(ghost),
      })]) continue;
      if (!isOfficialGhostId(ghost.manifest.id)) continue;
      const matches = plugins.filter(
        (plugin) =>
          counts.get(plugin.ghostId) === 1 &&
          plugin.scope !== 'personal' &&
          plugin.ghostId === ghost.manifest.id &&
          !knownDeliveryNamespacesDiffer(plugin, ghost),
      );
      if (matches.length !== 1) continue;
      const plugin = matches[0];
      await this.withMutation(plugin.id, () =>
        withGhostInstallLock(ghost.manifest.id, async () => {
          requireSameMarketOwner(owner);
          if (ledger.installationForPlugin({
            ghostId: ghost.manifest.id,
            ...deliveryNamespaceFields(ghost),
          })) return;
          const currentGhost = installedGhostMatchingMarketPluginNow({
            ghostId: ghost.manifest.id,
            ...deliveryNamespaceFields(ghost),
          }, this.ports);
          if (!currentGhost || knownDeliveryNamespacesDiffer(plugin, currentGhost)) return;
          const manager = this.ports.getGhostManager();
          const physicalId = installedGhostPhysicalRelId(currentGhost);
          const evidence = manager.approvedInstallEvidence(physicalId);
          if (!evidence?.legacyMigrated || evidence.packageSha256 !== null) return;
          if (manager.readApprovedInstallOriginStrict(physicalId) === 'agent-forge') return;
          const identity = readInstalledMarketManifestIdentity(currentGhost.dir);
          if (!identity || !installedIdentityMatchesEvidence(identity, evidence)) return;
          const record = legacyRecordFrom(plugin, currentGhost, identity);
          const adopted = await this.withLedgerMutation(owner, () => {
            if (ledger.installationForPlugin(record)) return false;
            ledger.upsertInstallation(record);
            return true;
          });
          if (!adopted) return;
          installations[pluginLedgerRecordKey(record)] = record;
          log.info('legacy plugin adopted into market ledger', {
            ghostId: ghost.manifest.id,
            pluginId: plugin.id,
            exactCurrentRelease: record.releaseId === plugin.currentRelease.id,
          });
        }),
      );
    }
  }

  private async recoverDisconnectedMarketInstallations(
    plugins: readonly VisiblePluginSummary[],
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const pluginIdCounts = new Map<string, number>();
    const ghostCounts = ghostIdCounts(plugins);
    const identityCounts = new Map<string, number>();
    for (const plugin of plugins) {
      pluginIdCounts.set(plugin.id, (pluginIdCounts.get(plugin.id) ?? 0) + 1);
      const key = pluginLedgerRecordKey(plugin);
      identityCounts.set(key, (identityCounts.get(key) ?? 0) + 1);
    }
    const summariesById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    const records = Object.values(ledger.read().installations);
    const installSubject = this.ports.defaultInstallSubject(owner);

    for (const record of records) {
      const summary = summariesById.get(record.pluginId);
      if (
        record.installed ||
        (record.source !== 'market' && record.source !== 'legacy-adopted') ||
        !isValidPluginResourceId(record.pluginId) ||
        !isValidPluginResourceId(record.releaseId) ||
        !isValidGhostId(record.ghostId) ||
        !/^[a-f0-9]{64}$/.test(record.sha256) ||
        pluginIdCounts.get(record.pluginId) !== 1 ||
        !summary ||
        (ghostCounts.get(record.ghostId) !== 1 &&
          !(hasDeliveryNamespace(record) && hasDeliveryNamespace(summary) &&
            identityCounts.get(pluginLedgerRecordKey(record)) === 1)) ||
        summary.ghostId !== record.ghostId ||
        knownDeliveryNamespacesDiffer(summary, record) ||
        summary.scope !== record.scope ||
        summary.organizationId !== record.organizationId
      ) {
        continue;
      }

      const findRecoveryCandidate = (ghosts?: readonly InstalledGhost[]): InstalledGhost | undefined => {
        const installed = ghosts
          ? installedGhostMatchingMarketPlugin(record, ghosts)
          : installedGhostMatchingMarketPluginNow(record, this.ports);
        if (installed) return installed;
        const lookup = ledger.lookupInstallationsForNamespaceMigration(record.ghostId);
        if (lookup.kind !== 'found' || lookup.records.length !== 1) return undefined;
        const candidates = (ghosts ?? listMarketInstallations(this.ports)).filter((ghost) =>
          ghost.manifest.id === record.ghostId && !hasDeliveryNamespace(ghost) &&
          installedGhostPhysicalRelId(ghost) === record.ghostId,
        );
        return candidates.length === 1 ? candidates[0] : undefined;
      };
      const ghosts = await refresh.installed.list();
      requireSameMarketOwner(owner);
      const installed = findRecoveryCandidate(ghosts);
      if (!installed || installed.approval.state !== 'approved') continue;

      try {
        await this.withMutation(record.pluginId, async () => {
          requireSameMarketOwner(owner);
          await withGhostInstallLock(record.ghostId, async () => {
            requireSameMarketOwner(owner);
            const lockedRecord = ledger.installationForPlugin(record);
            if (!sameDisconnectedMarketInstallation(lockedRecord, record)) return;
            const currentInstalled = findRecoveryCandidate();
            if (
              !currentInstalled ||
              currentInstalled.approval.state !== 'approved' ||
              currentInstalled.manifest.version !== record.version
            ) {
              return;
            }
            const approvalEvidence = this.ports.getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(currentInstalled));
            if (!approvalEvidence) return;
            if (
              approvalEvidence.packageSha256 !== null &&
              approvalEvidence.packageSha256 !== record.sha256
            ) {
              log.info('disconnected market recovery skipped', {
                pluginId: record.pluginId,
                ghostId: record.ghostId,
                reason: 'receipt-package-sha-mismatch',
              });
              return;
            }
            const identity = readInstalledMarketManifestIdentity(currentInstalled.dir);
            if (!identity) return;
            const approvedManifestMatches = installedIdentityMatchesEvidence(identity, approvalEvidence);
            if (!approvedManifestMatches) {
              log.info('disconnected market recovery skipped', {
                pluginId: record.pluginId,
                ghostId: record.ghostId,
                reason: 'approved-manifest-mismatch',
              });
              return;
            }
            if (approvalEvidence.packageSha256 === null) {
              if (!approvalEvidence.legacyMigrated) {
                log.info('disconnected market recovery skipped', {
                  pluginId: record.pluginId,
                  ghostId: record.ghostId,
                  reason: 'approved-source-evidence-missing',
                });
                return;
              }
            }
            const identityMatches = verifyInstalledMarketManifest(record, identity);
            const strongReceiptCanFillMissingLegacyDigest =
              record.rawManifestSha256 === undefined &&
              record.manifestDigest === undefined &&
              approvalEvidence.packageSha256 === record.sha256 &&
              approvedManifestMatches;
            const legacyReceiptCanRestoreWithoutMintingIdentity =
              record.rawManifestSha256 === undefined &&
              record.manifestDigest === undefined &&
              approvalEvidence.packageSha256 === null &&
              approvalEvidence.legacyMigrated &&
              approvedManifestMatches;
            if (
              !identityMatches &&
              !strongReceiptCanFillMissingLegacyDigest &&
              !legacyReceiptCanRestoreWithoutMintingIdentity
            ) {
              log.info('disconnected market recovery skipped', {
                pluginId: record.pluginId,
                ghostId: record.ghostId,
                reason: 'installed-manifest-mismatch',
              });
              return;
            }
            const restored = await this.withLedgerMutation(owner, () =>
              ledger.restoreDisconnectedInstallation(
                record,
                installSubject,
                legacyReceiptCanRestoreWithoutMintingIdentity
                  ? undefined
                  : identity.rawManifestSha256,
              ));
            if (restored) {
              log.info('disconnected market installation recovered', {
                pluginId: record.pluginId,
                ghostId: record.ghostId,
                releaseId: record.releaseId,
              });
            }
          });
        });
      } catch (error) {
        if (isIpcError(error) && error.code === 'PRECONDITION_FAILED') throw error;
        log.warn('disconnected market recovery deferred', {
          pluginId: record.pluginId,
          ghostId: record.ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async clearStaleDefaultInstallOptOuts(
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const installSubject = this.ports.defaultInstallSubject(owner);
    const data = ledger.read();
    const optedOut = new Set(data.defaultInstallOptOuts[installSubject] ?? []);
    if (optedOut.size === 0) return;
    const candidates = Object.values(data.installations).filter((record) =>
      record.installed &&
      (record.source === 'market' || record.source === 'legacy-adopted') &&
      (record.rawManifestSha256 !== undefined || record.manifestDigest !== undefined) &&
      optedOut.has(record.pluginId));
    if (candidates.length === 0) return;
    let ghosts: InstalledGhost[];
    try {
      ghosts = await refresh.installed.list();
    } catch (error) {
      requireSameMarketOwner(owner);
      log.warn('stale default-install opt-out repair deferred', {
        reason: 'installation-scan-unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    requireSameMarketOwner(owner);

    let optOutsChanged = false;
    for (const record of candidates) {
      if (installedGhostMatchingMarketPlugin(record, ghosts)?.approval.state !== 'approved') continue;
      try {
        const cleared = await this.withMutation(record.pluginId, () =>
          withGhostInstallLock(record.ghostId, async () => {
            requireSameMarketOwner(owner);
            const installed = installedGhostMatchingMarketPluginNow(record, this.ports);
            const identity = installed?.approval.state === 'approved'
              ? readInstalledMarketManifestIdentity(installed.dir)
              : null;
            if (!identity || !verifyInstalledMarketManifest(record, identity)) return false;
            return this.withLedgerMutation(owner, () =>
              ledger.clearOptOutIfStillInstalled(record, installSubject));
          }));
        if (cleared) {
          optOutsChanged = true;
          log.info('stale default-install opt-out cleared', {
            pluginId: record.pluginId,
            ghostId: record.ghostId,
            reason: 'installed-market-route',
          });
        }
      } catch (error) {
        requireSameMarketOwner(owner);
        log.warn('stale default-install opt-out repair deferred', {
          pluginId: record.pluginId,
          ghostId: record.ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (optOutsChanged) {
      requireSameMarketOwner(owner);
      this.effects.republishGhostRoster({ projectionOnly: true });
    }
  }

  private async backfillOfficialCindyGithubTrust(
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const record = ledger.installationForPlugin({ namespace: null, ghostId: 'cindy-github' });
    requireSameMarketOwner(owner);
    const ghosts = await refresh.installed.list();
    requireSameMarketOwner(owner);
    const installed = ghosts.find((ghost) => ghost.manifest.id === 'cindy-github' && ghost.namespace == null &&
        ghost.namespaceState !== 'pending');
    if (!record || !installed || !canBackfillOfficialCindyGithubTrust(record, installed)) return;
    const tempPath = path.join(
      this.effects.tempRoot(),
      `cindy-plugin-trust-backfill-${crypto.randomUUID()}.cindy`,
    );
    try {
      const download = await this.api.download(record.pluginId, record.releaseId);
      requireSameMarketOwner(owner);
      if (download.sha256 !== record.sha256) {
        log.warn('cindy-github trust backfill release hash changed');
        return;
      }
      const expiresAt = Date.parse(download.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        log.warn('cindy-github trust backfill authorization expired');
        return;
      }
      await this.effects.downloadVerifiedPlugin(download.url, download, tempPath);
      requireSameMarketOwner(owner);
      await withGhostInstallLock('cindy-github', async () => {
        requireSameMarketOwner(owner);
        const currentRecord = ledger.installationForPlugin({ namespace: null, ghostId: 'cindy-github' });
        const currentInstalled = listMarketInstallations(this.ports)
          .find((ghost) => ghost.manifest.id === 'cindy-github' && ghost.namespace == null &&
            ghost.namespaceState !== 'pending');
        if (
          !currentRecord?.installed ||
          currentRecord.source !== 'market' ||
          !currentInstalled ||
          !sameMarketInstallation(currentRecord, record) ||
          !canBackfillOfficialCindyGithubTrust(currentRecord, currentInstalled)
        ) {
          return;
        }
        await this.effects.installOrUpdateMarketGhostPackage(tempPath, {
          ghostId: 'cindy-github',
          version: currentRecord.version,
          consent: { mode: 'unprompted' },
          expectedInstalledApproval: ghostInstallApprovalToken(currentInstalled.approval),
          officialCindyGithub: true,
          afterCommitInLock: async (_committed, evidence) => {
            const replaced = await this.withCapturedLedgerMutation(ledger, () =>
              ledger.replaceManifestIdentityAfterPackageCommit(
                currentRecord,
                evidence.legacyManifestDigest,
                evidence.rawManifestSha256,
              ),
            );
            if (!replaced) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'cindy-github market record changed during trust backfill',
              );
            }
          },
        });
      });
      requireSameMarketOwner(owner);
    } catch (error) {
      log.warn('cindy-github trust backfill deferred', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  private async applyServerRemovals(
    removals: readonly PluginRemovalNotice[],
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
  ): Promise<void> {
    if (removals.length === 0) return;
    const skip = (removal: PluginRemovalNotice, reason: string): undefined => {
      log.info('server plugin removal skipped', {
        pluginId: removal.pluginId,
        ghostId: removal.ghostId,
        reason,
      });
      return undefined;
    };
    const ledgerGateReason = (
      record: PluginMarketInstallationRecord | null | undefined,
      removal: PluginRemovalNotice,
    ): string | null => {
      if (!record) return 'ledger-record-missing';
      if (record.pluginId !== removal.pluginId) return 'plugin-id-mismatch';
      if (record.organizationId !== removal.organizationId) return 'organization-id-mismatch';
      if (record.source !== 'market' && record.source !== 'legacy-adopted') {
        return 'non-server-source';
      }
      if (!record.installed) return 'already-not-installed';
      if (record.scope !== 'organization') return 'non-organization-scope';
      return null;
    };
    const snapshot = ledger.read().installations;
    let removalGhosts: InstalledGhost[] | null = null;
    const removedNames: Array<string | null> = [];
    for (const removal of removals) {
      if (removal.action !== 'purge') {
        skip(removal, 'unsupported-action');
        continue;
      }
      const prefilterIdentity = removalIdentity(removal, snapshot);
      if (!prefilterIdentity) {
        skip(removal, 'ambiguous-namespace');
        continue;
      }
      const prefilterReason = ledgerGateReason(snapshotInstallation({ installations: snapshot }, prefilterIdentity), removal);
      if (prefilterReason) {
        skip(removal, prefilterReason);
        continue;
      }
      try {
        await this.withMutation(removal.pluginId, async () => {
          requireSameMarketOwner(owner);
          const current = ledger.read().installations;
          const resolved = removalIdentity(removal, current);
          if (!resolved) return skip(removal, 'ambiguous-namespace');
          const record = snapshotInstallation({ installations: current }, resolved);
          const reason = ledgerGateReason(record, removal);
          if (reason) return skip(removal, reason);

          removalGhosts ??= this.ports.readInitializedGhostUninstallRoster();
          if (!removalGhosts) return skip(removal, 'roster-unavailable');
          const installed = snapshotGhost({
            ...EMPTY_LOCAL_INSTALL_SNAPSHOT,
            ghosts: removalGhosts,
            ghostsById: indexByGhostId(removalGhosts, (ghost) => ghost.manifest.id),
          }, resolved);
          if (!installed) return skip(removal, 'runtime-not-installed');
          const identity = readInstalledMarketManifestIdentity(installed.dir);
          if (
            !record ||
            !identity ||
            !verifyInstalledMarketManifest(record, identity, {
              allowLegacyRecordWithoutDigest: true,
            })
          ) {
            return skip(removal, 'manifest-digest-mismatch');
          }

          const physicalId = installedGhostPhysicalRelId(installed);
          const confirmed: ConfirmedGhostUninstall = {
            owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
            physicalId,
            approval: ghostInstallApprovalToken(installed.approval),
            version: installed.manifest.version,
            ...(installed.approval?.state === 'invalid' && installed.approval.fingerprint
              ? { fingerprint: installed.approval.fingerprint } : {}),
          };
          const assertCurrent = () => {
            requireSameMarketOwner(owner);
            const current = readInstalledMarketManifestIdentity(installed.dir);
            if (current?.rawManifestSha256 !== identity.rawManifestSha256) {
              throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
            }
          };
          await this.effects.uninstallGhostAndCleanup(
            physicalId,
            { skipMarketLedger: true, confirmed, assertCurrent },
            this.trackMarketRemoval(ledger, record, null, owner, () => {
              removedNames.push(stripDirectionalControls(installed.manifest.name) || null);
            }),
          );
          log.info('server plugin removal applied', {
            pluginId: removal.pluginId,
            ghostId: removal.ghostId,
          });
        });
      } catch (error) {
        log.error('server plugin removal failed', {
          pluginId: removal.pluginId,
          ghostId: removal.ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (removedNames.length === 0) return;
    const key = removalNoticeKey(owner);
    const count = (this.pendingRemovalNotices.get(key)?.count ?? 0) + removedNames.length;
    this.pendingRemovalNotices.set(key, {
      count,
      name: count === 1 ? (removedNames[0] ?? null) : null,
    });
  }

  private async applyDefaultInstalls(
    plugins: readonly VisiblePluginSummary[],
    currentOrganization: PluginCurrentOrganization | null | undefined,
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    refresh: PluginMarketRefreshContext,
    trigger: PluginIdleUpgradeTrigger = 'background',
  ): Promise<boolean> {
    let completed = true;
    const installSubject = this.ports.defaultInstallSubject(owner);
    const counts = ghostIdCounts(plugins);
    const uniqueGhostIds = new Set(
      plugins.filter((plugin) => counts.get(plugin.ghostId) === 1).map((plugin) => plugin.ghostId),
    );
    const identityCounts = new Map<string, number>();
    for (const plugin of plugins) {
      const key = pluginLedgerRecordKey(plugin);
      identityCounts.set(key, (identityCounts.get(key) ?? 0) + 1);
    }
    const ledgerData = ledger.read();
    const local = await this.localInstallSnapshotAsync(owner, ledger, refresh, ledgerData.installations);
    requireSameMarketOwner(owner);
    for (const summary of plugins) {
      const uniqueIdentity = uniqueGhostIds.has(summary.ghostId) ||
        (hasDeliveryNamespace(summary) && identityCounts.get(pluginLedgerRecordKey(summary)) === 1);
      if (!summary.defaultInstall ||
          !uniqueIdentity) continue;
      if (!this.ports.isGhostAvailableForActiveSession(summary.ghostId)) continue;
      if (ledgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id)) continue;
      const target = organizationDeliveryTarget(this.ports, summary, local, owner);
      if (target.namespace == null && this.effects.isBuiltinGhostRemovedByUser(summary.ghostId)) continue;
      const state = this.toItem(summary, local).installState;
      if (state !== 'not-installed' && state !== 'conflict') continue;
      if (isPluginDowngrade(summary.currentRelease.version, snapshotGhost(local, target))) continue;
      if (local.ghostsById.get(summary.ghostId)?.some((ghost) =>
        ghost.namespaceState === 'pending' && installedGhostPhysicalRelId(ghost) === summary.ghostId,
      )) continue;
      const takeoverRetryKey = this.automaticUpgradeRetryKey(
        owner,
        'organization-default',
        summary.id,
      );
      const releaseKey = summary.currentRelease.id;
      const installedTarget = snapshotGhost(local, target);
      const takeoverRuntimeId = installedTarget
        ? installedGhostStoragePart(installedTarget)
        : target.ghostId;
      const takeoverStateful = installedTarget
        ? isStatefulPluginForIdleUpdate(installedTarget.manifest)
        : false;
      if (state === 'conflict') {
        if (this.shouldDeferAutomaticUpgrade(takeoverRetryKey, releaseKey)) continue;
        if (this.idleUpgradeCoordinator) {
          const reason = await this.idleUpgradeCoordinator.evaluateAsync(
            { runtimeId: takeoverRuntimeId, statefulPlugin: takeoverStateful },
            trigger,
          );
          if (reason !== null) {
            this.idleUpgradeCoordinator.defer({
              key: takeoverRetryKey,
              ownerKey: marketOwnerKey(this.ports, owner),
              owner,
              runtimeId: takeoverRuntimeId,
              statefulPlugin: takeoverStateful,
              kind: 'organization-default',
              pluginId: summary.id,
              summary,
              currentOrganization,
              uniqueIdentity,
            }, reason);
            log.debug?.('organization default takeover deferred until idle', {
              pluginId: summary.id,
              releaseId: releaseKey,
              reason,
              trigger,
            });
            continue;
          }
        } else if (isGhostBusy(this.ports, target, local.ghosts)) {
          continue;
        }
      }
      const endpoint = this.ports.endpoint();
      const activeCooldown = this.getActiveRateLimitRetryAt(owner, endpoint);
      if (activeCooldown !== null) {
        completed = false;
        refresh.onRateLimited?.({ retryAt: activeCooldown, suppressedByCooldown: true });
        log.debug?.('default plugin install skipped during rate-limit cooldown', {
          retryAfterMs: Math.max(0, activeCooldown - Date.now()),
        });
        break;
      }
      try {
        await this.withMutation(summary.id, async () => {
          const runFreshTakeoverPass = async (): Promise<void> => {
            requireSameMarketOwner(owner);
            const freshLedgerData = ledger.read();
            if (freshLedgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id)) {
              return;
            }
            const freshLocal = this.localInstallSnapshot(ledger, freshLedgerData.installations);
            const freshSummary = organizationDeliveryTarget(this.ports, summary, freshLocal, owner);
            const freshState = this.toItem(summary, freshLocal).installState;
            if (freshState !== 'not-installed' && freshState !== 'conflict') {
              return;
            }
            const freshInstalled = snapshotGhost(freshLocal, freshSummary);
            if (isPluginDowngrade(summary.currentRelease.version, freshInstalled)) return;
            let expectedInstalledApproval: string | undefined;
            if (freshState === 'conflict') {
              if (!freshInstalled) return;
              const installOrigin =
                freshInstalled.approval.state === 'approved'
                  ? this.ports.getGhostManager().readApprovedInstallOriginStrict(installedGhostPhysicalRelId(freshInstalled))
                  : 'manual';
              const eligibility = organizationDefaultTakeoverEligibility({
                summary: freshSummary,
                currentOrganization,
                uniqueGhostId: uniqueIdentity,
                installed: freshInstalled,
                record: snapshotInstallation({ installations: freshLedgerData.installations }, freshSummary) ?? null,
                installOrigin,
                runtimeAvailable: this.ports.isGhostAvailableForActiveSession(summary.ghostId),
                optedOut: Boolean(
                  freshLedgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id),
                ),
                builtinRemoved: this.effects.isBuiltinGhostRemovedByUser(summary.ghostId),
                busy: isGhostBusy(this.ports, freshSummary, freshLocal.ghosts),
              });
              if (!eligibility.eligible) {
                if (eligibility.reason === 'busy') {
                  throw new SilentUpgradeBusyError('Plugin is busy');
                }
                return;
              }
              expectedInstalledApproval = ghostInstallApprovalToken(freshInstalled.approval);
            }
            const detail = await this.api.detail(summary.id);
            requireSameMarketOwner(owner);
            assertDetailMatchesSummary(summary, detail);
            await this.installDetail(
              detail,
              {
                consent: { mode: 'exempt', reason: 'server-default-install' },
                installSource: detail.scope === 'organization' ? 'organization_assignment' : 'system_assignment',
                expectedInstalled: freshState === 'conflict',
                ...(expectedInstalledApproval ? { expectedInstalledApproval } : {}),
                sourceReplacementMode:
                  freshState === 'conflict'
                    ? 'organization-default-takeover'
                    : 'preserve-existing-source',
                beforeRuntimeStopInLock: () => {
                  if (freshState === 'conflict') {
                    this.assertIdleUpgradeAllowedSync(
                      freshSummary,
                      listMarketInstallations(this.ports),
                      freshInstalled,
                      trigger,
                    );
                  } else if (isGhostBusy(this.ports, freshSummary, freshLocal.ghosts)) {
                    throw new SilentUpgradeBusyError('Plugin is busy');
                  }
                },
                beforeCommitInLock: () => {
                  requireSameMarketOwner(owner);
                  const commitLedgerData = ledger.read();
                  if (
                    commitLedgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id)
                  ) {
                    throw new SilentDefaultInstallCancelledError(
                      'Default Plugin was explicitly uninstalled',
                    );
                  }
                  const commitLocal = this.localInstallSnapshot(
                    ledger,
                    commitLedgerData.installations,
                  );
                  const commitSummary = organizationDeliveryTarget(this.ports, summary, commitLocal, owner);
                  if (freshState === 'not-installed') {
                    if (
                      !this.ports.isGhostAvailableForActiveSession(summary.ghostId) ||
                      (commitSummary.namespace == null && this.effects.isBuiltinGhostRemovedByUser(summary.ghostId)) ||
                      this.toItem(summary, commitLocal).installState !== 'not-installed'
                    ) {
                      throw new SilentDefaultInstallCancelledError(
                        'Default Plugin install state changed',
                      );
                    }
                    return;
                  }
                  const commitInstalled = snapshotGhost(commitLocal, commitSummary);
                  if (!commitInstalled || commitInstalled.approval.state !== 'approved') {
                    throw new SilentDefaultInstallCancelledError(
                      'Default Plugin install state changed',
                    );
                  }
                  if (isPluginDowngrade(summary.currentRelease.version, commitInstalled)) {
                    throw new SilentDefaultInstallCancelledError('Automatic Plugin downgrade is not allowed');
                  }
                  const commitOrigin = this.ports.getGhostManager().readApprovedInstallOriginStrict(
                    installedGhostPhysicalRelId(commitInstalled),
                  );
                  this.assertIdleUpgradeAllowedSync(
                    commitSummary,
                    listMarketInstallations(this.ports),
                    commitInstalled,
                    trigger,
                  );
                  const eligibility = organizationDefaultTakeoverEligibility({
                    summary: commitSummary,
                    currentOrganization,
                    uniqueGhostId: uniqueIdentity,
                    installed: commitInstalled,
                    record: snapshotInstallation({ installations: commitLedgerData.installations }, commitSummary) ?? null,
                    installOrigin: commitOrigin,
                    runtimeAvailable: this.ports.isGhostAvailableForActiveSession(summary.ghostId),
                    optedOut: false,
                    builtinRemoved: this.effects.isBuiltinGhostRemovedByUser(summary.ghostId),
                    busy: isGhostBusy(this.ports, commitSummary, commitLocal.ghosts),
                  });
                  if (!eligibility.eligible) {
                    if (eligibility.reason === 'busy') {
                      throw new SilentUpgradeBusyError('Plugin is busy');
                    }
                    throw new SilentDefaultInstallCancelledError(
                      `Default Plugin takeover became ineligible: ${eligibility.reason}`,
                    );
                  }
                },
              },
              owner,
              ledger,
            );
          };
          try {
            await runFreshTakeoverPass();
          } catch (error) {
            if (!(error instanceof SilentOrganizationDefaultTakeoverSupersededError)) {
              throw error;
            }
            await runFreshTakeoverPass();
          }
        });
        if (state === 'conflict') {
          this.clearAutomaticUpgradeFailure(takeoverRetryKey, releaseKey);
          this.idleUpgradeCoordinator?.resolve(takeoverRetryKey);
        }
      } catch (error) {
        const rateLimit = this.recordCaughtRateLimit(owner, error, endpoint);
        if (rateLimit) {
          completed = false;
          refresh.onRateLimited?.(rateLimit);
          const retryAfterMs = Math.max(0, rateLimit.retryAt - Date.now());
          if (rateLimit.suppressedByCooldown) {
            log.debug?.('default plugin install skipped during rate-limit cooldown', { retryAfterMs });
          } else {
            log.warn('default plugin install rate limited', { retryAfterMs });
          }
          break;
        }
        if (error instanceof SilentOrganizationDefaultTakeoverSupersededError) {
          completed = false;
        } else if (error instanceof SilentUpgradeBusyError || this.idleUpgradeWriteHeld?.()) {
          if (state === 'conflict' && this.idleUpgradeCoordinator) {
            this.idleUpgradeCoordinator.defer({
              key: takeoverRetryKey,
              ownerKey: marketOwnerKey(this.ports, owner),
              owner,
              runtimeId: takeoverRuntimeId,
              statefulPlugin: takeoverStateful,
              kind: 'organization-default',
              pluginId: summary.id,
              summary,
              currentOrganization,
              uniqueIdentity,
            });
          } else {
            completed = false;
          }
        } else if (!(error instanceof SilentDefaultInstallCancelledError)) {
          completed = false;
          this.idleUpgradeCoordinator?.resolve(takeoverRetryKey);
          const retry =
            state === 'conflict'
              ? this.recordAutomaticUpgradeFailure(takeoverRetryKey, releaseKey)
              : null;
          log.warn('default plugin install failed', {
            pluginId: summary.id,
            ...(retry
              ? {
                  releaseId: releaseKey,
                  failures: retry.failures,
                  retryAfter: new Date(retry.retryAfter).toISOString(),
                }
              : {}),
            error: error instanceof Error ? error.message : String(error),
          });
        } else {
          this.idleUpgradeCoordinator?.resolve(takeoverRetryKey);
        }
      }
    }
    return completed;
  }

  private async applyAutomaticUpgrades(
    plugins: readonly VisiblePluginSummary[],
    customEntries: readonly CustomMarketEntry[],
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    refresh: PluginMarketRefreshContext,
    trigger: PluginIdleUpgradeTrigger = 'background',
  ): Promise<boolean> {
    let reconciled = true;
    let local = await this.localInstallSnapshotAsync(owner, ledger, refresh);
    requireSameMarketOwner(owner);
    for (const summary of plugins) {
      const outcome = await this.applySingleServerAutomaticUpgrade(
        summary,
        owner,
        ledger,
        trigger,
        local,
        refresh.onRateLimited,
      );
      if (outcome === 'updated') {
        local = await this.localInstallSnapshotAsync(owner, ledger, refresh);
        requireSameMarketOwner(owner);
      } else if (outcome === 'rate-limited') {
        reconciled = false;
        break;
      } else if (outcome === 'failed') {
        reconciled = false;
      }
    }

    for (const entry of customEntries) {
      const outcome = await this.applySingleCustomAutomaticUpgrade(entry, owner, ledger, trigger, local);
      if (outcome === 'updated') {
        local = await this.localInstallSnapshotAsync(owner, ledger, refresh);
        requireSameMarketOwner(owner);
      } else if (outcome === 'failed') {
        reconciled = false;
      }
    }
    return reconciled;
  }

  private async applySingleServerAutomaticUpgrade(
    summary: VisiblePluginSummary,
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    trigger: PluginIdleUpgradeTrigger,
    local: LocalInstallSnapshot,
    onRateLimited?: (info: PluginMarketRateLimitEvent) => void,
  ): Promise<'updated' | 'skipped' | 'deferred-idle' | 'rate-limited' | 'failed'> {
    const binding = this.serverMarketBinding(summary, local);
    const { target, record, installState } = binding;
    const recoverUi = this.needsDefaultUiRecovery(summary, binding, owner, ledger);
    const retryKey = this.automaticUpgradeRetryKey(owner, 'server', summary.id);
    const releaseKey = summary.currentRelease.id;
    if (this.serverDefaultInstallUpdateConsent(owner, ledger, summary).mode === 'exempt') {
      this.clearAutomaticUpgradeConsentHold(retryKey, owner.generation);
    }
    if (
      (record?.source !== 'market' && record?.source !== 'legacy-adopted') ||
      (installState !== 'update-available' && !recoverUi) ||
      isPluginDowngrade(summary.currentRelease.version, binding.ghost)
    ) {
      const routeMissing = (record?.source !== 'market' && record?.source !== 'legacy-adopted') || !binding.matchesUpdateRoute;
      this.clearAutomaticUpgradeConsentHold(retryKey, owner.generation, routeMissing ? undefined : releaseKey);
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    if (
      (record?.byokManaged === true && !acceptsByokBinding(this.ports, owner, summary, record.byokBindingId)) ||
      this.shouldDeferAutomaticUpgrade(retryKey, releaseKey) ||
      this.isAutomaticUpgradeHeldForConsent(retryKey, releaseKey, releaseKey, owner.generation)
    ) {
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    const runtimeId = binding.ghost ? installedGhostStoragePart(binding.ghost) : target.ghostId;
    const statefulPlugin = binding.ghost
      ? isStatefulPluginForIdleUpdate(binding.ghost.manifest)
      : false;
    if (this.idleUpgradeCoordinator) {
      const reason = await this.idleUpgradeCoordinator.evaluateAsync(
        { runtimeId, statefulPlugin },
        trigger,
      );
      if (reason !== null) {
        this.idleUpgradeCoordinator.defer({
          key: retryKey,
          ownerKey: marketOwnerKey(this.ports, owner),
          owner,
          runtimeId,
          statefulPlugin,
          kind: 'server',
          pluginId: summary.id,
          summary,
        }, reason);
        log.debug?.('automatic Plugin update deferred until idle', {
          pluginId: summary.id,
          releaseId: releaseKey,
          reason,
          trigger,
        });
        return 'deferred-idle';
      }
    } else if (isGhostBusy(this.ports, target, local.ghosts)) {
      return 'skipped';
    }
    const endpoint = this.ports.endpoint();
    const activeCooldown = this.getActiveRateLimitRetryAt(owner, endpoint);
    if (activeCooldown !== null) {
      onRateLimited?.({ retryAt: activeCooldown, suppressedByCooldown: true });
      log.debug?.('automatic Plugin update skipped during rate-limit cooldown', {
        retryAfterMs: Math.max(0, activeCooldown - Date.now()),
      });
      return 'rate-limited';
    }
    try {
      const updated = await this.withMutation(summary.id, async () => {
        requireSameMarketOwner(owner);
        const freshLocal = this.localInstallSnapshot(ledger);
        const fresh = this.serverMarketBinding(summary, freshLocal);
        this.assertIdleUpgradeAllowedSync(fresh.target, freshLocal.ghosts, fresh.ghost, trigger);
        if (
          (fresh.record?.source !== 'market' && fresh.record?.source !== 'legacy-adopted') ||
          (fresh.installState !== 'update-available' && !this.needsDefaultUiRecovery(summary, fresh, owner, ledger))
        ) {
          log.debug?.('Plugin update already reconciled', { pluginId: summary.id });
          return false;
        }
        const freshInstalled = fresh.ghost;
        if (isPluginDowngrade(summary.currentRelease.version, freshInstalled)) return false;
        if (!freshInstalled) {
          log.warn('default plugin upgrade skipped because the installed record disappeared', {
            pluginId: summary.id,
          });
          return false;
        }
        if (freshInstalled.approval.state !== 'approved') {
          log.warn('automatic Plugin update skipped for unapproved install', {
            pluginId: summary.id,
            ghostId: summary.ghostId,
            approvalState: freshInstalled.approval.state,
          });
          return false;
        }
        const detail = await this.api.detail(summary.id);
        requireSameMarketOwner(owner);
        assertDetailMatchesSummary(summary, detail);
        const consent = this.serverDefaultInstallUpdateConsent(owner, ledger, detail);
        if (fresh.record?.byokManaged && (consent.mode !== 'exempt' || consent.reason !== 'byok-binding')) return false;
        if (fresh.installState === 'installed' && consent.mode !== 'exempt') return false;
        await this.installDetail(
          detail,
          {
            consent,
            installSource: 'system_update',
            ...(consent.mode === 'exempt' && consent.reason === 'byok-binding'
              ? { byokBindingId: fresh.record.byokBindingId ?? detail.id } : {}),
            expectedInstalled: true,
            expectedInstalledApproval: ghostInstallApprovalToken(freshInstalled.approval),
            beforeCommitInLock: () => {
              this.assertIdleUpgradeAllowedSync(
                fresh.target,
                listMarketInstallations(this.ports),
                freshInstalled,
                trigger,
              );
            },
            beforeRuntimeStopInLock: () => {
              this.assertIdleUpgradeAllowedSync(
                fresh.target,
                listMarketInstallations(this.ports),
                freshInstalled,
                trigger,
              );
            },
          },
          owner,
          ledger,
        );
        return true;
      });
      this.clearAutomaticUpgradeFailure(retryKey, releaseKey);
      if (updated) this.clearAutomaticUpgradeConsentHold(retryKey, owner.generation, releaseKey);
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'updated';
    } catch (error) {
      const rateLimit = this.recordCaughtRateLimit(owner, error, endpoint);
      if (rateLimit) {
        onRateLimited?.(rateLimit);
        const retryAfterMs = Math.max(0, rateLimit.retryAt - Date.now());
        if (rateLimit.suppressedByCooldown) {
          log.debug?.('automatic Plugin update skipped during rate-limit cooldown', { retryAfterMs });
        } else {
          log.warn('automatic Plugin update rate limited', { retryAfterMs });
        }
        return 'rate-limited';
      }
      if (isGhostInstallConsentRequiredError(error)) {
        this.holdAutomaticUpgradeForConsent(
          retryKey, releaseKey, releaseKey, owner.generation, runtimeId, summary.scope === 'organization',
        );
        const record = serverInstallation(ledger, summary);
        if (record?.byokManaged && acceptsByokBinding(this.ports, owner, summary, record.byokBindingId)) {
          const directory = readByokPluginDirectory();
          setByokPluginInstallState(directory.providers.filter(row =>
            hasEligibleByokPluginBinding(row) && row.pluginEngine?.pluginId === (record.byokBindingId ?? record.pluginId)
            && row.pluginEngine.ghostId === record.ghostId), 'confirmation-required');
        }
        this.idleUpgradeCoordinator?.resolve(retryKey);
        log.info('automatic Plugin update awaits user confirmation of new permissions', {
          pluginId: summary.id,
          releaseId: releaseKey,
          addedPermissions:
            error.facts.kind === 'update' ? error.facts.added.map((item) => item.key) : [],
        });
        return 'skipped';
      }
      if (error instanceof SilentUpgradeBusyError || this.idleUpgradeWriteHeld?.()) {
        if (this.idleUpgradeCoordinator) {
          this.idleUpgradeCoordinator.defer({
            key: retryKey,
            ownerKey: marketOwnerKey(this.ports, owner),
            owner,
            runtimeId,
            statefulPlugin,
            kind: 'server',
            pluginId: summary.id,
            summary,
          });
          return 'deferred-idle';
        }
        return 'failed';
      }
      this.idleUpgradeCoordinator?.resolve(retryKey);
      const retry = this.recordAutomaticUpgradeFailure(retryKey, releaseKey);
      log.warn('automatic Plugin update failed', {
        pluginId: summary.id,
        releaseId: releaseKey,
        failures: retry.failures,
        retryAfter: new Date(retry.retryAfter).toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  }

  private async applySingleCustomAutomaticUpgrade(
    entry: CustomMarketEntry,
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    trigger: PluginIdleUpgradeTrigger,
    local: LocalInstallSnapshot,
  ): Promise<'updated' | 'skipped' | 'deferred-idle' | 'failed'> {
    const projected = this.customToItem(entry, local);
    const retryKey = this.automaticUpgradeRetryKey(owner, 'custom', projected.pluginId);
    const releaseKey = projected.releaseId;
    const contentKey = ghostManifestDigest(entry.plugin.manifest);
    const installed = snapshotGhost(local, projected);
    if (
      projected.installState !== 'update-available' ||
      isPluginDowngrade(entry.plugin.version, installed)
    ) {
      const routeMissing = projected.installState === 'not-installed' || projected.installState === 'conflict';
      this.clearAutomaticUpgradeConsentHold(retryKey, owner.generation, routeMissing ? undefined : releaseKey);
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    if (
      projected.updateRequiresConsent === true ||
      installed?.approval.state !== 'approved' ||
      this.shouldDeferAutomaticUpgrade(retryKey, releaseKey) ||
      this.isAutomaticUpgradeHeldForConsent(retryKey, releaseKey, contentKey, owner.generation)
    ) {
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    const runtimeId = installedGhostStoragePart(installed);
    const statefulPlugin = isStatefulPluginForIdleUpdate(installed.manifest);
    if (this.idleUpgradeCoordinator) {
      const reason = await this.idleUpgradeCoordinator.evaluateAsync(
        { runtimeId, statefulPlugin },
        trigger,
      );
      if (reason !== null) {
        this.idleUpgradeCoordinator.defer({
          key: retryKey,
          ownerKey: marketOwnerKey(this.ports, owner),
          owner,
          runtimeId,
          statefulPlugin,
          kind: 'custom',
          pluginId: projected.pluginId,
          marketName: entry.config.name,
          ghostId: entry.plugin.ghostId,
          releaseId: projected.releaseId,
          manifest: entry.plugin.manifest,
        }, reason);
        log.debug?.('automatic custom Plugin update deferred until idle', {
          pluginId: projected.pluginId,
          market: entry.config.name,
          releaseId: releaseKey,
          reason,
          trigger,
        });
        return 'deferred-idle';
      }
    } else if (isGhostBusy(this.ports, projected, local.ghosts)) {
      return 'skipped';
    }
    try {
      requireSameMarketOwner(owner);
      await this.customInstall(
        { marketName: entry.config.name, ghostId: entry.plugin.ghostId },
        {
          expectedReleaseId: projected.releaseId,
          expectedManifest: entry.plugin.manifest,
          expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
          allowSourceReplacement: false,
          automaticTrigger: trigger,
        },
        { mode: 'automatic' },
        owner,
      );
      this.clearAutomaticUpgradeFailure(retryKey, releaseKey);
      this.clearAutomaticUpgradeConsentHold(retryKey, owner.generation, releaseKey);
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'updated';
    } catch (error) {
      if (error instanceof CustomSourceSwitchConsentRequiredError) {
        this.holdAutomaticUpgradeForConsent(retryKey, releaseKey, contentKey, owner.generation, runtimeId);
        this.idleUpgradeCoordinator?.resolve(retryKey);
        log.info('automatic custom Plugin update awaits user confirmation of a source change', {
          pluginId: projected.pluginId,
          market: entry.config.name,
          releaseId: releaseKey,
        });
        return 'skipped';
      }
      if (isGhostInstallConsentRequiredError(error)) {
        this.holdAutomaticUpgradeForConsent(retryKey, releaseKey, contentKey, owner.generation, runtimeId);
        this.idleUpgradeCoordinator?.resolve(retryKey);
        log.info('automatic custom Plugin update awaits user confirmation of new permissions', {
          pluginId: projected.pluginId,
          market: entry.config.name,
          releaseId: releaseKey,
          addedPermissions:
            error.facts.kind === 'update' ? error.facts.added.map((item) => item.key) : [],
        });
        return 'skipped';
      }
      if (error instanceof SilentUpgradeBusyError) {
        if (this.idleUpgradeCoordinator) {
          this.idleUpgradeCoordinator.defer({
            key: retryKey,
            ownerKey: marketOwnerKey(this.ports, owner),
            owner,
            runtimeId,
            statefulPlugin,
            kind: 'custom',
            pluginId: projected.pluginId,
            marketName: entry.config.name,
            ghostId: entry.plugin.ghostId,
            releaseId: projected.releaseId,
            manifest: entry.plugin.manifest,
          });
          return 'deferred-idle';
        }
        return 'failed';
      }
      this.idleUpgradeCoordinator?.resolve(retryKey);
      const retry = this.recordAutomaticUpgradeFailure(retryKey, releaseKey);
      log.warn('automatic custom Plugin update failed', {
        pluginId: projected.pluginId,
        market: entry.config.name,
        releaseId: releaseKey,
        failures: retry.failures,
        retryAfter: new Date(retry.retryAfter).toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  }

  private async drainIdleAutomaticUpgrades(entries: readonly PendingIdleUpgradeEntry[]): Promise<void> {
    for (const entry of entries) {
      try {
        requireSameMarketOwner(entry.owner);
      } catch {
        this.idleUpgradeCoordinator?.notifyOwnerChanged();
        return;
      }
      const ledger = this.ledgerForOwner(entry.owner);
      const local = this.localInstallSnapshot(ledger);
      if (entry.kind === 'server') {
        await runWithPluginMarketRateLimitHooks(this.rateLimitHooks(entry.owner, true), () =>
          this.applySingleServerAutomaticUpgrade(
            entry.summary,
            entry.owner,
            ledger,
            'idle-drain',
            local,
          ),
        );
      } else if (entry.kind === 'organization-default') {
        this.idleUpgradeCoordinator?.resolve(entry.key);
        const currentState = this.toItem(entry.summary, local).installState;
        if (currentState !== 'conflict') {
          continue;
        }
        await runWithPluginMarketRateLimitHooks(this.rateLimitHooks(entry.owner, true), () =>
          this.applyDefaultInstalls(
            [entry.summary],
            entry.currentOrganization,
            entry.owner,
            ledger,
            { installed: createMarketBackgroundRefresh(this.ports) },
            'idle-drain',
          ),
        );
      } else {
        const manager = this.sourceManagerForOwner(entry.owner);
        let found: CustomMarketEntry | null = null;
        try {
          found = await manager.withDiscoveredSource(entry.marketName, async (discovered) => {
            if (!discovered.result.ok) return null;
            const plugin = discovered.result.marketplace.plugins.find(
              (candidate) => candidate.ghostId === entry.ghostId,
            );
            if (!plugin) return null;
            return {
              config: discovered.config,
              plugin,
              iconKey: null,
              sourceIdentity: discovered.sourceIdentity,
              sourceId: discovered.sourceId,
              sourceIds: customSourceIdsOf(manager),
            };
          });
        } catch {
          found = null;
        }
        if (!found) {
          this.idleUpgradeCoordinator?.resolve(entry.key);
          continue;
        }
        await this.applySingleCustomAutomaticUpgrade(
          found,
          entry.owner,
          ledger,
          'idle-drain',
          this.localInstallSnapshot(ledger),
        );
      }
    }
  }

  private readLocalInstallSnapshot(owner: ActiveAppSession, fresh = false): Promise<LocalInstallSnapshot> {
    if (marketOperation()) return this.localInstallSnapshotAsync(owner, this.ledgerForOwner(owner), { installed: createMarketBackgroundRefresh(this.ports) });
    const ownerKey = marketOwnerKey(this.ports, owner);
    const key = ownerKey + (fresh ? ':fresh' : ':reuse');
    const generation = this.installGeneration();
    const pending = this.localReadFlights.get(key);
    if (pending && pending.generation === generation) return pending.promise;
    const promise = this.localInstallSnapshotAsync(owner, this.ledgerForOwner(owner), this.localRefreshContext(owner, fresh))
      .finally(() => {
        if (this.localReadFlights.get(key) === flight) this.localReadFlights.delete(key);
      });
    const flight = { promise, generation };
    this.localReadFlights.set(key, flight);
    return promise;
  }

  private localRefreshContext(owner: ActiveAppSession, fresh = false): PluginMarketRefreshContext {
    const key = marketOwnerKey(this.ports, owner);
    const now = Date.now();
    const existing = this.localRefreshContexts.get(key);
    if (existing && !fresh) {
      if (now - existing.lastUsed <= LOCAL_REFRESH_CONTEXT_TTL_MS) {
        existing.lastUsed = now;
        return existing.context;
      }
    }
    if (existing) this.localRefreshContexts.delete(key);
    const context: PluginMarketRefreshContext = { installed: createMarketBackgroundRefresh(this.ports) };
    this.localRefreshContexts.set(key, { context, lastUsed: now });
    this.pruneLocalRefreshContexts(now);
    return context;
  }

  private pruneLocalRefreshContexts(now: number): void {
    for (const [key, entry] of this.localRefreshContexts) {
      if (now - entry.lastUsed > LOCAL_REFRESH_CONTEXT_TTL_MS) this.localRefreshContexts.delete(key);
    }
    while (this.localRefreshContexts.size > LOCAL_REFRESH_CONTEXT_LIMIT) {
      const oldest = [...this.localRefreshContexts.entries()]
        .sort((left, right) => left[1].lastUsed - right[1].lastUsed)[0];
      if (!oldest) return;
      this.localRefreshContexts.delete(oldest[0]);
    }
  }

  private localInstallSnapshot(
    ledger = this.ledger,
    installations = ledger.read().installations,
    ghostId?: string,
  ): LocalInstallSnapshot {
    const ghosts = listMarketInstallations(this.ports);
    return this.projectLocalInstallSnapshot(ghosts, installations, new Map(
        ghosts.filter((ghost) => ghostId === undefined || ghost.manifest.id === ghostId ||
          (ghostId === 'cindy-simulator' && ghost.manifest.id === LEGACY_SIMULATOR_ID)).map((ghost) => [
          installedGhostStoragePart(ghost),
          readInstalledMarketManifestIdentity(ghost.dir),
        ]),
      ));
  }

  private async recentUpdatesInstallSnapshot(
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    plugin: VisiblePluginSummary,
  ): Promise<LocalInstallSnapshot> {
    const counterpart = isSimulatorMigrationTarget(plugin) ? LEGACY_SIMULATOR_ID
      : isLegacySimulatorListing(plugin) ? SIMULATOR_ID : undefined;
    const exact = !(plugin.scope === 'organization' && !hasDeliveryNamespace(plugin))
      ? findCachedMarketInstallation(this.ports, plugin) : undefined;
    const ghosts = exact && exact.namespaceState !== 'pending' ? [exact]
      : (await createMarketBackgroundRefresh(this.ports).list()).filter((ghost) =>
        ghost.manifest.id === plugin.ghostId || ghost.manifest.id === counterpart);
    requireSameMarketOwner(owner);
    const identities = new Map<string, InstalledMarketManifestIdentity | null>();
    for (const ghost of ghosts) {
      const result = await readInstalledGhostManifestSnapshotAsync(ghost.dir, GHOST_MANIFEST_MAX_BYTES);
      requireSameMarketOwner(owner);
      identities.set(installedGhostStoragePart(ghost), result.ok ? installedMarketManifestIdentity(result.snapshot) : null);
    }
    return this.projectLocalInstallSnapshot(ghosts, ledger.read().installations, identities);
  }

  private async localInstallSnapshotAsync(
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    refresh: PluginMarketRefreshContext,
    installations?: LocalInstallSnapshot['installations'],
  ): Promise<LocalInstallSnapshot> {
    for (let attempt = 0; attempt < 3; attempt++) {
      requireSameMarketOwner(owner);
      const ghosts = await refresh.installed.list();
      requireSameMarketOwner(owner);
      if (refresh.identities?.ghosts !== ghosts) {
        const identities = new Map<string, InstalledMarketManifestIdentity | null>();
        for (const ghost of ghosts) {
          const result = await readInstalledGhostManifestSnapshotAsync(ghost.dir, GHOST_MANIFEST_MAX_BYTES);
          requireSameMarketOwner(owner);
          identities.set(installedGhostStoragePart(ghost), result.ok ? installedMarketManifestIdentity(result.snapshot) : null);
        }
        if (await refresh.installed.list() !== ghosts) continue;
        requireSameMarketOwner(owner);
        refresh.identities = { ghosts, values: identities };
      }
      return this.projectLocalInstallSnapshot(ghosts, installations ?? ledger.read().installations, refresh.identities.values);
    }
    throwIpcError('PRECONDITION_FAILED', 'Plugin installations changed repeatedly while reading market identities');
  }

  private projectLocalInstallSnapshot(
    ghosts: InstalledGhost[],
    installations: LocalInstallSnapshot['installations'],
    manifestIdentityByStoragePart: LocalInstallSnapshot['manifestIdentityByStoragePart'],
  ): LocalInstallSnapshot {
    const records = Object.values(installations).filter((record) => record.installed);
    return {
      ghosts,
      ghostsById: indexByGhostId(ghosts, (ghost) => ghost.manifest.id),
      installations,
      installedRecordsByGhostId: indexByGhostId(records, (record) => record.ghostId),
      manifestIdentityByStoragePart,
    };
  }

  private ledgerForOwner(owner: ActiveAppSession): PluginMarketLedger {
    requireSameMarketOwner(owner);
    return this.ledger.bind(ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'));
  }

  private rememberCurrentOrganization(
    currentOrganization: PluginCurrentOrganization | null | undefined,
  ): void {
    if (!currentOrganization || marketOperation()) return;
    try {
      createOrganizationPrefixStore(
        ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
      ).remember(currentOrganization.organizationId, currentOrganization.pluginPrefix);
    } catch (error) {
      log.warn('organization prefix cache write failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  private withLedgerMutation<T>(
    owner: ActiveAppSession,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const current = this.ledgerMutation.then(() => retryLedgerAdmission(() => {
      requireSameMarketOwner(owner);
      return operation();
    }));
    this.ledgerMutation = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }

  private withCapturedLedgerMutation<T>(
    _ledger: PluginMarketLedger,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const current = this.ledgerMutation.then(() => retryLedgerAdmission(operation));
    this.ledgerMutation = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }

  private detachMarketRouteForReplacement(
    ledger: PluginMarketLedger,
    record: PluginMarketInstallationRecord,
    installSubject: string,
  ): boolean {
    const tracksDefaultInstall = record.source === 'market' || record.source === 'legacy-adopted';
    const wasSuppressed = tracksDefaultInstall
      ? ledger.isDefaultInstallSuppressed(installSubject, record.pluginId)
      : false;
    try {
      ledger.markRemovedRecord(record, tracksDefaultInstall ? installSubject : null);
    } catch (error) {
      this.restoreMarketRouteAfterFailedReplacement(ledger, record, installSubject, wasSuppressed);
      log.warn('failed to detach Plugin market route before replacement', {
        pluginId: record.pluginId,
        ghostId: record.ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
      throwIpcError('INTERNAL', 'Unable to detach the installed Plugin source');
    }
    return wasSuppressed;
  }

  private restoreMarketRouteAfterFailedReplacement(
    ledger: PluginMarketLedger,
    record: PluginMarketInstallationRecord,
    installSubject: string,
    wasSuppressed: boolean,
  ): void {
    try {
      ledger.restoreInstallation(
        record,
        record.source === 'market' || record.source === 'legacy-adopted'
          ? { userId: installSubject, suppressed: wasSuppressed }
          : undefined,
      );
      try { this.effects.republishGhostRoster(); } catch { }
    } catch (error) {
      log.error('failed to restore Plugin market route after replacement failure', {
        pluginId: record.pluginId,
        ghostId: record.ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private withMutation<T>(pluginId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(pluginId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.mutations.set(pluginId, current);
    const cleanup = () => {
      if (this.mutations.get(pluginId) === current) this.mutations.delete(pluginId);
    };
    void current.then(cleanup, cleanup);
    return current;
  }
}

function detailRequestArgs(ports: PluginMarketServicePorts, includeReadme: boolean, includeUpdates: boolean, usage: 'none' | 'week'): [NonNullable<Parameters<PluginMarketApi['detail']>[1]>] {
  return [{
    usage,
    ...(includeReadme ? { readmeLocale: ghostReadmeLocale(ports.locale()) } : {}),
    ...(includeUpdates ? { includeUpdates: true } : {}),
  }];
}

function serverReadmeField(
  plugin: { readme?: PluginReadmeDelivery | null },
  includeReadme: boolean,
): { readme?: GhostReadmeContent | null } {
  if (!includeReadme) return {};
  if (!plugin.readme) return { readme: null };
  return {
    readme: {
      path: plugin.readme.path,
      markdown: plugin.readme.markdown,
      images: Object.fromEntries(plugin.readme.images.map((image) => [image.path, image.url])),
    },
  };
}

let serviceSingleton: PluginMarketService | null = null;

export function getPluginMarketService(): PluginMarketService {
  return serviceSingleton ??= new PluginMarketService();
}
