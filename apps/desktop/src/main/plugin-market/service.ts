import { assertConfirmedGhostUninstallOwner } from '../cindy-brain/confirmedGhostUninstall.js';
import type { ConfirmedGhostUninstall } from '../../shared/ghost.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { TaskPluginRecommendationBatch } from '../../shared/pluginMarket.js';
import { readPluginFileOpenerPreferences } from '../cindy-brain/fileOpenerPrefs.js';
import { findPluginSceneRecommendations, type PluginSceneSignals } from './sceneRecommendations.js';
import { claimSceneRecommendations, hiddenSceneRecommendationIds, muteSceneRecommendation } from './sceneRecommendationPrefs.js';

import {
  compareCindyVersions,
  isPureHostRoutedHarnessDecl,
  readGhostLinkHosts,
  type PluginSceneIndexEntry,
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
  type PluginInstallSource,
} from '@cindy/plugin-protocol';
import { capturePluginUsageOperationReporter } from '../plugin-usage/current.js';
import { pluginUsageIdentity } from '../plugin-usage/identity.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { readGhostReadmeFromDir } from '../cindy-brain/ghostReadme.js';
import { isRetainedSeedMarketTarget } from '../cindy-brain/builtinSeedStoreInstall.js';
import { app, dialog } from 'electron';

import {
  GHOST_ICON_MAX_BYTES,
  ghostInstallApprovalToken,
  ghostIconMimeType,
  ghostReadmeLocale,
  isSafeGhostRelativePath,
  isOfficialGhostId,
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
  customMarketPluginId,
  customMarketReleaseId,
  DEFAULT_PLUGIN_MARKET_SORT,
  isPluginMarketOperationId,
  isPluginMarketSort,
  projectInstalledOperationAttribution,
  type InstalledInstanceFacts,
  isPluginMarketSourceId,
  marketSourceKey,
  parseCustomMarketPluginId,
  PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH,
  PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH,
  pluginMarketCustomIconProjectionToken,
} from '../../shared/pluginMarket.js';
import { getAccessToken, getActiveAuthRealm, getAuthState, getCurrentUserId } from '../authManager.js';
import {
  confirmLegacyLibraryReattach,
  getGhostManager,
  hasAdditionalGhostActivity,
  hasPendingGhostCalls,
  hasRunningGhostCindyWork,
  hasRunningGhostErrand,
  installOrUpdateMarketGhostPackage,
  isGhostAvailableForActiveSession,
  isBuiltinGhostRemovedByUser,
  builtinSeedYieldsToStoreVersion,
  refreshPluginUsageBindings,
  republishGhostRoster,
  uninstallGhostAndCleanup,
} from '../cindy-brain/index.js';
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
} from '../cindy-brain/pluginHarnesses.js';
import {
  hasCindyOfficialTrustMetadata,
  isCindyOfficialTrustInfo,
} from '../cindy-brain/GhostManager.js';
import {
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  type ActiveAppSession,
} from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileNoFollowWithStat,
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
  downloadIdentityMatchesPlugin,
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
  sameDeliveryNamespaceState,
} from '../../shared/pluginIdentity.js';
import { ghostBrokerRedirectPortInstallError } from '../cindy-brain/ghostBrokerRedirectPort.js';
import {
  isGhostInstallConsentRequiredError,
  obtainGhostInstallConsent,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPolicy,
  type GhostInstallConsentPrompt,
} from '../cindy-brain/ghostInstallConsent.js';
import type { GhostInstallConsentInitiator } from '../../shared/ghostInstallConsent.js';
import { isPluginMarketPassthroughErrorCode, PluginMarketEndpointUnsupportedError, type PluginMarketApi } from './api.js';
import { createDesktopPluginMarketApi } from './api.desktop.js';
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
import { downloadVerifiedPlugin } from './download.js';
import { createPluginInstallProgress, type PluginInstallProgress } from './installProgress.js';
import {
  commitCustomMarketPlugin,
  packCustomMarketPlugin,
} from './install.js';
import {
  PluginMarketLedger,
  pluginMarketLedgerRevision,
  ghostManifestDigest,
  type PluginMarketInstallationRecord,
} from './ledger.js';
import {
  installedMarketManifestIdentity,
  installedIdentityMatchesManifest,
  legacyManifestIdentityMatches,
  verifyInstalledMarketManifest,
  type InstalledMarketManifestIdentity,
} from './installedManifestIdentity.js';
import type { DiscoveredMarketPlugin } from './sources/discover.js';
import { checkGitPreflight, type GitPreflightResult } from './sources/preflight.js';
import { MarketSourceManager } from './sources/index.js';
import {
  createMarketSourceIdOf,
  SOURCE_ID_KEY_DIR,
  SOURCE_ID_KEY_ID_PATTERN,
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

/**
 * 目录里找不到条目时的拒绝。企业部分被拒时，条目可能只是没有下发：保留准入原因，
 * 但仍不读取详情、不安装。
 */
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

/**
 * 自定义市场的实际来源已变：已装实例与这次候选的来源标识都可核实且不相等（例如同一配置被 Git 改写到另一个
 * 仓库）。后台更新不能沿用旧来源的批准静默装入，按「等待用户确认」暂停（与权限变多同一套暂停机制），用户
 * 显式更新时强制弹出确认并提示来源已变。
 */
class CustomSourceSwitchConsentRequiredError extends Error {
  constructor() {
    super('The marketplace source changed since the installed version and requires user confirmation');
  }
}

/** 已装来源与候选来源都可核实且不相等。任一缺省（旧记录、无法核实的缓存）都不拦，保持既有行为。 */
function isCustomSourceSwitch(installedSourceId: string | null, candidateSourceId: string | null): boolean {
  return Boolean(installedSourceId && candidateSourceId && installedSourceId !== candidateSourceId);
}
class SilentDefaultInstallCancelledError extends Error {}
class SilentOrganizationDefaultTakeoverSupersededError extends Error {}

/**
 * 来源增删改的互斥键。自定义市场安装的提交段也要拿这把锁，保证所选来源从
 * 复核到包落位之间不会被移除或替换。官方市场安装不依赖自定义市场目录，不能
 * 拿这把锁，否则一次慢刷新就会无关地拖住官方插件安装。
 *
 * **锁次序(不变量,违反即死锁)**:允许 `withMutation(pluginId)` 内再取本键
 * (安装路径就是这么做的),**禁止**持本键时再取任何 pluginId 键。来源操作
 * (add/remove/refresh)只拿本键,永不反向,因此锁图无环。
 *
 * **已知权衡**:refreshSource 全程持本键,大仓库 clone 期间(可达分钟级)自定义
 * 市场安装的提交段与其它来源操作会排队。只读路径和官方市场安装不受影响；
 * 把刷新的网络段移出锁会重新打开“所选来源在提交前被替换”的窗口；吞吐不构成
 * 放宽正确性的理由。
 */
const SOURCE_MUTATION_KEY = 'market-sources';
const CUSTOM_ICON_PROJECTION_TOKEN_RE = /^[a-f0-9]{16}$/;
const CUSTOM_MARKET_SNAPSHOT_TIMEOUT_MS = 3_000;
const AUTOMATIC_UPGRADE_RETRY_BASE_MS = 5 * 60 * 1_000;
const AUTOMATIC_UPGRADE_RETRY_MAX_MS = 6 * 60 * 60 * 1_000;
const LOCAL_REFRESH_CONTEXT_TTL_MS = 10 * 60 * 1_000;
const LOCAL_REFRESH_CONTEXT_LIMIT = 8;
/**
 * Known performance debt: exact "not installed" counts below this limit are
 * derived by resolving installed plugins in batches, so a search can issue up
 * to this many extra requests.
 * Above the limit we hide counts instead of growing the fan-out.
 * Future work: move to catalog-level counts or a privacy-preserving aggregate;
 * local installation state must not leave the device, and pages/searches must
 * not resolve per installed plugin.
 */
const MARKET_COUNT_DEDUCTION_MAX_BATCHES = 10;

function captureMarketOwner(): ActiveAppSession {
  const session = getActiveAppSession();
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

/** 目录 / 详情只按 scope 收口；账号能力只挡住运行时与默认安装。 */
function requirePluginVisibleForOwner(
  owner: ActiveAppSession,
  plugin: VisiblePluginSummary | VisiblePluginDetail,
): void {
  if (owner.mode === 'local' && plugin.scope !== 'public') {
    throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
  }
}

function defaultInstallSubject(owner: ActiveAppSession): string {
  const subject = getCurrentUserId() ?? owner.dataOwnerId;
  if (!subject) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin market data owner is unavailable');
  }
  return subject;
}

async function yieldMarketReconciliation(owner: ActiveAppSession): Promise<void> {
  // Promise-only stages otherwise chain synchronous filesystem work in one
  // main-process turn. Let native input run between scans and recheck the owner.
  await yieldToEventLoop();
  requireSameMarketOwner(owner);
}

function installedGhostMatchingMarketPlugin(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
  ghosts: readonly InstalledGhost[],
): InstalledGhost | undefined {
  if (!isValidGhostId(plugin.ghostId)) {
    return ghosts.find((ghost) => ghost.manifest.id === plugin.ghostId);
  }
  const installed = findInstalledGhostByIdentity(
    ghosts,
    createPluginLogicalIdentity(
      hasDeliveryNamespace(plugin) ? plugin.namespace : null,
      plugin.ghostId,
    ),
  );
  return installed ?? (isSimulatorMigrationTarget(plugin)
    ? findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(null, LEGACY_SIMULATOR_ID))
    : isLegacySimulatorListing(plugin) ? findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(null, SIMULATOR_ID)) : undefined);
}

function findCachedMarketInstallation(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
): InstalledGhost | undefined {
  const manager = getGhostManager();
  const expectedNamespace = hasDeliveryNamespace(plugin) ? plugin.namespace : null;
  if (typeof manager.findInstalledInstance === 'function') {
    const candidates = new Set<string>([plugin.ghostId]);
    if (isValidGhostId(plugin.ghostId)) {
      try {
        candidates.add(pluginInstallStoragePart(pluginNewInstallRelId(
          createPluginLogicalIdentity(expectedNamespace, plugin.ghostId),
        )));
      } catch { /* invalid logical identity falls back to the full list */ }
    }
    for (const candidate of candidates) {
      let exact: InstalledGhost | undefined;
      try { exact = manager.findInstalledInstance(candidate); } catch { /* fall through */ }
      if (exact && exact.namespace === expectedNamespace && exact.manifest.id === plugin.ghostId) return exact;
    }
  }
}

/** Exact instance first; fall back to one explicit scan for install and mutation preflight. */
export function installedGhostMatchingMarketPluginNow(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
): InstalledGhost | undefined {
  return findCachedMarketInstallation(plugin) ?? installedGhostMatchingMarketPlugin(plugin, listMarketInstallations());
}


function snapshotInstallation(
  local: { installations: Readonly<Record<string, PluginMarketInstallationRecord>> },
  plugin: { ghostId: string; namespace?: string | null; scope?: string; id?: string },
): PluginMarketInstallationRecord | undefined {
  const current = local.installations[pluginLedgerRecordKey(plugin)];
  if (current?.installed || !isSimulatorMigrationTarget(plugin)) return current;
  const previous = Object.values(local.installations).filter(record => record.installed &&
    record.ghostId === LEGACY_SIMULATOR_ID && record.namespace == null && record.scope === 'public' &&
    record.pluginId === plugin.id && (record.source === 'market' || record.source === 'legacy-adopted'));
  return previous.length === 1 ? previous[0] : current;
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

function legacyOrganizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  plugin: T,
  local: LocalInstallSnapshot,
): T {
  if (hasDeliveryNamespace(plugin) || plugin.scope !== 'organization') return plugin;
  const ghosts = local.ghostsById.get(plugin.ghostId) ?? [];
  const records = local.installedRecordsByGhostId.get(plugin.ghostId) ?? [];
  const matches = records.flatMap((record) => {
    if (
      !hasDeliveryNamespace(record) || record.namespace === null ||
      (record.rawManifestSha256 === undefined && record.manifestDigest === undefined) ||
      !serverRecordMatchesSummaryRoute(plugin, record)
    ) return [];
    return ghosts.filter((ghost) =>
      hasDeliveryNamespace(ghost) && ghost.namespace === record.namespace &&
      installedGhostPhysicalRelId(ghost) === plugin.ghostId &&
      serverRecordMatchesInstalledGhost(plugin.id, ghost, record, snapshotManifestIdentity(local, ghost)),
    );
  });
  if (matches.length !== 1) return plugin;
  return { ...plugin, namespace: matches[0]!.namespace };
}

function trustedOrganizationNamespace(
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  owner: ActiveAppSession,
): string | undefined {
  const auth = getAuthState();
  if (
    owner.mode !== 'cloud' || isAppSessionBoundaryPending() ||
    !auth.isAuthenticated || auth.mode !== owner.mode ||
    auth.dataOwnerId !== owner.dataOwnerId || auth.ownerGeneration !== owner.generation ||
    auth.user?.membershipKind !== 'org' || auth.user.orgId !== plugin.organizationId ||
    !isValidPluginNamespace(auth.user.orgSlug)
  ) return undefined;
  return auth.user.orgSlug;
}

function organizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  plugin: T,
  local: LocalInstallSnapshot,
  owner = getActiveAppSession(),
): T {
  const target = legacyOrganizationDeliveryTarget(plugin, local);
  if (hasDeliveryNamespace(target) || target.scope !== 'organization' ||
      local.ghosts.some((ghost) => ghost.manifest.id === target.ghostId && !hasDeliveryNamespace(ghost))) {
    return target;
  }
  const namespace = trustedOrganizationNamespace(target, owner);
  if (namespace === undefined) return target;
  const resolved = { ...target, namespace };
  const installed = snapshotGhost(local, resolved);
  if (installed && installedGhostPhysicalRelId(installed) === target.ghostId) return target;
  return resolved;
}

function recordFrom(
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  source: PluginMarketInstallationRecord['source'],
  identity: InstalledMarketManifestIdentity,
): PluginMarketInstallationRecord {
  return {
    pluginId: plugin.id,
    ghostId: plugin.ghostId,
    releaseId: plugin.currentRelease.id,
    version: plugin.currentRelease.version,
    sha256: plugin.currentRelease.sha256,
    scope: plugin.scope,
    organizationId: plugin.organizationId,
    source,
    installed: true,
    updatedAt: new Date().toISOString(),
    manifestDigest: identity.legacyManifestDigest,
    rawManifestSha256: identity.rawManifestSha256,
    ...deliveryNamespaceFields(plugin),
  };
}

/** 列表与详情是两次请求；安装前必须确认两次看到的是同一份发布。 */
function assertDetailMatchesSummary(
  summary: VisiblePluginSummary,
  detail: VisiblePluginDetail,
): void {
  if (
    detail.id !== summary.id ||
    detail.ghostId !== summary.ghostId ||
    detail.scope !== summary.scope ||
    detail.organizationId !== summary.organizationId ||
    !sameDeliveryNamespaceState(detail, summary) ||
    detail.defaultInstall !== summary.defaultInstall ||
    detail.currentRelease.id !== summary.currentRelease.id ||
    detail.currentRelease.version !== summary.currentRelease.version ||
    detail.currentRelease.sha256 !== summary.currentRelease.sha256 ||
    detail.currentRelease.sizeBytes !== summary.currentRelease.sizeBytes
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin release changed while loading details');
  }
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

/** 当前组织默认插件能否接管既有同 id 安装；只消费调用方已经重读的本地事实。 */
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

/**
 * Claims a trusted legacy install without pretending its bytes came from the
 * current market release. A synthetic release id keeps the local version
 * visible as update-available until the automatic market update replaces it
 * with verified provenance.
 */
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

function isGhostBusyByRuntimeId(runtimeId: string): boolean {
  return (
    hasPendingGhostCalls(runtimeId) ||
    hasRunningGhostErrand(runtimeId) ||
    hasRunningGhostCindyWork(runtimeId) ||
    // 更新会停掉插件全部进程；引擎上有任务回合在跑时延后，不打断正在用的旧版本。
    hasRunningPluginEngineTurn(runtimeId) ||
    (typeof hasAdditionalGhostActivity === 'function' && hasAdditionalGhostActivity(runtimeId))
  );
}

function isGhostBusy(
  plugin: { ghostId: string; namespace?: string | null },
  ghosts: readonly InstalledGhost[],
): boolean {
  const ghost = installedGhostMatchingMarketPlugin(plugin, ghosts);
  const runtimeId = ghost ? installedGhostStoragePart(ghost) : plugin.ghostId;
  return isGhostBusyByRuntimeId(runtimeId);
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
}

const DEFERRED_MANUAL_UPGRADE_POLL_MS = 5_000;

type DeferredManualUpgradeEntry = {
  key: string;
  owner: ActiveAppSession;
  ownerKey: string;
  pluginId: string;
  releaseId: string;
  runtimeId: string;
  kind: 'server' | 'custom';
  tempPath: string;
  pluginName: string;
  progress?: PluginInstallProgress;
  // Reuse the reviewed bytes and the normal locked install path without another download or pack.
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

/** 自定义市场发现到的单个插件条目（快照投影的原料）。 */
/**
 * 远程操作证据（契约 V2.9／V2.10）。提交回调把落位结果记进 `placed`（不写账本）；整次安装成功收尾后，
 * installReviewed 才把它补进账本——此后不再有任何步骤能让回执变成 failed，所以「读到 'self' ⇒ 该操作的回执是
 * succeeded」。
 */
interface RemoteOperationEvidence {
  operationId: string;
  /** 发起方设备身份的本机不可逆标识。 */
  controller: string;
  keyId: string;
  placed?: {
    ledger: PluginMarketLedger;
    /** 提交回调写下的那条记录（不含证据）。 */
    record: PluginMarketInstallationRecord;
    binding: NonNullable<PluginMarketInstallationRecord['remoteOperationBinding']>;
  };
}

/**
 * 契约 V2.9／V2.10：本次远程操作落位的那份包的证据，只记在内存里，等安装成功收尾再写。`approval` 是落位后实例
 * 的批准令牌（每次落位新铸的修订），把证据钉在这一次安装上：同版本、同字节的另一次安装也对不上。实例未批准时不留证据。
 */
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

/** 同一 owner 当前密钥下的来源标识视图（见 sources/sourceId.ts）。只有同一 keyId 算出的标识才能比较。 */
interface CustomSourceIds {
  keyId: string | null;
  /** 本地来源的标识只由来源指纹决定，可按当前密钥现算。 */
  localSourceIdOf: (sourceKey: string) => string | null;
}

function customSourceIdsOf(manager: MarketSourceManager): CustomSourceIds {
  return { keyId: manager.sourceKeyId(), localSourceIdOf: (sourceKey) => manager.localSourceIdOf(sourceKey) };
}

type InstalledCustomSourceProof =
  /** 账本 sourceIdBinding 与当前记录、当前已提交批准回执及当前密钥全部对齐，可核实已装来源。 */
  | { kind: 'verified'; sourceId: string }
  /** 从未记录 sourceIdBinding（升级前旧账本），或与当前回执对齐的绑定因本机密钥轮换无法复算；按存量兼容处理。 */
  | { kind: 'unverified'; localSourceId: string | null }
  /**
   * 账本已有 sourceIdBinding，但与当前记录或当前已提交批准回执不对齐（例如同清单原位更新提交新回执后
   * 账本写入失败，或绑定字段损坏）。此时作为独立恢复状态处理：不投影旧来源、暂停后台与闲时自动更新，
   * 显式恢复须重新确认并隔离旧授权与数据，直至回执重新对齐或隔离落位。
   */
  | { kind: 'receipt-mismatch' };

function installedSourceIdFromProof(proof: InstalledCustomSourceProof): string | null {
  if (proof.kind === 'verified') return proof.sourceId;
  if (proof.kind === 'unverified') return proof.localSourceId;
  return null;
}

/**
 * 核对已装实例在当前密钥与当前已提交批准回执下的来源证明状态：
 * - `verified`：绑定的 `sourceKey`、raw manifest 摘要与批准令牌（`approval`）均等于记录与当前已提交回执，且 `keyId` 等于当前密钥。
 * - `receipt-mismatch`：账本已记录 `sourceIdBinding` 但字段损坏或与当前记录／当前批准回执错配；绝不降级成普通「无证明」，
 *   避免后台或闲时自动更新沿用旧授权与私有数据。
 * - `unverified`：升级前从未记录 `sourceIdBinding`，或有效绑定仅因本机密钥重建而无法复算（不是回执错配）；
 *   本地来源可由记录的来源指纹现算，Git 来源按未确认处理并保持存量更新兼容。
 */
function installedSourceProofOf(
  record: PluginMarketInstallationRecord,
  sourceIds: CustomSourceIds,
  installed: Pick<InstalledGhost, 'approval'>,
): InstalledCustomSourceProof {
  const localFallback = (): string | null =>
    record.source === 'local-market' && typeof record.sourceKey === 'string' && record.sourceKey
      ? sourceIds.localSourceIdOf(record.sourceKey)
      : null;
  const binding: unknown = record.sourceIdBinding;
  if (binding !== undefined) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
      return { kind: 'receipt-mismatch' };
    }
    const value = binding as Record<string, unknown>;
    const currentApproval =
      installed.approval?.state === 'approved' && installed.approval.revision
        ? ghostInstallApprovalToken(installed.approval)
        : null;
    const bound = isPluginMarketSourceId(value.sourceId) &&
      typeof value.keyId === 'string' && SOURCE_ID_KEY_ID_PATTERN.test(value.keyId) &&
      typeof record.sourceKey === 'string' && value.sourceKey === record.sourceKey &&
      typeof record.rawManifestSha256 === 'string' && value.rawManifestSha256 === record.rawManifestSha256 &&
      typeof value.approval === 'string' && currentApproval !== null && value.approval === currentApproval;
    if (!bound) return { kind: 'receipt-mismatch' };
    if (sourceIds.keyId && value.keyId === sourceIds.keyId) {
      return { kind: 'verified', sourceId: value.sourceId as string };
    }
    return { kind: 'unverified', localSourceId: localFallback() };
  }
  return { kind: 'unverified', localSourceId: localFallback() };
}

interface CustomMarketEntry {
  config: MarketSourceConfig;
  plugin: DiscoveredMarketPlugin;
  iconKey: string | null;
  /** 发现租约内由配置与当前缓存版本取包记录生成的来源身份（见 MarketSourceManager）。 */
  sourceIdentity: PluginMarketSourceIdentity | null;
  /** 同一份配置与缓存版本的不透明来源标识（展示身份生成不出时仍可能有）。 */
  sourceId: string | null;
  /** 同一 owner 当前密钥下的来源标识视图；已装记录的绑定只有 keyId 相同才能与候选比较。 */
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
  /** Only the explicitly negotiated v1 remote snapshot retains whole-catalog reads. */
  legacyCatalog?: boolean;
  /** Main-only diagnostic source, never supplied by Renderer payloads. */
  trigger?: 'owner-ready' | 'foreground' | 'resume' | 'periodic' | 'background' | 'catalog-query';
  /** Agent discovery must never install, update, remove or repair plugins. */
  discoveryOnly?: boolean;
  /** 目录请求先返回；默认安装和稳定来源升级在同一 owner 上后台补做。 */
  deferReconciliation?: boolean;
  /** 延后对账完成（成功或失败）后通知 IPC 层刷新一次性提示。 */
  onDeferredReconciliationSettled?: () => void;
  /** Main-only completion signal; it is not part of the Renderer snapshot. */
  onDefaultReconciliationOutcome?: (outcome: 'completed' | 'failed') => void;
  /**
   * Main-only: rediscover and reconcile custom sources without the official catalog.
   * Used after a background Git refresh whose cycle already ran the official pass.
   */
  customSourcesOnly?: boolean;
  /** Main-only signal when the remote market catalog failed or was skipped due to HTTP 429. */
  onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
  /**
   * 后台对账新记下「需确认新权限」hold 后通知。扩权暂停不改已装插件，
   * 没有 ghosts:changed，Renderer 目录要靠这次信号立刻重投影。
   */
  onConsentHoldsChanged?: () => void;
}

/**
 * 显式安装请求（插件页或 Agent）必须交出的 Main 侧上下文。确认界面随发起方而定：
 * 插件页投给发起窗口，Agent 投成任务里的权限确认卡。
 */
export interface PluginMarketInstallContext {
  consent: { prompt: GhostInstallConsentPrompt; initiator: GhostInstallConsentInitiator };
  /** Host-only attribution for Agent and migration callers. */
  installSource?: 'agent_recommendation' | 'migration_restore';
  /**
   * Main-only：这次安装由远程管理的哪一次操作、哪个控制端（设备身份）发起（契约 V2.9）。提交成功时写进安装记录
   * 作为操作级证据；Renderer 的 IPC 永远不传。
   */
  remoteOperation?: { operationId: string; controller: string };
  /** Main-only caller authority and installed approval, checked before replacement. */
  assertCurrent?: () => void;
  /** Owner/peer/cancellation only; remains valid after the package directory swap. */
  assertScope?: () => void;
  /** Display-only progress for the surface that started this install. */
  onProgress?: (progress: PluginMarketInstallProgress) => void;
}

/**
 * 展示投影用:剥掉控制字符(保留换行/制表)与双向文本控制符。只作用于送往
 * Renderer 的市场条目字段,不改动 manifest 本体(校验/摘要仍以原文为准)。
 */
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

/**
 * 自定义市场图标的不可逆投影键。Renderer 只拿摘要，不拿来源路径；每次新的
 * 市场快照都会换 projection token。它是快照级缓存代际，不是预读全部图标得出的
 * 内容 hash：localIcons 会重新核对当前投影事实并稳定读取；Renderer 可丢弃字节缓存
 * 后按同一代际重新物化，而刷新市场快照一定换 token 并触发新读取。
 */
function customMarketIconPath(plugin: DiscoveredMarketPlugin): string | null {
  const icon = plugin.manifest.icon;
  if (!isSafeGhostRelativePath(icon)) return null;
  return path.join(plugin.dir, ...icon.split('/'));
}

/**
 * 自定义市场的不透明传输身份。不包含 revision 或 projection，因此同一
 * 来源在当前会话内的刷新仍共享一个槽；来源命名空间、会话或重加的同名来源
 * 不会被旧来源的挂起 IPC 误阻塞。Renderer 只能看到摘要 token。
 */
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
    // plugin.dir 是发现阶段得到的 realpath。先解析完整图标路径并确认仍在该根内，
    // 再做 lstat；否则父目录 symlink 会让投影阶段探测并摘要根外文件元数据。
    const realIconPath = await fs.promises.realpath(iconPath);
    const relativeToPlugin = path.relative(plugin.dir, realIconPath);
    if (
      relativeToPlugin === '..' ||
      relativeToPlugin.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeToPlugin)
    ) {
      return null;
    }
    const stat = openedIconStat ?? (await fs.promises.lstat(iconPath, { bigint: true }));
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

/** 文件不存在/路径形状非法是确定性缺失；权限、锁和其它 I/O 留给 Renderer 重试。 */
function isDeterministicLocalIconReadFailure(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP';
}

/** A compatibility-filtered or rolled-back catalog can return an older release.
 * Never project a same-route downgrade as an available update or overwrite an
 * approved install on the same route with an older SemVer release; explicit
 * source replacements (`conflict` / custom `sourceSwitch`), unapproved receipt
 * recoveries, same-version repairs, and non-SemVer releases retain their flow. */
function isPluginDowngrade(version: string, installed: InstalledGhost | null | undefined): boolean {
  return Boolean(installed && compareCindyVersions(version, installed.manifest.version) === -1);
}

/** 官方市场记录是否仍匹配当前落地包，可作为自动更新路由。 */
function serverRecordMatchesInstalledGhost(
  pluginId: string,
  ghost: InstalledGhost,
  record: PluginMarketInstallationRecord | null,
  identity = readInstalledMarketManifestIdentity(ghost.dir),
): boolean {
  if (
    !record?.installed ||
    (record.source !== 'market' && record.source !== 'legacy-adopted') ||
    record.pluginId !== pluginId
  ) {
    return false;
  }
  return Boolean(
    identity &&
    verifyInstalledMarketManifest(record, identity, {
      allowLegacyRecordWithoutDigest: true,
    })
  );
}

function serverRecordMatchesDelivery(
  plugin: VisiblePluginSummary, ghost: InstalledGhost, record: PluginMarketInstallationRecord | null,
  identity = readInstalledMarketManifestIdentity(ghost.dir),
): boolean {
  if (!serverRecordMatchesInstalledGhost(plugin.id, ghost, record, identity)) return false;
  if (!isSimulatorMigrationTarget(plugin) || ghost.manifest.id !== LEGACY_SIMULATOR_ID) return true;
  if (ghost.approval.state !== 'approved' || !record || !serverRecordMatchesSummaryRoute(plugin, record)) return false;
  const evidence = getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost));
  return Boolean(evidence && (evidence.packageSha256 === record.sha256 ||
    (evidence.packageSha256 === null && evidence.legacyMigrated)));
}

/**
 * 内置种子覆盖了这个商店安装，而种子已撤或当前 Release 不比种子旧（种子与商店按版本
 * 取新，相同取商店）：已装字节虽与账本不符（装着的是种子），仍按原商店路由更新回商店包。
 * 只认播种台账里的根实例，或注册表仍保留原企业市场来源、被种子写成 root receipt 的旧目录。
 * 企业恢复还须在实际更新事务中核对可信种子与现存字节；这里仅选路，不用于授权查找。
 */
function seededBuiltinYieldsToRelease(
  plugin: VisiblePluginSummary,
  ghost: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null | undefined,
): boolean {
  return Boolean(
    ghost &&
    record?.installed &&
    (record.source === 'market' || record.source === 'legacy-adopted') &&
    record.ghostId === plugin.ghostId &&
    ghost.manifest.id === plugin.ghostId &&
    ((!hasDeliveryNamespace(ghost) || ghost.namespace === null) ||
      isRetainedSeedMarketTarget(ghost, record, getGhostManager())) &&
    ghost.approval.state === 'approved' &&
    serverRecordMatchesSummaryRoute(plugin, record) &&
    builtinSeedYieldsToStoreVersion(plugin.ghostId, plugin.currentRelease.version),
  );
}

function validateServerInstallSource(
  plugin: VisiblePluginSummary,
  installed: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null,
  mode: ServerSourceReplacementMode,
  identity?: InstalledMarketManifestIdentity | null,
): boolean {
  if (!installed) return false;
  const matchesDelivery = serverRecordMatchesDelivery(plugin, installed, record, identity);
  const sourceChanged = !matchesDelivery && mode !== 'preserve-existing-source';
  if (!sourceChanged && !matchesDelivery && !seededBuiltinYieldsToRelease(plugin, installed, record)) {
    throwIpcError('ALREADY_EXISTS', 'A local Plugin already uses this Plugin ID');
  }
  if (
    installed.approval.state === 'approved' &&
    isPluginDowngrade(plugin.currentRelease.version, installed) &&
    (!sourceChanged || seededBuiltinYieldsToRelease(plugin, installed, record))
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin downgrade is not allowed');
  }
  return sourceChanged;
}

/**
 * manifest 与账本一致（同版本种子只改了代码）时，市场只比对清单会误判为已安装。批准回执的
 * 包摘要才是落位时的包身份：商店安装 = Release sha256，播种发布 = 目录摘要。当前 Release
 * 已装入账本、回执摘要却对不上，且实例归播种管理并可交还商店时，视为被种子覆盖，需重装商店包。
 */
function seedShadowsInstalledRelease(
  plugin: VisiblePluginSummary,
  ghost: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null | undefined,
): boolean {
  if (!ghost || !record || record.releaseId !== plugin.currentRelease.id) return false;
  const evidence = getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost));
  return Boolean(
    evidence?.packageSha256 &&
    evidence.packageSha256 !== record.sha256 &&
    seededBuiltinYieldsToRelease(plugin, ghost, record),
  );
}

/** 账本是否仍指向当前服务端目录项；release 变化是升级，不属于路由漂移。 */
function serverRecordMatchesSummaryRoute(
  plugin: VisiblePluginSummary,
  record: PluginMarketInstallationRecord | null,
): boolean {
  return Boolean(
    record &&
    record.pluginId === plugin.id &&
    (record.ghostId === plugin.ghostId || (isSimulatorMigrationTarget(plugin) && record.ghostId === LEGACY_SIMULATOR_ID)) &&
    record.scope === plugin.scope &&
    record.organizationId === plugin.organizationId &&
    !knownDeliveryNamespacesDiffer(record, plugin),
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
  /** 发起时的安装代次（见 installGeneration）；只读的发现读取只并入同代次的在途读取。 */
  generation: string;
  listeners: Set<PluginMarketSnapshotOptions>;
  outcome: 'completed' | 'failed' | null;
  rateLimited: PluginMarketRateLimitEvent | null;
  deferredSettled: boolean;
  deferredStarted: boolean;
}

function marketOwnerKey(owner: ActiveAppSession): string {
  return JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation, getClientEndpoint('pluginApiBaseUrl')]);
}

function listMarketInstallations(): InstalledGhost[] {
  const manager = getGhostManager();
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

/** Async discovery must retain the same incomplete-scan gate as mutation preflights. */
function createMarketBackgroundRefresh(): GhostBackgroundRefresh {
  const manager = getGhostManager();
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

/** Signed icon URLs rotate independently of installation/update facts. */
function catalogReconciliationFingerprint(catalog: MarketCatalog): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    plugins: catalog.plugins.map((plugin) => ({
      id: plugin.id, ghostId: plugin.ghostId, namespace: plugin.namespace,
      scope: plugin.scope, organizationId: plugin.organizationId,
      defaultInstall: plugin.defaultInstall, release: { ...plugin.currentRelease, icon: undefined },
    })).sort((a, b) => a.id.localeCompare(b.id)),
    removals: [...catalog.removals].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
    organization: catalog.currentOrganization,
    organizationAccessError: catalog.organizationAccessError,
  })).digest('hex');
}

interface LocalInstallSnapshot {
  /** Installed Ghost runtime facts for one market operation. */
  ghosts: readonly InstalledGhost[];
  ghostsById: ReadonlyMap<string, readonly InstalledGhost[]>;
  /** Parsed provenance records from one ledger read. */
  installations: Readonly<Record<string, PluginMarketInstallationRecord>>;
  installedRecordsByGhostId: ReadonlyMap<string, readonly PluginMarketInstallationRecord[]>;
  /** locale 无关 Manifest 身份，按实例 storage part 索引。 */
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

/** 未登录浏览公开目录时不读本机账本 / 已装列表，避免带出上一账号的安装态。 */
const EMPTY_LOCAL_INSTALL_SNAPSHOT: LocalInstallSnapshot = {
  ghosts: [],
  ghostsById: new Map(),
  installations: {},
  installedRecordsByGhostId: new Map(),
  manifestIdentityByStoragePart: new Map(),
};

/**
 * 契约 V2.10：条目是由哪份本机安装快照投影出来的。远程归属只按这同一份快照核实，`installState` 与
 * `installedOperationAttribution`／`installedOperationId` 因此来自同一次账本读取。只在 Main 内存里（WeakMap，
 * 不上线、不进 IPC，也不改变条目本身）；复制条目的地方必须经 carryInstallSnapshot 带过去，漏带时远程按
 * `'unattributed'` 处理（保守）。
 */
const itemInstallSnapshots = new WeakMap<object, LocalInstallSnapshot>();

function withInstallSnapshot<T extends object>(item: T, local: LocalInstallSnapshot): T {
  itemInstallSnapshots.set(item, local);
  return item;
}

function carryInstallSnapshot<T extends object>(from: object, to: T): T {
  const local = itemInstallSnapshots.get(from);
  if (local) itemInstallSnapshots.set(to, local);
  return to;
}

/** 完整实例身份（pluginId + ghostId + namespace，缺省 namespace 即根）。 */
function marketInstanceKey(entry: { pluginId: string; ghostId: string; namespace?: string | null }): string {
  return JSON.stringify([entry.pluginId, entry.ghostId, entry.namespace ?? null]);
}

/**
 * 契约 V2.9／V2.10：这份快照里，哪些实例的当前安装记录带着由当前密钥为 `controllerTag` 算出的操作证据，且绑定的
 * 包摘要等于记录与磁盘上的包。同时给出核实时用的那份已装实例，供出口与同一响应里的实例比对。只读快照里已有的
 * 数据，不做磁盘读取或哈希。
 */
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
    // 证据绑定的是那一次落位：快照里的实例必须仍是那次安装（批准修订相同）。
    if (typeof value.approval !== 'string' || value.approval !== ghostInstallApprovalToken(ghost!.approval)) continue;
    evidence.set(marketInstanceKey(record), { operationId: value.operationId, ghost: ghost!, record });
  }
  return evidence;
}

/**
 * 契约 V2.10：条目投影所用的本机快照是否早于 `liveGhosts`——某个条目对应的实例在 `liveGhosts` 里存在，但快照里
 * 没有它，或快照里的不是同一次安装（实例键、批准令牌、版本）。纯内存比对。
 */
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

/** 一条可投影为 `'self'` 的操作证据，连同核实它时用的已装实例与账本记录。 */
interface InstalledOperationEvidence {
  operationId: string;
  ghost: InstalledGhost;
  record: PluginMarketInstallationRecord;
}

/**
 * 契约 V2.10：这条证据对应的那次安装，是否仍是出口要返回的那个实例的当前安装。两项同时成立才算：
 * - 账本里该实例的记录仍是核实时那一份（逐字节相同）。任何安装、更新、重装（包括同一份包被别人再装一遍）、
 *   卸载、换源都会重写记录，所以换装一定对不上。
 * - `current`（出口此刻读到的同一实例；`'unchecked'` 只用于不经远程出口的调用）仍是核实时那次安装：同一批准
 *   修订（每次落位都新铸）、同一版本。快照出口给的是它随后原样放进响应的那份列表里的实例；目录、推荐、
 *   详情给的是按实例单独读到的当前实例。读不到即对不上。
 */
function evidenceStillCurrent(
  evidence: InstalledOperationEvidence,
  ledgerNow: Readonly<Record<string, PluginMarketInstallationRecord>> | null,
  current: InstalledInstanceFacts | undefined | 'unchecked',
): 'current' | 'changed' | 'unverifiable' {
  // 读不到账本或读不到当前实例：无法核实，按未证实处理，但不是「换装」，不触发重读。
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

/**
 * 契约 V2.10：这些条目里有没有可能成为 `'self'` 的——条目已装或可更新，且它投影时那份快照里，同一实例的
 * 已装记录带着操作证据（还没比对控制端）。只看内存里的快照，不读文件；没有时整次投影不读密钥、账本或实例。
 */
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

/**
 * 清理通告 pending 汇总的 owner 隔离键。**故意不含 generation**：同一 owner
 * 重新登录（换代）后，未消费的通知仍应展示，不随会话代际作废。
 */
function removalNoticeKey(owner: ActiveAppSession): string {
  return `${owner.mode}:${owner.dataOwnerId}`;
}

/**
 * Plugin 市场的 main 端协调器。远程不可用时不碰本地目录；安装写路径必须依次
 * 通过 protocol parser、下载大小/SHA 校验、Ghost runtime validator 和原子换目录。
 */
export class PluginMarketService {
  private sceneIndexRead: { key: string; expiresAt: number; promise: Promise<PluginSceneIndexEntry[]> } | undefined;
  private sceneBatchScope: string | undefined;
  private readonly sceneBatches = new Map<string, TaskPluginRecommendationBatch>();
  private readonly snapshotFlights = new Map<string, MarketSnapshotFlight>();
  private readonly officialEngineReads = new Map<string, Promise<VisiblePluginDetail>>();
  private readonly officialEngineCapabilities = new Map<string, { digest: string; hasEngine: boolean }>();
  /** 在途读取都记下发起时的安装代次；新请求只并入同代次的（见 installGeneration）。 */
  private readonly catalogFlights = new Map<string, { promise: Promise<MarketCatalog>; generation: string }>();
  private readonly localReadFlights = new Map<string, { promise: Promise<LocalInstallSnapshot>; generation: string }>();
  private readonly localRefreshContexts = new Map<string, { context: PluginMarketRefreshContext; lastUsed: number }>();
  private readonly countDeductionMaxBatches = MARKET_COUNT_DEDUCTION_MAX_BATCHES;
  private lastMaintenanceCatalog: { owner: string; fingerprint: string } | null = null;
  private readonly mutations = new Map<string, Promise<unknown>>();
  /** Process-local retry budget; source incarnation and owner generation cannot share it. */
  private readonly customGitRefreshRetries = new Map<string, { failures: number; retryAfter: number }>();
  private ledgerMutation: Promise<void> = Promise.resolve();
  private readonly pendingRemovalNotices = new Map<string, PluginRemovalUserNotice>();
  /**
   * 自动更新失败只在当前进程内按 owner + 来源路由 + release 退避。新版 release
   * 立即解除，重启也自然清空；不新增持久队列或用户可配置状态。
   */
  private readonly automaticUpgradeRetries = new Map<
    string,
    { releaseKey: string; failures: number; retryAfter: number }
  >();
  /**
   * 后台更新因新版本权限变多而暂停、等待用户在插件页确认。
   * 值同时钉住 release 与包内容：服务端 release 不可变，用 releaseId 即可；
   * 自定义市场同版本包可能被原地改掉，内容指纹变了就必须重新判定，不能继续跳过。
   * 只在当前进程内保存，重启后按真实包重新判定一次。
   */
  private readonly automaticUpgradeConsentHolds = new Map<
    string,
    { releaseKey: string; contentKey: string }
  >();
  private consentHoldsChangedListener: (() => void) | null = null;
  private idleUpgradeCoordinator: PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry> | null = null;
  private readonly deferredManualUpgrades = new Map<string, DeferredManualUpgradeEntry>();
  private readonly deferredManualUpgradeInFlight = new Map<string, DeferredManualUpgradeEntry>();
  private deferredManualUpgradeTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Renderer 把 customIconKey 当不可变缓存 generation。每次重新投影市场都换代，
   * 使低精度文件系统上的同长度、同 stat 原地改写也会在刷新后重新按需读取。
   */
  private customIconProjectionGeneration = crypto
    .randomBytes(PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH / 2)
    .toString('hex');

  constructor(
    private readonly api = createDesktopPluginMarketApi(),
    private readonly ledger = new PluginMarketLedger(() =>
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    ),
    private readonly sourceStore = new MarketSourceStore(() =>
      ownerScopedUserDataPath('plugin-market', 'sources.v1.json'),
    ),
    private readonly rateLimits = new PluginMarketRateLimitTracker(),
  ) {}

  /** Configure idle-time automatic upgrade gating and event-driven draining. */
  configureIdleUpgradeGate(config: PluginIdleUpgradeRuntimeConfig | null): void {
    this.idleUpgradeCoordinator?.dispose();
    if (!config) {
      this.idleUpgradeCoordinator = null;
      return;
    }
    this.idleUpgradeCoordinator = new PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry>({
      ...config,
      readPluginBusy: isGhostBusyByRuntimeId,
      currentOwnerKey: () =>
        canCaptureMarketOwner() ? marketOwnerKey(getActiveAppSession()) : null,
      drainReady: (entries) => this.drainIdleAutomaticUpgrades(entries),
      log,
    });
  }

  notifyIdleGlobalBusyActivity(): void {
    this.idleUpgradeCoordinator?.notifyGlobalBusyActivity();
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
  }

  notifyIdleOwnerChanged(): void {
    this.idleUpgradeCoordinator?.notifyOwnerChanged();
    this.clearAllDeferredManualUpgrades();
  }

  pendingIdleUpgradeCount(): number {
    return this.idleUpgradeCoordinator?.pendingCount() ?? 0;
  }

  pendingManualUpgradeCount(): number {
    return this.deferredManualUpgrades.size;
  }

  async runIdleUpgradeCheck(): Promise<void> {
    await this.idleUpgradeCoordinator?.tick();
  }

  disposeIdleUpgradeGate(): void {
    this.idleUpgradeCoordinator?.dispose();
    this.idleUpgradeCoordinator = null;
    this.clearAllDeferredManualUpgrades();
  }

  private deferredManualUpgradeKey(owner: ActiveAppSession, pluginId: string): string {
    return `${marketOwnerKey(owner)}:${pluginId}`;
  }

  private scheduleDeferredManualUpgrade(entry: DeferredManualUpgradeEntry): void {
    const previous = this.deferredManualUpgrades.get(entry.key);
    if (previous) this.removeDeferredManualUpgrade(previous);
    this.deferredManualUpgrades.set(entry.key, entry);
    const holdKey = this.automaticUpgradeRetryKey(
      entry.owner,
      entry.kind,
      entry.pluginId,
    );
    this.automaticUpgradeConsentHolds.delete(holdKey);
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
    // An in-flight attempt owns the file until the install path has unwound.
    if (this.deferredManualUpgradeInFlight.get(entry.key) !== entry) {
      void this.removeDeferredPackage(entry);
    }
    return true;
  }

  private async removeDeferredPackage(entry: DeferredManualUpgradeEntry): Promise<void> {
    await fs.promises.rm(entry.tempPath, { force: true }).catch(() => undefined);
  }

  private clearDeferredManualUpgradeForPlugin(pluginId: string): void {
    let removed = false;
    for (const entry of this.deferredManualUpgrades.values()) {
      if (entry.pluginId === pluginId) {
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
    if (this.deferredManualUpgrades.size === 0) return;
    const activeOwnerKey = canCaptureMarketOwner() ? marketOwnerKey(getActiveAppSession()) : null;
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
        if (this.removeDeferredManualUpgrade(entry)) {
          this.idleUpgradeCoordinator?.resolveWhere((pending) => pending.pluginId === entry.pluginId);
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
    if (isGhostBusyByRuntimeId(runtimeId)) {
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
    baseUrl = getClientEndpoint('pluginApiBaseUrl'),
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
    source: 'server' | 'custom' | 'organization-default',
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
  ): boolean {
    const held = this.automaticUpgradeConsentHolds.get(retryKey);
    if (held === undefined) return false;
    if (held.releaseKey === releaseKey && held.contentKey === contentKey) return true;
    this.automaticUpgradeConsentHolds.delete(retryKey);
    return false;
  }

  private holdAutomaticUpgradeForConsent(
    retryKey: string,
    releaseKey: string,
    contentKey: string,
  ): void {
    const held = this.automaticUpgradeConsentHolds.get(retryKey);
    if (held?.releaseKey === releaseKey && held.contentKey === contentKey) return;
    this.automaticUpgradeConsentHolds.set(retryKey, { releaseKey, contentKey });
    this.consentHoldsChangedListener?.();
  }

  /**
   * 后台更新免确认只绑当前用户的默认下发资格，不绑目录上的 defaultInstall 标记。
   * 显式卸载写下的退订取消资格；用户再次显式从市场安装／更新会清除退订、恢复资格
   * （commitDownloadedPackage），历史遗留的「已安装 + 退订」由维护对账清除。退订仍在时
   * 扩权必须停下来请用户确认。
   */
  private serverDefaultInstallUpdateConsent(
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
    plugin: VisiblePluginSummary | VisiblePluginDetail,
  ): GhostInstallConsentPolicy {
    if (plugin.defaultInstall !== true) return { mode: 'automatic' };
    try {
      if (ledger.isDefaultInstallSuppressed(defaultInstallSubject(owner), plugin.id)) {
        return { mode: 'automatic' };
      }
    } catch {
      return { mode: 'automatic' };
    }
    return { mode: 'exempt', reason: 'server-default-install' };
  }

  /** Recover an old Host's missing UI fact through the same verified package transaction.
   * A catalog manifest alone never grants pages; the bound receipt and market route
   * select the candidate, then download/inspection and the commit checks revalidate it.
   */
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
      pluginHasToolUi(ghost.manifest) && isGhostAvailableForActiveSession(plugin.ghostId) &&
      getGhostManager().readApprovedInstallOriginStrict(installedGhostPhysicalRelId(ghost)) !== 'agent-forge' &&
      this.serverDefaultInstallUpdateConsent(owner, ledger, plugin).mode === 'exempt';
  }

  /** 给仍待用户确认新权限、或已安排在任务结束后自动落位的更新打标记。 */
  private withUpdateConsentHolds(
    items: PluginMarketItem[],
    owner: ActiveAppSession,
  ): PluginMarketItem[] {
    if (this.automaticUpgradeConsentHolds.size === 0 && this.deferredManualUpgrades.size === 0) {
      return items;
    }
    return items.map((item) => {
      if (item.installState !== 'update-available') return item;
      const retryKey = this.automaticUpgradeRetryKey(
        owner,
        item.sourceType === 'server' ? 'server' : 'custom',
        item.pluginId,
      );
      const held = this.automaticUpgradeConsentHolds.get(retryKey);
      const scheduled = this.deferredManualUpgrades.get(
        this.deferredManualUpgradeKey(owner, item.pluginId),
      );
      const needsConsent = held?.releaseKey === item.releaseId;
      const isScheduled = scheduled?.releaseId === item.releaseId;
      if (!needsConsent && !isScheduled) return item;
      return carryInstallSnapshot(item, {
        ...item,
        ...(needsConsent ? { updateRequiresConsent: true as const } : {}),
        ...(isScheduled ? { updateScheduled: true as const } : {}),
      });
    });
  }

  snapshot(options: PluginMarketSnapshotOptions = {}): Promise<PluginMarketSnapshot> {
    return this.requestSnapshot(options);
  }

  /**
   * 契约 V2.10：已装集合或安装记录的变更代次——本进程的市场账本写入次数，加上 Ghost 互斥变更（安装、更新、卸载、
   * 启停、批准）完成次数。两者都在变更落盘之后才前进，只读内存。
   * 可共享的在途读取（目录、本机安装快照、只读发现快照）记下发起时的代次；之后的请求只并入同代次的在途读取，否则
   * 自己发起。于是安装、更新、卸载成功之后发出的读取，各组成部分都不早于那次变更；没有任何变更时复用不变。
   */
  private installGeneration(): string {
    let ghosts = 0;
    try {
      ghosts = (getGhostManager() as { installationRevision?: () => number }).installationRevision?.() ?? 0;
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
    const key = JSON.stringify([marketOwnerKey(owner), legacyCatalog]);
    const generation = this.installGeneration();
    const existing = this.catalogFlights.get(key);
    // 目录读取在发起时按已装集合定下要 resolve 的目标；变更之后的请求不能并入变更之前发起的那一份。
    if (existing && existing.generation === generation) return existing.promise;
    const endpoint = getClientEndpoint('pluginApiBaseUrl');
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
          // 客户端先于 plugin-server 上线时没有 defaults 接口：回到改版前的整份目录对账。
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
    this.catalogFlights.set(key, flight);
    const clear = () => { if (this.catalogFlights.get(key) === flight) this.catalogFlights.delete(key); };
    void request.then(clear, clear);
    return request;
  }

  /** Read only actual defaults and installed identities. A failed batch aborts reconciliation. */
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
      organizationAccessError = page.organizationAccessError;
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
      // A disconnected record can still belong to a physically installed pending instance.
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
          : isValidPluginNamespace(getAuthState().user?.orgSlug) ? [getAuthState().user!.orgSlug!] : [])]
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

  /** Provider discovery reads only public server metadata. Installation and local markets belong to the detail page. */
  async officialModelPlugins(cursor: unknown = null, active = () => true): Promise<OfficialModelPluginPage> {
    if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4_096))
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin catalog cursor');
    this.requireConfigured();
    const endpoint = getClientEndpoint('pluginApiBaseUrl');
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const assertCurrent = () => {
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
      if (endpoint !== getClientEndpoint('pluginApiBaseUrl')) throwIpcError('PRECONDITION_FAILED', 'Plugin endpoint changed');
    };
    assertCurrent();
    const page = await this.api.catalog({ scope: 'public', limit: 100, cursor, counts: cursor === null, filter: 'official-model-engines' }).catch(error => {
      assertCurrent();
      if (error?.statusCode === 401 || error?.statusCode === 403)
        throwIpcError('PERMISSION_DENIED', 'Plugin catalog access denied');
      if (cursor && error?.statusCode === 400 && error?.code === 'INVALID_PARAMS')
        throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin catalog cursor changed');
      throw error;
    });
    assertCurrent();
    const candidates = (page.legacyQueryPlugins ?? page.plugins).filter(plugin => plugin.scope === 'public' && plugin.publisherKind === 'official');
    const items: OfficialModelPluginPage['items'] = [];
    let incomplete = false;
    for (const plugin of candidates) {
      if (!active()) break;
      const key = JSON.stringify([endpoint, plugin.id]);
      const digest = plugin.currentRelease.sha256;
      let capability = this.officialEngineCapabilities.get(key);
      if (capability?.digest !== digest) {
        const flightKey = JSON.stringify([key, digest, owner?.dataOwnerId, getActiveAppSession().generation]);
        let read = this.officialEngineReads.get(flightKey);
        if (!read) {
          read = this.api.detail(plugin.id).finally(() => this.officialEngineReads.delete(flightKey));
          this.officialEngineReads.set(flightKey, read);
        }
        const detail = await read.catch(() => null);
        assertCurrent();
        if (!detail) {
          incomplete = true;
          continue;
        }
        if (detail.publisherKind !== 'official') continue;
        try { assertDetailMatchesSummary(plugin, detail); } catch { continue; }
        const manifest = validateNormalizedGhostManifest(detail.currentRelease.manifest);
        if (!manifest.ok) continue;
        capability = {
          digest,
          hasEngine: manifest.manifest.harnesses?.some(
            engine => engine.protocol === 'acp' && !isPureHostRoutedHarnessDecl(engine),
          ) === true,
        };
        this.officialEngineCapabilities.set(key, capability);
      }
      if (capability.hasEngine)
        items.push({ pluginId: plugin.id, ghostId: plugin.ghostId, ...deliveryNamespaceFields(plugin), name: plugin.name, description: plugin.description });
    }
    return { items, incomplete, nextCursor: page.legacyQueryPlugins ? null : page.nextCursor, officialIds: candidates.map(plugin => plugin.id),
      totalOfficial: page.filterApplied === 'official-model-engines' ? null : page.counts?.official ?? null };
  }

  /** UI and Agent queries share target-owned pagination; they never run maintenance. */
  async query(input: PluginMarketQuery = {}): Promise<PluginMarketPage> {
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
    const endpoint = getClientEndpoint('pluginApiBaseUrl');
    const assertCurrent = () => {
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
      if (getClientEndpoint('pluginApiBaseUrl') !== endpoint) throwIpcError('PRECONDITION_FAILED', 'Plugin endpoint changed');
    };
    const sort = scope === 'custom' ? undefined : input.sort;
    const signatureFor = (order?: string) => crypto.createHash('sha256').update(JSON.stringify([
      owner ? marketOwnerKey(owner) : 'guest', query, scope, !!input.excludeInstalled, ...(order ? [order] : []),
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
    // Start the independent server read before bounded local-source discovery.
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
    const matches = (item: PluginMarketItem) => `${item.name} ${item.description ?? ''} ${item.ghostId} ${item.author ?? ''}`.toLocaleLowerCase().includes(query.toLocaleLowerCase());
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
        const queryCounts: PluginMarketCounts = !owner || owner.mode !== 'cloud'
          ? { ...page.counts, all: page.counts.public + custom.length, organization: 0, personal: 0, custom: custom.length }
          : { ...page.counts, custom: custom.length, all: page.counts.all + custom.length };
        counts = queryCounts;
        if (input.excludeInstalled && owner) {
          const installedTargets = Object.values(local.installations).filter(record => record.installed && isValidPluginResourceId(record.pluginId))
            .map(record => ({ key: record.pluginId, pluginId: record.pluginId }));
          const targets = [...new Map(installedTargets.map(target => [target.key, target])).values()];
          if (targets.length > this.countDeductionMaxBatches * 100) {
            // Known limitation: bounded client-side deduction; see the budget constant above.
            // Future optimization should remove this path instead of raising the cap.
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
              }
            };
            if (page.legacyQueryPlugins) {
              // The legacy page already contains every query match across sources.
              // Reuse it only for this request; resolving each batch would reread it.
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
            if (Object.values(queryCounts).some(value => value < 0) || (queryCounts.official ?? 0) + (queryCounts.community ?? 0) > queryCounts.public)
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
      if (typeof code === 'string' && (code === 'PLUGIN_NAMESPACE_CLIENT_REQUIRED' || code === 'PLUGIN_NAMESPACE_CONFIG_REQUIRED'))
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
    return { items: this.withUpdateConsentHolds(items, owner ?? getActiveAppSession()),
      ...(!unavailableReason ? sortFields : {}),
      nextCursor: !state.serverDone || moreCustom ? Buffer.from(JSON.stringify(state)).toString('base64url') : null,
      counts, customSourceCounts: [...customCounts].map(([name, count]) => ({ name, count })),
      unavailableReason: unavailableReason ?? (!endpoint && !customSourceNames.length ? 'not-configured' : null),
      customSourceNames, unavailableCustomSourceNames: discovery.unavailableSourceNames, organizationAccessError };
  }

  async recommendations(pluginIds?: unknown, publishers: PluginRecommendationPublishers = 'official'): Promise<PluginMarketItem[]> {
    const renewalIds = Array.isArray(pluginIds) ? pluginIds : null;
    if (pluginIds !== undefined && (!renewalIds || renewalIds.length > 3 || !renewalIds.every(isValidPluginResourceId))) {
      throwIpcError('INVALID_PARAMS', 'Invalid recommendation Plugin IDs');
    }
    if (renewalIds?.length === 0) return [];
    if (!getClientEndpoint('pluginApiBaseUrl')) return [];
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const key = owner ? marketOwnerKey(owner) : getClientEndpoint('pluginApiBaseUrl');
    try {
      const plugins = renewalIds
        ? (await this.api.resolve([...new Set<string>(renewalIds)].map((pluginId, index) => ({ key: String(index), pluginId })))).results
          .flatMap(row => row.status === 'available' && isPluginRecommendationSource(row.plugin.scope, row.plugin.publisherKind, publishers) ? [row.plugin] : [])
        : (await this.api.recommendations(publishers)).plugins;
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) return [];
      if (key !== (owner ? marketOwnerKey(owner) : getClientEndpoint('pluginApiBaseUrl'))) return [];
      const local = owner ? await this.readLocalInstallSnapshot(owner) : EMPTY_LOCAL_INSTALL_SNAPSHOT;
      if (owner) requireSameMarketOwner(owner);
      else if (canCaptureMarketOwner() || isAppSessionBoundaryPending()) return [];
      if (key !== (owner ? marketOwnerKey(owner) : getClientEndpoint('pluginApiBaseUrl'))) return [];
      return plugins.map(plugin => this.toItem(plugin, local));
    } catch (error) {
      if (renewalIds) throw error;
      return [];
    }
  }

  /**
   * 本机安装记录里确认来自官方市场、且与磁盘上的包对得上的插件。只读本机，不访问服务端；
   * 供迁移助理在官方目录这次没读到时判断来源，不能代替目录可见性。
   */
  async installedServerMarketRecords(): Promise<Array<{ pluginId: string; ghostId: string; namespace?: string | null }>> {
    const owner = captureMarketOwner();
    const local = await this.readLocalInstallSnapshot(owner);
    requireSameMarketOwner(owner);
    return Object.values(local.installations).flatMap((record) => {
      if (!record.installed || (record.source !== 'market' && record.source !== 'legacy-adopted')
        || !isValidPluginResourceId(record.pluginId)) return [];
      // Report the instance that actually passed verification, so a same-id copy
      // (for example a `local` development install) never inherits this record.
      const verified = (local.ghostsById.get(record.ghostId) ?? []).find((ghost) =>
        ghost.namespace !== 'local'
        && (record.namespace === undefined || ghost.namespace === undefined || ghost.namespace === record.namespace)
        && serverRecordMatchesInstalledGhost(record.pluginId, ghost, record, snapshotManifestIdentity(local, ghost)));
      if (!verified) return [];
      const namespace = verified.namespace !== undefined ? verified.namespace : record.namespace;
      return [{ pluginId: record.pluginId, ghostId: record.ghostId, ...(namespace !== undefined ? { namespace } : {}) }];
    });
  }

  private sceneScope(owner: ActiveAppSession): string {
    const user = getAuthState().user;
    return JSON.stringify([marketOwnerKey(owner), app.getVersion(), user?.id, user?.orgId, user?.orgSlug, user?.membershipRole]);
  }

  private syncSceneBatchScope(key: string): void {
    if (this.sceneBatchScope === key) return;
    this.sceneBatches.clear();
    this.sceneBatchScope = key;
  }

  private loadSceneIndex(key: string, assertCurrent: () => void): Promise<PluginSceneIndexEntry[]> {
    const previous = this.sceneIndexRead;
    if (previous?.key === key && previous.expiresAt > Date.now()) return previous.promise;
    const read = { key, expiresAt: Infinity, promise: this.api.sceneIndex(assertCurrent) };
    this.sceneIndexRead = read;
    void read.promise.then(() => { read.expiresAt = Date.now() + 30_000; }, () => {
      if (this.sceneIndexRead === read) this.sceneIndexRead = undefined;
    });
    return read.promise;
  }

  async recommendPluginsForTask(taskId: string, messageClientId: string, signals: PluginSceneSignals,
    assertCurrentTask: () => void): Promise<TaskPluginRecommendationBatch | null> {
    if (!canCaptureMarketOwner() || !getClientEndpoint('pluginApiBaseUrl')) return null;
    const owner = captureMarketOwner();
    const key = this.sceneScope(owner);
    const installedGeneration = this.installGeneration();
    const assertSceneScope = () => {
      requireSameMarketOwner(owner);
      if (this.sceneScope(owner) !== key) throwIpcError('PRECONDITION_FAILED', 'Plugin scene scope changed');
    };
    const assertCurrent = () => {
      assertSceneScope();
      assertCurrentTask();
      if (this.installGeneration() !== installedGeneration) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation state changed');
      }
    };
    assertCurrent();
    const ghosts = await this.localRefreshContext(owner).installed.list();
    assertCurrent();
    const openerPrefs = signals.fileNames.length ? readPluginFileOpenerPreferences() : {};
    const installed = ghosts.map(ghost => ({
      pluginId: null,
      enabled: ghost.enabled && ghost.approval.state === 'approved',
      extensions: ghost.manifest.node !== undefined && openerPrefs[installedGhostStoragePart(ghost)] !== false
        ? ghost.approvedFileOpenerExtensions ?? [] : [],
      hostnames: readGhostLinkHosts(ghost.manifest),
    }));
    const matches = await findPluginSceneRecommendations(signals, installed, hiddenSceneRecommendationIds(taskId), async () => {
      const rows = await this.loadSceneIndex(key, assertSceneScope);
      assertCurrent();
      return rows.filter(row => (owner.mode === 'cloud' || row.scope === 'public') &&
        !installedGhostMatchingMarketPlugin(row, ghosts)).map(row => ({
          ...row, extensions: row.fileExtensions ?? [], hostnames: row.linkHosts ?? [],
        }));
    });
    assertCurrent();
    const items = await claimSceneRecommendations(taskId, matches, assertCurrent);
    if (!items.length) return null;
    assertCurrent();
    this.syncSceneBatchScope(key);
    const batch = { taskId, messageClientId, items };
    this.sceneBatches.delete(taskId);
    this.sceneBatches.set(taskId, batch);
    if (this.sceneBatches.size > 128) {
      const oldest = this.sceneBatches.keys().next().value;
      if (oldest !== undefined) this.sceneBatches.delete(oldest);
    }
    return batch;
  }

  taskPluginRecommendations(taskId: string): TaskPluginRecommendationBatch | null {
    if (!canCaptureMarketOwner()) return null;
    const key = this.sceneScope(captureMarketOwner());
    this.syncSceneBatchScope(key);
    return this.sceneBatches.get(taskId) ?? null;
  }

  async muteTaskPluginRecommendation(taskId: string, pluginId: string, assertController?: () => void): Promise<string[]> {
    const owner = captureMarketOwner();
    const key = this.sceneScope(owner);
    if (!this.taskPluginRecommendations(taskId)?.items.some(item => item.pluginId === pluginId)) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin recommendation expired');
    }
    await muteSceneRecommendation(pluginId, () => {
      assertController?.();
      requireSameMarketOwner(owner);
    });
    requireSameMarketOwner(owner);
    if (this.sceneScope(owner) !== key) return [];
    const affectedTasks: string[] = [];
    for (const [id, batch] of this.sceneBatches) {
      if (batch.items.some(item => item.pluginId === pluginId)) {
        this.sceneBatches.set(id, { ...batch, items: batch.items.filter(item => item.pluginId !== pluginId) });
        affectedTasks.push(id);
      }
    }
    return affectedTasks;
  }

  async lookup(ghostIds: string[]): Promise<PluginMarketSnapshot> {
    if (!Array.isArray(ghostIds) || ghostIds.length > 100 || ghostIds.some(id => !isValidGhostId(id)))
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin identities');
    const owner = canCaptureMarketOwner() ? captureMarketOwner() : null;
    const check = () => { if (owner) requireSameMarketOwner(owner); else if (canCaptureMarketOwner()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed'); };
    const namespaces: Array<string | null> = [null];
    let nextTargetKey = 0;
    const orgSlug = getAuthState().user?.orgSlug;
    if (owner?.mode === 'cloud' && isValidPluginNamespace(orgSlug)) namespaces.push(orgSlug);
    const targets = [...new Set(ghostIds)].flatMap(ghostId => namespaces.map(namespace => ({
      key: String(nextTargetKey++), ghostId, namespace,
    })));
    const local = owner ? await this.readLocalInstallSnapshot(owner) : EMPTY_LOCAL_INSTALL_SNAPSHOT;
    check();
    const items: PluginMarketItem[] = [];
    let organizationAccessError: string | null = null;
    let unavailableReason: string | null = null;
    if (getClientEndpoint('pluginApiBaseUrl')) {
      try {
      for (let offset = 0; offset < targets.length;) {
        const batch = targets.slice(offset, offset + 100);
        const response = await this.api.resolve(batch);
        offset += batch.length;
        check();
        organizationAccessError = organizationAccessErrorCode(response.organizationAccessError);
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
    return { items, unavailableReason, organizationAccessError, customSourceNames, unavailableCustomSourceNames: custom.unavailableSourceNames };
  }

  /** Focus checks remote changes without scanning installations when unchanged.
   * Startup, resume and periodic full passes still independently recheck disk. */
  async refreshCatalogForForeground(): Promise<'completed' | 'failed'> {
    const owner = captureMarketOwner();
    const endpoint = getClientEndpoint('pluginApiBaseUrl');
    if (!endpoint) return 'completed';
    const key = marketOwnerKey(owner);
    let catalog: MarketCatalog;
    try {
      catalog = await this.loadCatalog(owner, false, undefined, true);
    } catch (error) {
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
    if (marketOwnerKey(owner) !== key) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    const fingerprint = catalogReconciliationFingerprint(catalog);
    const inFlight = this.snapshotFlights.get(JSON.stringify([key, false, false]));
    if (inFlight) {
      await inFlight.promise;
      requireSameMarketOwner(owner);
      if (marketOwnerKey(owner) !== key) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    }
    if (this.lastMaintenanceCatalog?.owner === key && this.lastMaintenanceCatalog.fingerprint === fingerprint) return 'completed';
    let outcome: 'completed' | 'failed' = 'completed';
    await this.requestSnapshot({ trigger: 'foreground', onDefaultReconciliationOutcome: (value) => { outcome = value; } }, catalog);
    return outcome;
  }

  private requestSnapshot(options: PluginMarketSnapshotOptions, catalog?: MarketCatalog): Promise<PluginMarketSnapshot> {
    // Only an actual subscriber replaces the long-lived notification sink.
    // Background callers and in-flight aggregation must not erase Renderer notifications.
    if (options.onConsentHoldsChanged) this.consentHoldsChangedListener = options.onConsentHoldsChanged;
    const owner = getActiveAppSession();
    const ownerKey = marketOwnerKey(owner);
    const key = JSON.stringify([ownerKey, !!options.discoveryOnly, !!options.deferReconciliation,
      ...(options.legacyCatalog ? [true] : []), ...(options.customSourcesOnly ? ['custom-only'] : [])]);
    const generation = this.installGeneration();
    const existing = this.snapshotFlights.get(key);
    // 只读的发现快照只并入同代次的在途读取；带对账的快照照旧合并（保持对账的串行与执行顺序）。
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
      if (marketOwnerKey(owner) !== ownerKey) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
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
    this.snapshotFlights.set(key, flight);
    void flight.promise.catch(clear);
    return flight.promise;
  }

  private async buildSnapshot(options: PluginMarketSnapshotOptions, prefetchedCatalog?: MarketCatalog, onDeferredStarted?: () => void): Promise<PluginMarketSnapshot> {
    // 自定义市场项完全来自本地数据，不依赖服务端与登录态；服务端不可用时
    // 仍然返回，unavailableReason 只表达服务端部分的不可用。
    //
    // 自定义发现与服务端目录/账本必须在同一 owner 作用域内：先捕获 owner,
    // store/cloneRoot 绑定到它,跨 await 后用 generation 校验会话未切换,
    // 避免账号 A 的插件数据在切换窗口期被返回给账号 B 的 Renderer。
    let owner: ActiveAppSession;
    try {
      owner = captureMarketOwner();
    } catch {
      // 切号窗口仍 fail-closed。未登录可以浏览公开目录，但不读自定义来源
      // 或本机账本，避免把上一账号的插件数据交给当前 Renderer。
      if (isAppSessionBoundaryPending()) {
        return {
          items: [],
          unavailableReason: 'session-switching',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      if (!getClientEndpoint('pluginApiBaseUrl')) {
        return {
          items: [],
          unavailableReason: 'not-configured',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      return this.snapshotPublicCatalogWithoutOwner();
    }
    const refresh: PluginMarketRefreshContext = {
      installed: createMarketBackgroundRefresh(),
    };
    const iconProjectionGeneration = this.nextCustomIconProjectionGeneration();
    const customSourceNames = this.customSourceNamesSafe(owner);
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
      // A custom-only pass follows an official pass; it must not resume namespace work offline.
      if (!options.discoveryOnly && !options.customSourcesOnly) {
        getGhostManager().resumePendingResidentsOffline?.(local.ghosts);
      }
      const snapshot: PluginMarketSnapshot = {
        items: this.withUpdateConsentHolds(
          this.projectCustomItems(customDiscovery.entries, local),
          owner,
        ),
        unavailableReason,
        customSourceNames,
        unavailableCustomSourceNames: customDiscovery.unavailableSourceNames,
      };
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
    const endpointConfigured = !!getClientEndpoint('pluginApiBaseUrl');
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
    const catalogOwnerKey = marketOwnerKey(owner);
    const catalogServerRoot = getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
    try {
      // 官方目录与自定义发现并行；单个本地/网络盘来源卡顿不会串行拖住官方请求。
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
      // 本函数捕获 owner 后的每个 return 出口都必须先过 generation 校验:
      // listAll 失败(常因切号)时,不能把按旧账号发现的自定义项返回给当前会话。
      customDiscovery = await customDiscoveryPromise;
      return customOnlySnapshot(
        customDiscovery,
        error instanceof Error ? error.message : String(error),
      );
    }

    requireSameMarketOwner(owner);
    if (marketOwnerKey(owner) !== catalogOwnerKey) throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    const ledger = this.ledgerForOwner(owner);
    let namespaceReconciliationFailed = false;
    if (!options.discoveryOnly) {
      // Local failures are retried by startup/recovery and periodic maintenance,
      // not on every subsequent focus of an unchanged remote catalog.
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
      ledger.backfillMissingNamespacesFromCatalog(plugins);
      try {
        await getGhostManager().reconcilePendingRootNamespaces?.(true, refresh.installed);
      } catch (error) {
        namespaceReconciliationFailed = true;
        log.warn('namespace migration market reconcile failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await yieldMarketReconciliation(owner);
      // Only an exact delivered release proves a legacy installation's reporting endpoint.
      if (catalogServerRoot === getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '')) {
        let rebound = false;
        try {
          await this.withCapturedLedgerMutation(ledger, () => {
            requireSameMarketOwner(owner);
            const installations = ledger.read().installations;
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
        if (rebound) await refreshPluginUsageBindings(true);
      }
      await yieldMarketReconciliation(owner);
      await this.backfillOfficialCindyGithubTrust(ledger, owner, refresh);
      await yieldMarketReconciliation(owner);
      // A snapshot is passive discovery: an empty runtime list can be caused by
      // startup, an owner transition, or a transient filesystem view. Only an
      // explicit uninstall may turn that absence into installed=false/opt-out.
      await this.applyServerRemovals(removals, owner, ledger);
    }
    // Explicit uninstall completion is allowed to finish its physical removal
    // before its ledger write. Wait for queued ledger mutations before deciding
    // whether a default plugin should be installed again.
    await this.ledgerMutation;
    const upgradeTrigger: PluginIdleUpgradeTrigger = options.trigger ?? 'background';
    const reconcileMarketInstallations = async (): Promise<'completed' | 'failed'> => {
      // 自定义来源只影响自己的目录发现；暂时不可读的来源不能阻塞官方默认安装。
      // 已经落地的同 id 插件仍由 applyDefaultInstalls → installDetail 的本地事实检查保护。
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
    );
    // 聚合完成、返回 Renderer 前最后校验:账号在任一 await 间隙漂移则拒绝,
    // 不把按旧账号解析的自定义项/账本状态发给当前会话。
    requireSameMarketOwner(owner);
    const snapshot = {
      items,
      unavailableReason: null,
      customSourceNames,
      unavailableCustomSourceNames: customDiscovery.unavailableSourceNames,
      organizationAccessError,
    };
    if (!options.discoveryOnly && options.deferReconciliation) {
      onDeferredStarted?.();
      // 目录展示不等待默认插件下载；对账仍复用原有串行锁和 owner 校验。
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

  /** 未登录只浏览公开目录：不读自定义来源、不跑默认安装、不投影本机已装态。 */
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
      return await this.api.detail(pluginId, ...detailRequestArgs(includeReadme, includeUpdates, usage));
    } catch (error) {
      if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404) {
        throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
      }
      throw error;
    }
  }

  /** 未登录只读公开插件详情；安装仍必须走 owner 门禁。 */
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
    // Plugin Server resolves canonical/historical IDs into the active regional view.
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
    // The API parser already normalizes setup references to { kind, key }.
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

  /** 按当前 owner 消费一次清理汇总，避免组织插件名跨账号泄露。 */
  consumeRemovalNotice(): PluginRemovalUserNotice | null {
    const key = removalNoticeKey(captureMarketOwner());
    const notice = this.pendingRemovalNotices.get(key) ?? null;
    if (notice) this.pendingRemovalNotices.delete(key);
    return notice;
  }

  hasPendingRemovalNotice(): boolean {
    if (this.pendingRemovalNotices.size === 0) return false;
    try {
      return this.pendingRemovalNotices.has(removalNoticeKey(captureMarketOwner()));
    } catch {
      return false;
    }
  }

  /**
   * `includeReadme` 只给详情页用：官方市场随详情响应带回（不额外请求），自定义市场
   * 从本地副本读取。其余调用方（名称查询、迁移等）不读介绍。
   */
  async detail(
    pluginId: string,
    options?: { includeReadme?: boolean; includeUpdates?: boolean; usage?: 'none' | 'week' },
  ): Promise<PluginMarketDetail> {
    const includeReadme = options?.includeReadme === true;
    const includeUpdates = options?.includeUpdates === true;
    const usage = options?.usage ?? 'week';
    // 自定义市场插件走本地发现，不要求服务端可用，也不受 CUID 形状约束。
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
      // 本地(免账号)模式只对 public 插件暴露详情;目录 summary 也是 detail 身份
      // 绑定的依据。编号解析归服务端，返回的区域投影仍须与目录身份及发布完全一致。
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
    const serverRoot = getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
    const assertCurrent = () => {
      requireSameMarketOwner(owner);
      if (getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '') !== serverRoot ||
          (target && (target.serverRoot !== serverRoot || target.ownerKey !== this.reviewOwnerKey(owner)))) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin review target changed');
      }
    };
    assertCurrent();
    return { serverRoot, token: owner.mode === 'cloud' ? getAccessToken() : null, assertCurrent };
  }

  /** Resolve only on demand. An instance may never be joined to a market by its bare name. */
  async reviewTarget(request: PluginReviewTargetRequest): Promise<PluginReviewTarget> {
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

  async reviews(target: PluginReviewTarget, cursor: string | null = null) {
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (!isValidPluginResourceId(target.pluginId) || (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4096))) throwIpcError('INVALID_PARAMS', 'Invalid reviews request');
      return this.api.reviews(target.pluginId, cursor, context);
    });
  }

  async myReview(target: PluginReviewTarget) {
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      return this.api.myReview(target.pluginId, context);
    });
  }

  async putMyReview(target: PluginReviewTarget, input: { anonymous: boolean; stars: PluginReviewStars; text: string }) {
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      // Validate before reading installations; caller-supplied version/author are never used.
      let draft: import('@cindy/plugin-protocol').PutMyPluginReview;
      try { draft = parsePutMyPluginReview({ anonymous: input.anonymous, stars: input.stars, text: input.text, installedVersion: 'pending' }); }
      catch { throwIpcError('INVALID_PARAMS', 'Invalid Plugin review'); }
      const listed = await this.resolveSummary(target.pluginId);
      context.assertCurrent();
      const plugin = visiblePluginsForOwner(owner, listed.plugins).find(candidate => candidate.id === target.pluginId);
      if (!plugin) throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
      // Fresh facts at the write boundary; disabled and older installed versions remain eligible.
      const local = await this.readLocalInstallSnapshot(owner, true);
      context.assertCurrent();
      const binding = this.serverMarketBinding(plugin, local);
      if (!binding.matchesUpdateRoute || !binding.ghost || !binding.record?.installed ||
          (binding.record.serverRoot && binding.record.serverRoot !== context.serverRoot)) {
        throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
      }
      // The catalog preflight may have renewed the token for this owner.
      const writeContext = this.reviewContext(owner, target);
      return this.api.putMyReview(target.pluginId, { anonymous: draft.anonymous, stars: draft.stars, text: draft.text,
        installedVersion: binding.ghost.manifest.version,
        ...(binding.record.version === binding.ghost.manifest.version ? { installedReleaseId: binding.record.releaseId } : {}) }, writeContext);
    });
  }

  async deleteMyReview(target: PluginReviewTarget): Promise<void> {
    return this.runForOwner(async owner => {
      const context = this.reviewContext(owner, target);
      if (owner.mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to withdraw a review');
      if (!isValidPluginResourceId(target.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      // Withdrawal depends on ownership, including after uninstall or delisting.
      await this.api.deleteMyReview(target.pluginId, context);
    });
  }

  /** Read the server's author-authorized aggregate, independent of catalog visibility. */
  async authorUsage(pluginId: string) {
    if (!isValidPluginResourceId(pluginId) || !canCaptureMarketOwner()) return null;
    return this.runForOwner(async owner => {
      if (owner.mode !== 'cloud') return null;
      const userId = getCurrentUserId();
      const token = getAccessToken();
      const realm = getActiveAuthRealm();
      const serverRoot = getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
      if (!userId || userId !== owner.dataOwnerId || !token || !serverRoot) return null;
      return this.api.authorUsage(pluginId, {
        token, serverRoot, ownerScope: JSON.stringify([realm, owner.dataOwnerId, owner.generation]),
        assertCurrent: () => {
          requireSameMarketOwner(owner);
          if (getCurrentUserId() !== userId || getActiveAuthRealm() !== realm ||
              getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '') !== serverRoot)
            throwIpcError('PRECONDITION_FAILED', 'Plugin usage scope changed');
        },
      });
    });
  }

  /**
   * 批量按需读取自定义市场图标。一次调用只捕获一个 owner，并按市场分组，保证
   * 同一来源至多发现一次；路径与字节始终留在 Main，Renderer 只得到 data URL。
   */
  async localIcons(
    requests: readonly PluginMarketLocalIconRequest[],
  ): Promise<PluginMarketLocalIconResult[]> {
    return this.runForOwner(async (owner) => {
      const manager = this.sourceManagerForOwner(owner);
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
                // 该 key 来自此前成功的快照；二次发现失败时无法可靠区分清单被删
                // 与 exists/stat 的暂时不可访问。只有来源配置已移除的 NOT_FOUND 才在
                // 外层 catch 固化为 missing，其余发现失败都交给 Renderer 重试。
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
                const read = await readBoundedFileNoFollowWithStat(iconPath, GHOST_ICON_MAX_BYTES, {
                  containWithin: plugin.dir,
                  nonBlocking: true,
                  rejectHardLinks: true,
                  verifyContentStability: true,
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

  async install(
    pluginId: string,
    options: PluginMarketInstallOptions,
    context: PluginMarketInstallContext,
  ): Promise<PluginMarketInstallResult> {
    if (!context.onProgress) {
      const result = await this.installReviewed(pluginId, options, context);
      if (!result.deferred) this.clearDeferredManualUpgradeForPlugin(pluginId);
      this.idleUpgradeCoordinator?.resolveWhere((entry) => entry.pluginId === pluginId);
      return result;
    }
    const progress = createPluginInstallProgress(pluginId, context.onProgress);
    try {
      const result = await this.installReviewed(
        pluginId,
        options,
        { ...context, consent: { ...context.consent, prompt: progress.consentPrompt(context.consent.prompt) } },
        progress,
      );
      if (!result.deferred) this.clearDeferredManualUpgradeForPlugin(pluginId);
      this.idleUpgradeCoordinator?.resolveWhere((entry) => entry.pluginId === pluginId);
      progress.settle('completed');
      return result;
    } catch (error) {
      // Declining the confirmation is the user's choice, not a failed update.
      progress.settle(isIpcError(error) && error.code === 'MUTATION_CANCELLED' ? 'cancelled' : 'failed');
      throw error;
    }
  }

  private async installReviewed(
    pluginId: string,
    options: PluginMarketInstallOptions,
    context: PluginMarketInstallContext,
    progress?: PluginInstallProgress,
  ): Promise<PluginMarketInstallResult> {
    const { assertCurrent, assertScope = assertCurrent } = context;
    assertCurrent?.();
    // 只有远程管理发起时才异步算证据；本机路径不能在捕获 owner 之前多出一次 await。远程路径的 assertCurrent 会在
    // 这之后立即复核 owner 与控制端。
    const operationEvidence = context.remoteOperation
      ? await this.remoteOperationEvidence(context.remoteOperation)
      : null;
    if (context.remoteOperation) assertCurrent?.();
    const customRef = parseCustomMarketPluginId(pluginId);
    if (customRef) {
      return this.finishRemoteOperation(operationEvidence, await this.customInstall(
        customRef,
        options,
        {
          mode: 'prompt',
          prompt: context.consent.prompt,
          initiator: context.consent.initiator,
          origin: 'custom-market',
          originLabel: customRef.marketName,
        },
        captureMarketOwner(),
        assertCurrent,
        assertScope,
        progress,
        operationEvidence,
      ));
    }
    if (!isValidPluginResourceId(pluginId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    }
    this.requireConfigured();
    const owner = captureMarketOwner();
    const ledger = this.ledgerForOwner(owner);
    requireSameMarketOwner(owner);
    // 确认必须在 per-plugin mutation 之外求得：用户可能几分钟不点，不能卡住同插件的
    // 更新或卸载。落位前再取锁，并用即将落位的真实包复核。
    // 安装必须先经目录可见性闸:本地(免账号)模式只允许 public 插件,未通过
    // 可见性的条目在调用 detail 之前就要拒掉,不能把组织私有插件的详情拉下来。
    // 目录 summary 也是 detail 身份绑定的依据:detail 自报的 id/ghostId/scope/
    // 发布必须与用户确认时看到的那份 summary 一致,否则 A 的确认会被导向 B 的内容。
    const listed = await this.resolveSummary(pluginId);
    requireSameMarketOwner(owner);
    this.rememberCurrentOrganization(listed.currentOrganization);
    const catalog = visiblePluginsForOwner(owner, listed.plugins);
    const selected = catalog.find((candidate) => candidate.id === pluginId);
    if (!selected) throwListedPluginUnavailable(listed.organizationAccessError);
    if (!isGhostAvailableForActiveSession(selected.ghostId)) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account');
    }
    const plugin = await this.api.detail(pluginId);
    requireSameMarketOwner(owner);
    // 详情响应必须与请求的 pluginId 绑定:server 换身份会让用户审阅到别的插件。
    assertDetailMatchesSummary(selected, plugin);
    requirePluginVisibleForOwner(owner, plugin);
    if (plugin.currentRelease.id !== options.expectedReleaseId) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
    }
    const local = this.localInstallSnapshot(ledger, undefined, plugin.ghostId);
    const target = organizationDeliveryTarget(plugin, local, owner);
    const existing = snapshotGhost(local, target);
    return this.finishRemoteOperation(operationEvidence, await this.installDetail(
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
        installSource: context.installSource ?? options.installSource ??
          (context.remoteOperation ? 'remote_management' : 'unknown'),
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
  }

  /**
   * 契约 V2.10：远程操作的安装已成功收尾（此后回执只会是 succeeded），把提交回调记下的证据补进它写下的那条记录。
   * 记录在此期间被任何写入改过、或已带证据，就放弃（读成 'unattributed'，安全方向）。这里的任何失败都只记日志：
   * 包已落位、安装已成功，不能因为补证据失败把回执改成 failed。进程在落位后、补证据前退出时同样没有证据。
   */
  private async finishRemoteOperation<T>(evidence: RemoteOperationEvidence | null, result: T): Promise<T> {
    const placed = evidence?.placed;
    if (!placed) return result;
    try {
      const attached = await this.withCapturedLedgerMutation(placed.ledger,
        () => placed.ledger.attachRemoteOperationBinding(placed.record, placed.binding));
      // 补写是一次账本写入，安装代次随之前进：之后的读取不会并入补写之前开始的在途读取（见 installGeneration）。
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

  async uninstall(pluginId: string, confirmed?: ConfirmedGhostUninstall): Promise<{ ok: true }> {
    // 自定义市场插件的卸载走同一账本路径，仅跳过服务端 CUID 形状校验。
    if (!parseCustomMarketPluginId(pluginId) && !isValidPluginResourceId(pluginId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    }
    const owner = captureMarketOwner();
    const ledger = this.ledgerForOwner(owner);
    return this.withMutation(pluginId, async () => {
      requireSameMarketOwner(owner);
      if (confirmed) assertConfirmedGhostUninstallOwner(confirmed);
      const data = ledger.read();
      const record = Object.values(data.installations).find(
        (candidate) => candidate.pluginId === pluginId && candidate.installed,
      );
      if (!record) {
        throwIpcError('NOT_FOUND', 'The market Plugin is not installed');
      }
      const installSubject = defaultInstallSubject(owner);
      requireSameMarketOwner(owner);
      const installed = installedGhostMatchingMarketPluginNow(record);
      // Instance missing: only close this ledger row. A bare ghostId fallback
      // would uninstall a coexisting public sibling.
      if (installed) {
        await uninstallGhostAndCleanup(installedGhostPhysicalRelId(installed), {
          skipMarketLedger: true,
          ...(confirmed ? { confirmed } : {}),
        });
      } else if (confirmed) {
        throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
      }
      // The package removal is already complete at this point. The session may
      // have changed while the runtime was stopping, so ledger reconciliation
      // must not turn a successful uninstall into an IPC failure. The ledger
      // instance is bound to the original owner's path, and the write is
      // serialized separately from the active-session check.
      try {
        await this.withCapturedLedgerMutation(ledger, () => {
          ledger.markRemovedRecord(record, installSubject);
        });
      } catch (error) {
        log.warn('market uninstall ledger reconciliation deferred', {
          ghostId: record.ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.clearDeferredManualUpgradeForPlugin(pluginId);
      this.idleUpgradeCoordinator?.resolveWhere((entry) => entry.pluginId === pluginId);
      return { ok: true };
    });
  }

  /**
   * Captures the active owner and ledger before a local-page uninstall starts.
   * The returned completion records opt-out only after the package was removed.
   */
  prepareLocalUninstallTracking(target: string | InstalledGhost): (() => Promise<void>) | null {
    let owner: ActiveAppSession;
    try {
      owner = captureMarketOwner();
    } catch {
      return null;
    }
    const ledger = this.ledgerForOwner(owner);
    const ghost = typeof target === 'string'
      ? findInstalledGhostByInstanceId(listMarketInstallations(), target)
      : target;
    if (!ghost) return null;
    const record = ledger.installationForLocalUninstall({
      ghostId: ghost.manifest.id,
      ...deliveryNamespaceFields(ghost),
    });
    if (!record) return null;
    const identity = readInstalledMarketManifestIdentity(ghost.dir);
    if (!identity || !verifyInstalledMarketManifest(record, identity, {
      allowLegacyRecordWithoutDigest: true,
    })) return null;
    const installSubject = defaultInstallSubject(owner);
    return async () => {
      await this.withCapturedLedgerMutation(ledger, () => {
        ledger.markRemovedRecordIfUnchanged(record, installSubject);
      });
      this.clearDeferredManualUpgradeForPlugin(record.pluginId);
      this.idleUpgradeCoordinator?.resolveWhere((entry) => entry.pluginId === record.pluginId);
    };
  }

  /* ---------------------------------------------------------------------- */
  /* 自定义市场源（Git / 本地文件夹）                                         */
  /* ---------------------------------------------------------------------- */

  async listSources(): Promise<MarketSourceSummary[]> {
    return this.runForOwner((owner) => this.sourceManagerForOwner(owner).listSources());
  }

  async addSource(input: {
    source: string;
    ref?: string;
    sparsePaths?: string[];
  }): Promise<MarketSourceSummary> {
    // 源管理操作全局串行：添加期间发现的市场名必须唯一，并行添加会互相覆盖。
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        return this.sourceManagerForOwner(owner).addSource(input);
      }),
    );
  }

  /**
   * 经 Main 侧原生目录选择器添加本地市场来源。
   *
   * 本地目录的授权必须来自**用户在原生对话框里的选择**,而不是 Renderer 传来的
   * 绝对路径——Renderer 被 XSS 控制时,任何"它自己报的路径"都不构成用户授权
   * (electron-security 规则:不把 Renderer 路径当授权)。`defaultPath` 只是原生
   * 框的初始定位提示,不参与授权判定;用户在框里选中哪个目录,授权就是哪个。
   */
  async addLocalSourceFromPicker(
    defaultPath?: string,
  ): Promise<{ canceled: true } | { canceled: false; summary: MarketSourceSummary }> {
    // owner 在**打开选择器之前**捕获:原生框可以开着很久,期间切号的话,
    // 选完再捕获会把账户 A 发起的选择持久化进账户 B 的 store。返回后先校验
    // 同一代际,漂移即拒,再让 addSource 在同一 owner 下落盘。
    const owner = captureMarketOwner();
    const picked = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      ...(defaultPath ? { defaultPath } : {}),
    });
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return { canceled: true };
    requireSameMarketOwner(owner);
    return { canceled: false, summary: await this.addSource({ source: dir }) };
  }

  async removeSource(name: string): Promise<{ ok: true }> {
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
        const config = store.get(name);
        const result = await this.sourceManagerForOwner(owner).removeSource(name);
        if (config) this.customGitRefreshRetries.delete(this.customGitRefreshRetryKey(owner, config));
        return result;
      }),
    );
  }

  async refreshSource(name: string): Promise<MarketSourceSummary> {
    return this.runForOwner((owner) =>
      this.withMutation(SOURCE_MUTATION_KEY, async () => {
        requireSameMarketOwner(owner);
        const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
        const config = store.get(name);
        const result = await this.sourceManagerForOwner(owner).refreshSource(name);
        // A successful explicit retry starts a fresh normal refresh interval.
        if (config) this.customGitRefreshRetries.delete(this.customGitRefreshRetryKey(owner, config));
        return result;
      }),
    );
  }

  private customGitRefreshRetryKey(owner: ActiveAppSession, config: MarketSourceConfig): string {
    return JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation,
      config.name, config.addedAt, marketSourceKey(config.source)]);
  }

  /** Background-only network refresh; ordinary snapshots keep reading the existing cache. */
  async refreshCustomGitSourcesForBackground(
    options: PluginMarketSnapshotOptions = {},
  ): Promise<PluginMarketSnapshot | null> {
    const owner = captureMarketOwner();
    const store = this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'));
    const configs = store.list().filter(config => config.source.type === 'git');
    // Retain only this owner's current source incarnations. Repeated switches or
    // replacements cannot accumulate unreachable entries in this process singleton.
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
        // A manual refresh/removal may have won while we waited for the source lock.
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
          // Do not log Git URLs, stderr or credentials. The old cache remains usable.
          log.warn('custom marketplace background refresh failed', {
            code: isIpcError(error) ? error.code : 'INTERNAL', failures, retryAfter,
          });
        }
      });
    }
    requireSameMarketOwner(owner);
    // Reconcile the newly discovered versions through the existing install policy.
    // The caller's cycle already reconciled the official catalog; do not request it again.
    return refreshed ? this.snapshot({ ...options, customSourcesOnly: true }) : null;
  }

  async gitPreflight(): Promise<GitPreflightResult> {
    return checkGitPreflight();
  }

  /** 自定义市场插件详情：本地发现现查，不要求服务端市场可用。 */
  private async customDetail(
    ref: {
      marketName: string;
      ghostId: string;
    },
    includeReadme = false,
  ): Promise<PluginMarketDetail> {
    return this.runForOwner(async (owner) => {
      const iconProjectionGeneration = this.customIconProjectionGeneration;
      const manager = this.sourceManagerForOwner(owner);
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
          // 在发现租约内读完：plugin.dir 是 Git 源的缓存版本目录，租约外可能被清理。
          ...(includeReadme
            ? {
                readme: plugin.manifest.readme
                  ? await readGhostReadmeFromDir(plugin.dir, plugin.manifest, getResolvedMainLocale())
                  : null,
              }
            : {}),
        });
      });
    });
  }

  /**
   * 自定义市场插件安装/更新。与服务端 installDetail 同一组防线：
   * release 一致性（重发现后比对 expectedReleaseId）、冲突先装先得、
   * 市场 Manifest 能力上限；打包与装入复用 installOrUpdateMarketGhostPackage。
   *
   * 打包在 `withDiscoveredSource` 租约内执行:`plugin.dir` 指向 Git 源的缓存版本
   * 目录,打包要逐文件读它。租约必须一直持到打包结束,否则并发刷新的清理能在
   * 打包途中删掉该目录。确认等待在租约外进行；落位再取 mutation，并保留提交时的来源复核。
   */
  private async customInstall(
    ref: { marketName: string; ghostId: string },
    options: PluginMarketInstallOptions & { automaticTrigger?: PluginIdleUpgradeTrigger },
    /** 显式安装走 prompt；后台更新走 automatic(需要确认就放弃本轮)。 */
    consent: GhostInstallConsentPolicy,
    owner = captureMarketOwner(),
    assertCurrent?: () => void,
    assertScope = assertCurrent,
    progress?: PluginInstallProgress,
    /** 远程管理发起时的操作证据（契约 V2.9）；其它路径不传，落位后的记录里就没有。 */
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
    // 打包必须持有来源租约（目录字节）；确认等待不能占用 cache-path 租约或
    // per-plugin mutation。用户未回答时，来源移除/刷新清理与同插件卸载都不能排队。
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
        const existing = installedGhostMatchingMarketPluginNow(plugin);
        if (automatic && isPluginDowngrade(plugin.version, existing)) {
          throwIpcError('PRECONDITION_FAILED', 'Automatic Plugin downgrade is not allowed');
        }
        const sourceKey = marketSourceKey(discovered.config.source);
        const currentRecord = ledger.installationForPlugin(plugin);
        // 选择时刻的已装 Manifest 身份：打包窗口内不能换掉当前包。raw 字段
        // 存在时只认原始字节；旧记录由集中 legacy adapter 兼容核对。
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
        // 同一路由（同一配置）下实际来源是否已变或存在来源证明回执错配：已装实例的证明取自安装记录并核对当前实例回执，
        // 候选取自这份打包所用的缓存版本。回执明确错配时不得沿用旧信任，后台／闲时必须暂停，显式恢复须重新确认并隔离旧数据。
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
        // 「这次是否换源」只在这里判定一次：显式跨路由替换（服务端 ↔ 自定义、自定义 A ↔ B，要求 allowSourceReplacement）
        // 与同一路由下实际来源变化都算。它同时决定确认内容（按首装展示完整权限并提示数据隔离）、授予范围与运行时归档；
        // 提交锁内的判定必须与它一致，否则拒绝。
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
        const packed = await packCustomMarketPlugin({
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
          // 与 sourceKey 同出这份打包所用的来源配置和缓存版本（仓库取该版本的实际取包记录）；
          // 不在确认前按市场名重读（可能已被同名来源替换）。beforeCommit 复核 sourceKey，来源被换即
          // 拒绝，所以确认展示的就是随后安装的来源。
          sourceIdentity: discovered.sourceIdentity,
          // 同一份配置与缓存版本的来源标识；落位后与这份包的 raw manifest 摘要、算出它的密钥标识一起写进账本。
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
        // 来源只决定后台更新路由，不是 ghostId 的永久所有权。只有详情页明确
        // 选择“替换”才允许原地切换来源；自动更新和手动重试必须保持当前路由。
        let replacedRoute: PluginMarketInstallationRecord | null = null;
        let replacedRouteWasSuppressed = false;
        let packageLanded = false;
        let sourceChanged = false;
        requireSameMarketOwner(owner);
        const consentInstalled = installedGhostMatchingMarketPluginNow(plugin);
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
                      // 换源必须显式确认：即使权限没有变多也弹出确认，并提示来源与已安装时不同。旧实例的批准随旧来源
                      // 归档、不继承，所以按首装展示新来源的完整权限，并按同一份事实授予（契约 V2.4b）。
                      ...(replacesSource ? { force: true, freshGrant: true, originSourceChanged: true as const } : {}),
                    }
                  : consent,
                consentInstalled,
                packed.inspected.manifest,
                packed.inspected.packageSha256,
              );
        const commit = (assertScheduled?: () => void) => commitCustomMarketPlugin(packed, {
          expectedGhostId: plugin.ghostId,
          expectedVersion: plugin.version,
          consent: consentDecision,
          sourceChanged: () => sourceChanged,
          beforeCommit: async () => {
            requireSameMarketOwner(owner);
            assertScheduled?.();
            assertCurrent?.();
            if (automatic) {
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(), existing, automaticTrigger);
            }
            // 所选来源必须**仍然存在且仍是同一个来源**:移除来源会先拿
            // SOURCE_MUTATION_KEY 删掉配置,租约只保住了目录字节;没有这道核对,
            // 安装会把一个已经没有对应来源的包装进运行时并写下孤儿账本记录。
            // 同名异源的重加也在这里被指纹拦下。
            const live = manager.getConfig(ref.marketName);
            if (!live || marketSourceKey(live.source) !== sourceKey) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'The marketplace source changed during the install',
              );
            }
            // 当前已装目标也要复核:打包窗口(秒到分钟级)内,
            // 本地插件页可以卸载同 id 插件(那条路径不持本服务的互斥锁)——不查
            // 会把"更新"降级成"首装+带电启用";反向地,窗口内新装入的同 id
            // 本地 .cindy 会被更新分支静默覆盖。判据与选择时刻同一份:
            // 在场状态一致 + 已装内容摘要未变。
            const current = installedGhostMatchingMarketPluginNow(plugin);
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
            // raw manifest 摘要不含 Host receipt；内容未变但批准态变化也必须拒绝。
            assertCustomApprovalStateUnchanged(current ?? null);
            const record = ledger.installationForPlugin(plugin);
            const routeStillMatches = Boolean(current && record?.installed &&
              record.pluginId === pluginId && record.sourceKey === sourceKey &&
              currentIdentity && verifyInstalledMarketManifest(record, currentIdentity));
            if (current && !routeStillMatches && options.allowSourceReplacement !== true) {
              throwIpcError('PRECONDITION_FAILED', 'Installed Plugin source changed');
            }
            // 提交前再按现读的安装记录与当前实例回执核对实际来源与回执错配状态：后台／闲时路径一律暂停；
            // 显式路径只放行确认时已按换源／隔离恢复提示并授予的操作，禁止把锁内新发现的错配降级成原位继承。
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

            // 换源事务（运行时的空闲检查、旧账号与数据隔离归档）：路由换了，或同一路由下这里核实到的实际换源
            // （用户已在确认里看到）。旧记录没有绑定、候选无法核实或密钥换过时 actualSourceSwitch 为 false，
            // 按同源更新保留数据。
            sourceChanged = Boolean(current && (!routeStillMatches || actualSourceSwitch));
            // 确认时与提交时的换源判定必须一致：确认按哪种方式展示、授予，提交就按哪种方式归档或原位更新。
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
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(), existing, automaticTrigger);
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
            const currentInLock = installedGhostMatchingMarketPluginNow(plugin);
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
                defaultInstallSubject(owner),
              );
              replacedRoute = record;
            }
          },
          ...(automatic ? {
            beforeRuntimeStopInLock: () => {
              this.assertIdleUpgradeAllowedSync(plugin, listMarketInstallations(), existing, automaticTrigger);
            },
          } : assertScheduled ? { beforeRuntimeStopInLock: assertScheduled } : {}),
          onPackagePlaced: () => {
            packageLanded = true;
          },
          // 来源复核与落位的双重互斥:
          // - SOURCE_MUTATION_KEY:beforeCommit 返回后包检查还要跑一段,期间不能
          //   让来源被增删,否则复核结论在落位前过期。
          // - withGhostInstallLock(ghostId):与本地 .cindy 装入/更新/卸载共用同一
          //   按 id 互斥,beforeCommit 的 runtime 复核到 installOrUpdate 落位之间,
          //   同 id 的本地装入/卸载插不进来(否则复核仍会在落位前过期)。
          withCommitLock: (fn) =>
            this.withMutation(customMarketPluginId(ref.marketName, ref.ghostId), () =>
              this.withMutation(SOURCE_MUTATION_KEY, () =>
                withPluginDeliveryInstallLock({ ghostId: plugin.ghostId, namespace: null }, fn),
              ),
            ),
          // 溯源写入仍在上面那把 ghost 锁内(afterCommit 由 commit 段调用):
          // 放到锁外时,本地装入能插在"包已落位"与"写下溯源"之间换掉同 id 的包。
          // 锁序:pluginId → SOURCE_MUTATION_KEY → ghostId → ledgerMutation。
          afterCommit: async (_installed, _packagedManifest, evidence) => {
            // 这里已在 owner mutation lease 与同 id 安装锁内，且 ledger 绑定的是操作
            // 开始时捕获的 owner。切号终止等待超时后当前 generation 可能已经推进，
            // 但包既已落位，就仍须把溯源写回旧 owner；不能再读取当前 session 拒绝。
            // evidence 来自 Main 对真实临时包的复验，且包 SHA 钉死后续落位的
            // 同一文件，因此无需在包已经落位后再读一次目录。后置 I/O 失败
            // 不应把成功安装误报成失败或漏写来源。
            const manifestDigest = evidence.legacyManifestDigest;
            await this.withCapturedLedgerMutation(ledger, () => {
              const record: PluginMarketInstallationRecord = {
                pluginId,
                ghostId: plugin.ghostId,
                releaseId,
                version: plugin.version,
                // 自定义源没有服务端内容哈希;占位值如实表达"未经内容校验"。
                sha256: 'custom-unverified',
                scope: 'public',
                organizationId: null,
                namespace: null,
                source: sourceType === 'git' ? 'git-market' : 'local-market',
                installed: true,
                updatedAt: new Date().toISOString(),
                // 来源指纹与 pluginId 一起标识后续自动更新路由。
                sourceKey,
                // 摘要来自实际临时包的 canonical manifest,不是发现快照，也不是
                // 安装返回的本地化 ghost.manifest；包被替换后不会被当成同源更新。
                manifestDigest,
                rawManifestSha256: evidence.rawManifestSha256,
                // 这份包取自的来源标识（打包所在租约里的同一份配置与缓存版本）。显式安装、后台自动更新、
                // 换源都经这里整条重写，标识随新包更新；绑定 sourceKey、raw 摘要与本次已提交安装回执批准令牌。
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
              // 契约 V2.10：操作证据等整次安装成功收尾再写（见 installReviewed）。
              stageRemoteOperationBinding(operationEvidence, ledger, record, _installed);
            });
            replacedRoute = null;
          },
        }).catch((error) => {
          if (!packageLanded && replacedRoute) {
            this.restoreMarketRouteAfterFailedReplacement(
              ledger,
              replacedRoute,
              defaultInstallSubject(owner),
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
              ownerKey: marketOwnerKey(owner),
              pluginId,
              releaseId,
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

  /** 已配置来源名（按添加顺序）；存储读取失败时降级为空数组。 */
  private customSourceNamesSafe(owner?: ActiveAppSession): string[] {
    try {
      // 与 sourceManagerForOwner/ledgerForOwner 同一约定:先确认会话没漂移,
      // 再按 owner 解析路径——否则切号窗口里会读到新账号的 sources.v1.json。
      if (owner) requireSameMarketOwner(owner);
      const store = owner
        ? this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json'))
        : this.sourceStore;
      return store.list().map((source) => source.name);
    } catch {
      return [];
    }
  }

  /** 快照聚合用：发现全部自定义市场条目。失败来源单独标记，不拖垮其它来源。 */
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
      const manager = this.sourceManagerForOwner(owner);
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
        // 只在整个来源（含 icon 投影）完成后发布，超时快照不会暴露半个市场。
        progress.entries.push(...sourceEntries);
        progress.settledSourceNames.add(config.name);
      });
    } catch (error) {
      log.warn('custom marketplace enumeration failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      // 未走完的来源统一标记不可用；已经成功发现的来源仍保留，不因另一个
      // 来源抛出意外 I/O 错误而从列表消失。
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

  /** 自定义市场项的状态机与服务端 toItem 完全一致（冲突 / 首装 / 更新 / 已装）。 */
  private customToItem(entry: CustomMarketEntry, local: LocalInstallSnapshot): PluginMarketItem {
    const { config, plugin } = entry;
    const pluginId = customMarketPluginId(config.name, plugin.ghostId);
    const releaseId = customMarketReleaseId(config.name, plugin.ghostId, plugin.version);
    const ghost = snapshotGhost(local, plugin);
    const record = snapshotInstallation(local, plugin);
    const identity = snapshotManifestIdentity(local, ghost);
    // pluginId + 来源指纹 + 安装时 manifest 摘要全部对上时，
    // 该条目才是当前自动更新路由。其它同 id 条目仍可被用户显式选择替换。
    const matchesUpdateRoute = Boolean(
      ghost &&
      record?.installed &&
      record.pluginId === pluginId &&
      record.sourceKey === marketSourceKey(config.source) &&
      identity &&
      verifyInstalledMarketManifest(record, identity),
    );
    // conflict 是「不能作为自动更新」的内部投影，不是不可安装；
    // Renderer 会把它呈现为用户显式的「替换」操作。
    const conflict = Boolean(ghost && !matchesUpdateRoute);
    const iconKey = entry.iconKey;
    const { sourceIdentity } = entry;
    // 已装实例的来源：取自这份安装记录（落位时写下的来源标识），只在该实例确由本条目的 pluginId 装入、
    // 磁盘上的包仍是记录里那份且批准回执一致时给出。它只说明来自哪里；回执过期后的核实用 installedOperationId（契约 V2.9）。
    const installedSourceProof = ghost && record?.installed && record.pluginId === pluginId && identity &&
      verifyInstalledMarketManifest(record, identity)
      ? installedSourceProofOf(record, entry.sourceIds, ghost)
      : null;
    const installedSourceId = installedSourceProof ? installedSourceIdFromProof(installedSourceProof) : null;
    // 同一路由下候选的实际来源与已装的不同（两边都可核实），或已有来源证明与当前已提交批准回执明确错配：
    // 不作为可静默套用的后台／闲时更新，标成等待用户确认。即使市场仍发布同一 releaseId，也投影为
    // update-available + updateRequiresConsent，避免详情页按 installed 禁用恢复入口。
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
    return withInstallSnapshot({
      pluginId,
      ghostId: plugin.ghostId,
      namespace: null,
      // ghost.json 来自不受信市场仓库:双向控制符可把市场卡片上的署名/说明
      // 显示成另一副样子(视觉欺骗),控制字符可撑破布局。展示投影一律剥掉
      // (保留换行);市场名闸在 discover,这里补齐插件侧同一口径。
      name: stripDirectionalControls(plugin.manifest.name),
      description:
        plugin.manifest.description != null
          ? stripDirectionalControls(plugin.manifest.description)
          : null,
      author:
        plugin.manifest.author != null ? stripDirectionalControls(plugin.manifest.author) : null,
      // scope 是服务端授权概念，自定义市场项无服务端身份;展示层按 sourceType 分流。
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
      // 远程控制端发起安装时记下它，回执过期后按它核对仍是同一个来源。
      ...(sourceIdentity ? { sourceIdentity } : {}),
      ...(installedSourceId ? { installedSourceId } : {}),
      ...(installState === 'update-available' && sourceSwitch ? { updateRequiresConsent: true as const } : {}),
    }, local);
  }

  /**
   * owner 绑定执行 + 返回前漂移校验。所有把市场数据返回 Renderer 或改动
   * 运行时的 owner-bound 导出方法统一走此闸:账号在 await 间隙切换则拒绝,
   * 不把上一账号的 URL/路径/manifest/summary 发给当前 Renderer,也不让
   * 写操作落在错误账户。新增 owner-bound 方法只允许经此入口,从结构上
   * 杜绝逐路径漏加 generation 校验。
   */
  private async runForOwner<T>(operation: (owner: ActiveAppSession) => Promise<T>): Promise<T> {
    const owner = captureMarketOwner();
    let result: T;
    try {
      result = await operation(owner);
    } catch (error) {
      // 异常出口同样要校验代际:git 类错误的 detail 刻意保留了仓库 URL 等
      // 上一账号的私有信息,操作期间切了号就不能把它交给当前 Renderer——
      // 统一替换成账号漂移错误,原始失败对当前会话本来就没有意义。
      requireSameMarketOwner(owner);
      throw error;
    }
    requireSameMarketOwner(owner);
    return result;
  }

  private sourceManagerForOwner(owner: ActiveAppSession): MarketSourceManager {
    requireSameMarketOwner(owner);
    return new MarketSourceManager({
      store: this.sourceStore.bind(ownerScopedUserDataPath('plugin-market', 'sources.v1.json')),
      cloneRoot: ownerScopedUserDataPath('plugin-market', 'sources'),
      sourceIdOf: createMarketSourceIdOf(ownerScopedUserDataPath('plugin-market', SOURCE_ID_KEY_DIR)),
    });
  }

  private async installDetail(
    plugin: VisiblePluginDetail,
    options: {
      /**
       * 用户确认策略:显式安装 prompt、后台更新 automatic、服务端默认安装 exempt。
       * 必填,下载并检查真实包后按它求确认,再交给装入出口在锁内复核。
       */
      consent: GhostInstallConsentPolicy;
      installSource?: PluginInstallSource;
      /** receipt 模型的并发护栏:比对 receipt 派生 token,状态变更即拒(与 main 硬化叠加)。 */
      expectedInstalledApproval?: string;
      /** 是否保留现有来源，或按明确意图切换来源。 */
      sourceReplacementMode?: ServerSourceReplacementMode;
      beforeCommitInLock?: () => void;
      beforeRuntimeStopInLock?: () => void;
      assertCurrent?: () => void;
      /** 发起操作时的安装意图;下载窗口期目标被另一窗口卸载时拒绝滑入首装。 */
      expectedInstalled: boolean;
      /**
       * 手动安装已在锁外求确认。确认后、落位前才取 per-plugin mutation，
       * 避免用户未回答时卡住同插件卸载/更新。后台路径仍由调用方持锁。
       */
      acquireMutation?: boolean;
      /** Display-only progress of a user-started install; background installs pass none. */
      progress?: PluginInstallProgress;
      /** 远程管理发起时的操作证据（契约 V2.9）。 */
      remoteOperation?: RemoteOperationEvidence;
    },
    owner = captureMarketOwner(),
    ledger = this.ledgerForOwner(owner),
    // Only reuse the caller's uninterrupted preflight. After download/consent,
    // the live target and locked commit continue to read fresh installation facts.
    preflight?: LocalInstallSnapshot,
  ): Promise<PluginMarketInstallResult> {
    requireSameMarketOwner(owner);
    const serverPlugin = plugin;
    const local = preflight ?? this.localInstallSnapshot(ledger, undefined, plugin.ghostId);
    const legacyTarget = legacyOrganizationDeliveryTarget(plugin, local);
    plugin = organizationDeliveryTarget(plugin, local, owner);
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
          (this.serverDefaultInstallUpdateConsent(owner, ledger, serverPlugin).mode !== 'exempt' ||
           !isGhostAvailableForActiveSession(plugin.ghostId))) {
        throw new SilentDefaultInstallCancelledError('Default Plugin delivery is no longer eligible');
      }
      if (namespaceFromLogin && trustedOrganizationNamespace(serverPlugin, owner) !== plugin.namespace) {
        throwIpcError('PRECONDITION_FAILED', 'Organization Plugin identity changed during the install');
      }
    };
    if (owner.mode === 'local' && plugin.scope !== 'public') {
      throwIpcError('PERMISSION_DENIED', 'Local mode can only access public Plugins');
    }
    const admissionManifest = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
    if (!admissionManifest.ok) {
      throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
    }
    const brokerPortError = ghostBrokerRedirectPortInstallError(admissionManifest.manifest);
    if (brokerPortError) {
      throwIpcError(brokerPortError.code, brokerPortError.reason);
    }
    const existing = snapshotGhost(local, plugin);
    const currentRecord = serverInstallation(ledger, plugin);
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
      plugin, existing, currentRecord, sourceReplacementMode, snapshotManifestIdentity(local, existing),
    );
    // 更新必须用发起时的 receipt token 绑定当前受体；首装没有既有 token。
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

    options.progress?.expect(plugin.currentRelease.sizeBytes);
    const downloadServerRoot = getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
    const download = await this.api.download(plugin.id, plugin.currentRelease.id);
    assertInstallIdentityCurrent();
    const verifiedServerRoot = downloadServerRoot === getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '')
      ? downloadServerRoot : undefined;
    requireSameMarketOwner(owner);
    if (
      download.sha256 !== plugin.currentRelease.sha256 ||
      download.sizeBytes !== plugin.currentRelease.sizeBytes ||
      !downloadIdentityMatchesPlugin(download, serverPlugin)
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin release metadata changed');
    }
    const expiresAt = Date.parse(download.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throwIpcError('GHOST_DOWNLOAD_AUTHORIZATION_EXPIRED', 'Plugin download authorization expired');
    }

    const tempPath = path.join(
      app.getPath('temp'),
      `cindy-plugin-${plugin.id}-${crypto.randomUUID()}.cindy`,
    );
    let packageScheduled = false;
    try {
      await downloadVerifiedPlugin(download.url, download, tempPath, options.progress?.callbacks);
      requireSameMarketOwner(owner);
      const inspected = await getGhostManager().inspect(tempPath, 'stored-release');
      if (!('rejection' in inspected)) {
        if (
          inspected.canonicalManifest.id !== plugin.ghostId ||
          inspected.canonicalManifest.version !== plugin.currentRelease.version
        ) {
          throwIpcError('GHOST_FILE_INVALID', 'Downloaded Plugin package identity changed');
        }
      }
      // 「这次是否换源」在确认前判定一次（与提交锁内 commitDownloadedPackage 的判定同一条件）：显式替换或组织默认
      // 接管且当前装着的不是这条记录送达的那份时，提交会归档旧实例、不继承旧批准。用户确认的路径据此按首装展示新来源
      // 的完整权限并提示数据隔离；提交锁内的判定必须一致，否则拒绝。
      const consentInstalled = installedGhostMatchingMarketPluginNow(plugin);
      const reviewSourceChanged = options.consent.mode === 'prompt'
        ? Boolean(
            consentInstalled &&
            (sourceReplacementMode === 'user-requested-source-change' ||
              sourceReplacementMode === 'organization-default-takeover') &&
            !serverRecordMatchesDelivery(
              plugin,
              consentInstalled,
              serverInstallation(ledger, plugin),
              await readInstalledMarketManifestIdentityAsync(consentInstalled.dir),
            ),
          )
        : undefined;
      requireSameMarketOwner(owner);
      // 权限以真实包为准:下载检查后、任何安装锁之外求确认。检查失败的包会在装入
      // 出口重新解析时被拒,不为它弹确认。
      const allowDeferAfterEngineTurns =
        options.consent.mode === 'prompt' &&
        !options.remoteOperation &&
        options.expectedInstalled &&
        Boolean(consentInstalled) &&
        !reviewSourceChanged;
      const consent: GhostInstallConsentDecision = 'rejection' in inspected
          ? { mode: 'unprompted' }
          : await obtainGhostInstallConsent(
              options.consent.mode === 'prompt'
                ? {
                    ...options.consent,
                    trust: inspected.trust.level,
                    ...(allowDeferAfterEngineTurns ? { allowDeferAfterEngineTurns: true as const } : {}),
                    ...(reviewSourceChanged ? { force: true, freshGrant: true, originSourceChanged: true as const } : {}),
                  }
                : options.consent,
              consentInstalled,
              inspected.manifest,
              inspected.packageSha256,
            );
      requireSameMarketOwner(owner);
      // Asked only beside a first-install prompt the user just answered;
      // background and default installs never stop for it.
      const reclaimLegacyBareInstance = consent.mode === 'confirmed' && !options.expectedInstalled &&
        plugin.scope === 'organization' && typeof plugin.namespace === 'string' &&
        await confirmLegacyLibraryReattach({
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
            explicitInstall: options.consent.mode === 'prompt',
            installSource: options.installSource,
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
            ownerKey: marketOwnerKey(owner),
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

  /** 把已验证临时包提交到运行时；校验与落位复用同一文件。 */
  private async commitDownloadedPackage(
    tempPath: string,
    plugin: VisiblePluginSummary | VisiblePluginDetail,
    options: {
      consent: GhostInstallConsentDecision;
      /**
       * 确认策略为 prompt（插件页、Agent 安装确认卡）的显式安装／更新。决策本身分不出
       * 「用户主动」与「后台无扩权」（两者都可能是 unprompted），所以由调用方交出这项事实。
       * 落位成功即视为用户重新订阅默认下发，与安装记录同一次账本写入清除其退订。
       */
      explicitInstall: boolean;
      installSource?: PluginInstallSource;
      /** The user agreed to reattach the library left under the bare id. */
      reclaimLegacyBareInstance?: boolean;
      expectedInstalledApproval?: string;
      sourceReplacementMode: ServerSourceReplacementMode;
      beforeCommitInLock?: () => void;
      beforeRuntimeStopInLock?: () => void;
      assertCurrent?: () => void;
      expectedInstalled: boolean;
      verifiedServerRoot?: string;
      remoteOperation?: RemoteOperationEvidence;
      /** 用户确认时判定的「是否换源」；给出时提交锁内的判定必须与之一致。 */
      reviewSourceChanged?: boolean;
    },
    owner: ActiveAppSession,
    ledger: PluginMarketLedger,
  ): Promise<InstalledGhost> {
    return withPluginDeliveryInstallLock(plugin, async () => {
      const installedNow = installedGhostMatchingMarketPluginNow(plugin);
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
      // 退订按发起时的账号记账；落位后的账本写入可能发生在切号之后，不能再现读身份。
      const resubscribeSubject = options.explicitInstall ? defaultInstallSubject(owner) : null;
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
          defaultInstallSubject(owner),
        );
        routeDetached = true;
      };
      const reportCommit = capturePluginUsageOperationReporter();
      const installed = await installOrUpdateMarketGhostPackage(tempPath, {
        ghostId: plugin.ghostId,
        ...(simulatorMigration && currentRecordNow
          ? { simulatorPreviousRelId: installedGhostPhysicalRelId(installedNow),
              simulatorMarketRelease: { pluginId: plugin.id, releaseId: plugin.currentRelease.id,
                previousPackageSha256: currentRecordNow.sha256 } } : {}),
        pluginId: plugin.id,
        version: plugin.currentRelease.version,
        consent: options.consent,
        assertCurrent: options.assertCurrent,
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
          // 包已落位且仍持原 owner mutation lease；即使切号终止等待超时推进了
          // 当前 generation，也必须把来源写进操作开始时捕获的旧 owner 账本。
          const next = await this.withCapturedLedgerMutation(ledger, () => {
            const next = { ...recordFrom(plugin, 'market', manifestIdentity),
              ...(options.verifiedServerRoot ? { serverRoot: options.verifiedServerRoot } : {}) };
            // 契约 V2.10：操作证据等整次安装成功收尾再写（见 installReviewed）；迁移与普通提交都先写不含证据的记录。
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
          if (!reportCommit) return;
          let installSource = options.installSource;
          if (sourceChanged) installSource = 'source_replacement';
          else if (installedNow) {
            if (currentRecordNow?.releaseId !== next.releaseId || installedNow.manifest.version !== next.version)
              installSource = 'update';
            else installSource = options.explicitInstall ? 'reinstall' : undefined;
          } else if (currentRecordNow?.installed === false && currentRecordNow.pluginId === next.pluginId &&
              currentRecordNow.serverRoot && currentRecordNow.serverRoot === next.serverRoot &&
              currentRecordNow.scope === next.scope && currentRecordNow.organizationId === next.organizationId &&
              (currentRecordNow.source === 'market' || currentRecordNow.source === 'legacy-adopted')) {
            installSource = 'reinstall';
          }
          try {
            if (installSource && next.serverRoot) {
              const identity = pluginUsageIdentity(committed, next, manifestIdentity, next.serverRoot);
              if (identity) reportCommit(identity, { kind: 'install', installSource });
            }
          } catch { /* The installation has already committed. */ }
        },
      }).catch((error) => {
        if (routeDetached && !packageLanded && currentRecordNow) {
          this.restoreMarketRouteAfterFailedReplacement(
            ledger,
            currentRecordNow,
            defaultInstallSubject(owner),
            replacedRouteWasSuppressed,
          );
        }
        throw error;
      });
      return installed;
    });
  }

  /** 当前 owner 的来源标识计算器（密钥已异步备好）。 */
  private async preparedSourceIds(): Promise<MarketSourceIdOf> {
    const sourceIds = createMarketSourceIdOf(ownerScopedUserDataPath('plugin-market', SOURCE_ID_KEY_DIR));
    await sourceIds.prepare?.();
    return sourceIds;
  }

  /**
   * 远程管理发起的安装要留的操作证据（契约 V2.9）。操作号不合 PLUGIN_MARKET_OPERATION_ID_PATTERN、或密钥不可用时
   * 不留证据（照常安装，控制端届时按未确认处理）。原始设备身份只用于算本机标识，不写盘、不记日志。
   */
  private async remoteOperationEvidence(
    remoteOperation: PluginMarketInstallContext['remoteOperation'],
  ): Promise<RemoteOperationEvidence | null> {
    if (!remoteOperation || !isPluginMarketOperationId(remoteOperation.operationId)) return null;
    const sourceIds = await this.preparedSourceIds();
    const controller = sourceIds.controllerTag?.(remoteOperation.controller) ?? null;
    const keyId = sourceIds.keyId();
    return controller && keyId ? { operationId: remoteOperation.operationId, controller, keyId } : null;
  }

  /**
   * 远程管理响应专用（契约 V2.9／V2.10）：按请求方给条目定「当前安装归属」。
   * - 只按条目自己投影时用的那份本机快照核实（见 itemInstallSnapshots），与 `installState` 同出一次账本读取。
   * - 记录里的操作证据由当前密钥为这个控制端算出、绑定的包摘要等于记录与磁盘上的包、且属于同一实例时，才是
   *   `'self'` 候选；其余已装条目一律 `'unattributed'`（不说明是谁）。
   * - 候选在最后一个 await 之后同步复核（evidenceStillCurrent）：账本记录仍是那一份，且当前实例仍是那次安装。
   *   当前实例的来源由出口决定：返回 `ghosts[]` 的快照出口给 `live.ghosts`（整份列表，出口本来就要读、读一次、
   *   原样放进响应）；目录、推荐、详情给 `live.instance`，只对本控制端的 `'self'` 候选按实例读取，没有候选时
   *   零额外读取。对不上即降为 `'unattributed'` 并调用 `live.onChanged`，由出口决定是否整次重读。
   *   宁可不给「打开」，也不把一次安装的凭据配给另一次安装。
   * - 出口统一经 projectInstalledOperationAttribution，传入条目上已有的两个字段先去掉。本机界面不经过这里。
   */
  async withInstalledOperationIds<T extends PluginMarketItem>(
    items: readonly T[],
    controller: string,
    live?: {
      ghosts?(): readonly InstalledGhost[];
      instance?(instanceKey: string): InstalledInstanceFacts | undefined;
      onChanged?(): void;
    },
  ): Promise<T[]> {
    let tag: string | null = null;
    let keyId: string | null = null;
    let ledger: PluginMarketLedger | null = null;
    // 没有任何条目带操作证据时（空页、未安装、本机装的、旧记录）不读密钥文件，整次投影零额外读取。
    if (controller && mayCarryOperationEvidence(items) && canCaptureMarketOwner()) {
      try {
        const owner = captureMarketOwner();
        const sourceIds = await this.preparedSourceIds();
        requireSameMarketOwner(owner);
        tag = sourceIds.controllerTag?.(controller) ?? null;
        keyId = sourceIds.keyId();
        ledger = this.ledgerForOwner(owner);
      } catch {
        // 换号或密钥不可用：不给任何 'self'（下面一律 'unattributed'），是否整次作废由出口的 current() 决定。
        tag = keyId = null;
        ledger = null;
      }
    }
    // 以下全部同步：响应里的实例、账本复核与归属出自同一时刻。快照出口的整份列表在这里读（它本来就要读），
    // 其它出口只对候选按实例读。
    const liveGhosts = live?.ghosts?.();
    // 快照出口：市场部分可能来自一次更早开始、被共享的在途读取（比如装完立刻读，市场部分却在提交之前读的）。
    // 只要某个条目对应的实例在这份列表里是新出现的或已不是那次安装，就请出口整次重读一次。只在内存里比对，
    // 不新增任何读取；列表里没有的实例（被移除、或按账号门禁不可见）不算。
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
            // 读不到账本就无法复核，按未证实处理（不让整次读取失败）。
            try { ledgerNow = ledger.read().installations; } catch { ledgerNow = null; }
          }
          const verdict = evidenceStillCurrent(candidate, ledgerNow, currentInstance(installedGhostStoragePart(candidate.ghost)));
          if (verdict === 'current') operationId = candidate.operationId;
          // 只有确有换装的证据才让出口重读；读不到（注册表答不了、账本不可读）直接按未证实给出，不重复读取。
          else if (verdict === 'changed') live?.onChanged?.();
        }
      }
      return projectInstalledOperationAttribution(item, operationId);
    });
  }

  private requireConfigured(): void {
    if (!getClientEndpoint('pluginApiBaseUrl')) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin market is not configured');
    }
  }

  private serverMarketBinding(
    plugin: VisiblePluginSummary,
    local: LocalInstallSnapshot,
  ) {
    const target = organizationDeliveryTarget(plugin, local);
    const ghost = snapshotGhost(local, target);
    const record = snapshotInstallation(local, target);
    const identity = snapshotManifestIdentity(local, ghost);
    const matchesDelivery = Boolean(
      ghost
      && serverRecordMatchesDelivery(plugin, ghost, record ?? null, identity)
      && serverRecordMatchesSummaryRoute(plugin, record ?? null),
    );
    const seedYield = matchesDelivery
      ? seedShadowsInstalledRelease(plugin, ghost, record)
      : seededBuiltinYieldsToRelease(plugin, ghost, record);
    const matchesUpdateRoute = matchesDelivery || seedYield;
    const conflict = Boolean((ghost && !matchesUpdateRoute) ||
      (!hasDeliveryNamespace(plugin) && plugin.scope === 'organization' &&
        local.ghosts.some((candidate) => candidate.manifest.id === plugin.ghostId &&
          hasDeliveryNamespace(candidate) && candidate.namespace !== null) && target === plugin));
    // A recovered legacy route may already name the current release without
    // having its approved package evidence. Reinstall through the verified
    // market update transaction; neither the route nor the manifest grants trust.
    let needsSourceRecovery = false;
    if (matchesUpdateRoute && ghost?.approval.state === 'approved' && identity && record &&
        record.releaseId === plugin.currentRelease.id &&
        record.sha256 === plugin.currentRelease.sha256 &&
        record.scope === 'organization') {
      const user = getAuthState().user;
      const manager = getGhostManager();
      const physicalId = installedGhostPhysicalRelId(ghost);
      const evidence = manager.approvedInstallEvidence(physicalId);
      if (user?.membershipKind === 'org' && record.organizationId === user.orgId &&
          evidence && manager.readApprovedInstallOriginStrict(physicalId) !== 'agent-forge' &&
          installedIdentityMatchesManifest(identity, evidence.approvedManifest)) {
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
      ? getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost))
      : null;
    const author = plugin.displayAuthor === undefined ? plugin.author : plugin.displayAuthor;
    return withInstallSnapshot({
      ...(plugin.usageStatistics ? { usageStatistics: plugin.usageStatistics } : {}),
      ...(plugin.downloadStatistics ? { downloadStatistics: plugin.downloadStatistics } : {}),
      ...(plugin.ratingStatistics ? { ratingStatistics: plugin.ratingStatistics } : {}),
      reviewSource: { serverRoot: getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, ''),
        ownerKey: this.reviewOwnerKey(getActiveAppSession()) },
      ...(plugin.sortValue === undefined ? {} : { sortValue: plugin.sortValue }),
      pluginId: plugin.id,
      ghostId: plugin.ghostId,
      ...deliveryNamespaceFields(target),
      name: plugin.name,
      description: plugin.description,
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

  /**
   * Add raw manifest identity to released-client records without changing their
   * routing timestamp or legacy digest. This is deliberately per-record and
   * idempotent: a downgraded client may later replace one record and drop the
   * unknown field, so there is no permanent global "migration complete" gate.
   */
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
      // Reject unchanged, ineligible records using one scan for the whole pass.
      // A candidate that can write is checked again after acquiring the locks.
      if (!this.manifestIdentityForBackfill(candidate, installedGhostMatchingMarketPlugin(candidate, ghosts))) continue;
      await this.withMutation(candidate.pluginId, () =>
        withGhostInstallLock(candidate.ghostId, async () => {
          requireSameMarketOwner(owner);
          const record = ledger.installationForPlugin(candidate);
          if (!record?.installed || record.rawManifestSha256 !== undefined) return;
          const installed = installedGhostMatchingMarketPluginNow(record);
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

  /** Finish only a Host-committed rename. No catalog claim can manufacture this receipt evidence. */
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
        const manager = getGhostManager();
        const installed = findInstalledGhostByIdentity(manager.list(), createPluginLogicalIdentity(null, 'cindy-simulator'));
        if (!installed || installed.approval.state !== 'approved') return;
        const evidence = manager.approvedInstallEvidence(installedGhostPhysicalRelId(installed));
        const migration = evidence?.simulatorMarketRelease;
        if (!migration || !evidence?.packageSha256 || migration.pluginId !== record.pluginId ||
            migration.previousPackageSha256 !== record.sha256) return;
        const identity = readInstalledMarketManifestIdentity(installed.dir);
        if (!identity || !installedIdentityMatchesManifest(identity, evidence.approvedManifest)) return;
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
    const approvalEvidence = getGhostManager().approvedInstallEvidence?.(installedGhostPhysicalRelId(installed)) ?? null;
    // Unavailable approval evidence may be an unfinished mutation. Only genuine
    // legacy-unapproved installs can use the legacy digest without a receipt.
    if (isServerRecord && installed.approval.state === 'approved' && !approvalEvidence) return null;
    const approvedManifestMatches = Boolean(
      approvalEvidence && installedIdentityMatchesManifest(identity, approvalEvidence.approvedManifest),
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
          });
          if (!currentGhost || knownDeliveryNamespacesDiffer(plugin, currentGhost)) return;
          const manager = getGhostManager();
          const physicalId = installedGhostPhysicalRelId(currentGhost);
          const evidence = manager.approvedInstallEvidence(physicalId);
          if (!evidence?.legacyMigrated || evidence.packageSha256 !== null) return;
          if (manager.readApprovedInstallOriginStrict(physicalId) === 'agent-forge') return;
          const identity = readInstalledMarketManifestIdentity(currentGhost.dir);
          if (!identity || !installedIdentityMatchesManifest(identity, evidence.approvedManifest)) return;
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

  /**
   * Repair an existing server provenance record that an older client left
   * disconnected while its approved package remained installed.
   * Recovery is entirely local. Modern receipts must retain the exact Release
   * package hash. Legacy receipts intentionally omitted that source hash, so
   * they additionally require the completed one-time migration to name this id
   * and the raw installed manifest to equal the manifest frozen in that receipt.
   * This evidence reconnects the server update route, not current code bytes;
   * the ledger therefore demotes recovered organization records to
   * legacy-adopted until a verified market update restores stronger trust.
   */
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
    const installSubject = defaultInstallSubject(owner);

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
          : installedGhostMatchingMarketPluginNow(record);
        if (installed) return installed;
        const lookup = ledger.lookupInstallationsForNamespaceMigration(record.ghostId);
        if (lookup.kind !== 'found' || lookup.records.length !== 1) return undefined;
        const candidates = (ghosts ?? listMarketInstallations()).filter((ghost) =>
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
            const approvalEvidence = getGhostManager().approvedInstallEvidence(installedGhostPhysicalRelId(currentInstalled));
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
            const approvedManifestMatches = installedIdentityMatchesManifest(
              identity,
              approvalEvidence.approvedManifest,
            );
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

  /**
   * 修复历史遗留的「已安装 + 默认下发退订」。旧版本显式重装不清退订（同步扫描、本地／
   * Forge 换源误写的退订，在之后重装或断开路由恢复后也落成这一状态），让仍在用的默认
   * 插件每次扩权更新都停下来等确认。账本记录仍是已装服务端来源、已装包已批准且原始
   * manifest 与记录摘要一致时，用户事实上已重新订阅，按捕获的记录 compare-and-write
   * 清除。未安装记录上的退订无法与真实卸载区分，一律保留；缺摘要的旧记录能匹配任意包，
   * 不足以证明身份，也保留。逻辑幂等，不新增持久标记或账本字段。
   */
  private async clearStaleDefaultInstallOptOuts(
    ledger: PluginMarketLedger,
    owner: ActiveAppSession,
    refresh: PluginMarketRefreshContext,
  ): Promise<void> {
    const installSubject = defaultInstallSubject(owner);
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
      // 修复性阶段：扫描暂不可用只推迟到下一轮，不拖住后续的默认安装与更新。
      requireSameMarketOwner(owner);
      log.warn('stale default-install opt-out repair deferred', {
        reason: 'installation-scan-unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    requireSameMarketOwner(owner);

    for (const record of candidates) {
      // 只修用户已批准的这份包：未批准的安装本就不走后台更新，退订留到批准后再判。
      if (installedGhostMatchingMarketPlugin(record, ghosts)?.approval.state !== 'approved') continue;
      try {
        const cleared = await this.withMutation(record.pluginId, () =>
          withGhostInstallLock(record.ghostId, async () => {
            requireSameMarketOwner(owner);
            const installed = installedGhostMatchingMarketPluginNow(record);
            const identity = installed?.approval.state === 'approved'
              ? readInstalledMarketManifestIdentity(installed.dir)
              : null;
            if (!identity || !verifyInstalledMarketManifest(record, identity)) return false;
            return this.withLedgerMutation(owner, () =>
              ledger.clearOptOutIfStillInstalled(record, installSubject));
          }));
        if (cleared) {
          log.info('stale default-install opt-out cleared', {
            pluginId: record.pluginId,
            ghostId: record.ghostId,
            reason: 'installed-market-route',
          });
        }
      } catch (error) {
        // 账号漂移必须中止整轮对账；其余单条失败只告警，不阻断后续条目，下轮再修。
        requireSameMarketOwner(owner);
        log.warn('stale default-install opt-out repair deferred', {
          pluginId: record.pluginId,
          ghostId: record.ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * 旧版 server-market 安装已经有 Host ledger + manifestDigest，但尚未写
   * cindy-official receipt。不能只按 manifestDigest 抬权：攻击者可保留清单、
   * 只替换 main.js。这里按 ledger 的 releaseId + sha256 重新下载原官方包，
   * 校验后原位恢复官方字节并由市场安装路径写 receipt。
   * legacy-adopted 只是“按 id 收养”的历史记录，绝不进入本路径。
   */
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
      app.getPath('temp'),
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
      await downloadVerifiedPlugin(download.url, download, tempPath);
      requireSameMarketOwner(owner);
      await withGhostInstallLock('cindy-github', async () => {
        requireSameMarketOwner(owner);
        const currentRecord = ledger.installationForPlugin({ namespace: null, ghostId: 'cindy-github' });
        const currentInstalled = listMarketInstallations()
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
        await installOrUpdateMarketGhostPackage(tempPath, {
          ghostId: 'cindy-github',
          version: currentRecord.version,
          // 同一 release 原样重装只补来源信任，权限面不变；万一扩权则放弃本轮而不替用户确认。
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
    // 五道闸的账本侧判定。锁外先用一次性快照预筛(绝大多数通告在这里就被
    // 挡下,不必为它们各自重读账本/进互斥段);幸存候选进锁后**必须**用
    // installationForGhost 即时复检——快照在等锁期间可能过时,权威判定只认锁内。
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
    // runtime 在场判定与取名共用一次目录扫描(list 会读每个包的 manifest 与
    // 图标),首个幸存候选时才建;清理会改目录,但每条清理都在自己的互斥段里
    // 由账本复检把关,这张表只回答"清理前它在不在场、叫什么"。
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
        const removed = await this.withMutation(removal.pluginId, async () => {
          requireSameMarketOwner(owner);
          const current = ledger.read().installations;
          const resolved = removalIdentity(removal, current);
          if (!resolved) return skip(removal, 'ambiguous-namespace');
          const record = snapshotInstallation({ installations: current }, resolved);
          const reason = ledgerGateReason(record, removal);
          if (reason) return skip(removal, reason);

          removalGhosts ??= listMarketInstallations();
          const installed = snapshotGhost({
            ...EMPTY_LOCAL_INSTALL_SNAPSHOT,
            ghosts: removalGhosts,
            ghostsById: indexByGhostId(removalGhosts, (ghost) => ghost.manifest.id),
          }, resolved);
          if (!installed) return skip(removal, 'runtime-not-installed');
          // 溯源摘要闸:账本记录只证明"市场装过这个 ghostId",不证明现在占位的
          // 还是那份包——本地 .cindy 可原位替换,替换不写市场账本。摘要对不上
          // (含 ghost.json 读不出)即视为非服务端安装,不删,与更新路径/连接授权
          // 的 fail-closed 判据同口径。缺摘要的存量记录放行:被下架的插件已不在
          // 目录里,digest 迁移永远补不上,fail-closed 会让老安装的合法清理永久失效。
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

          await uninstallGhostAndCleanup(
            installedGhostPhysicalRelId(installed),
            { skipMarketLedger: true },
          );
          await this.withCapturedLedgerMutation(ledger, () => {
            // userId=null 即不写退订(拍板:purge 对 defaultInstallOptOuts 只读,
            // 不写也不清;重新上架后按用户既有退订状态决定是否自动装回)。
            if (record) ledger.markRemovedRecord(record, null);
          });
          log.info('server plugin removal applied', {
            pluginId: removal.pluginId,
            ghostId: removal.ghostId,
          });
          return {
            name: stripDirectionalControls(installed.manifest.name) || null,
          };
        });
        if (removed) removedNames.push(removed.name);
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
    const installSubject = defaultInstallSubject(owner);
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
      if (!isGhostAvailableForActiveSession(summary.ghostId)) continue;
      if (ledgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id)) continue;
      const target = organizationDeliveryTarget(summary, local, owner);
      if (target.namespace == null && isBuiltinGhostRemovedByUser(summary.ghostId)) continue;
      const state = this.toItem(summary, local).installState;
      if (state !== 'not-installed' && state !== 'conflict') continue;
      if (isPluginDowngrade(summary.currentRelease.version, snapshotGhost(local, target))) continue;
      // Migration runs before this pass. A still-pending bare instance blocks
      // placement; downloading it again cannot resolve the missing identity.
      // Leave it to migration / the next normal sync, not startup's fast retry.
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
              ownerKey: marketOwnerKey(owner),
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
        } else if (isGhostBusy(target, local.ghosts)) {
          continue;
        }
      }
      const endpoint = getClientEndpoint('pluginApiBaseUrl');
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
            const freshSummary = organizationDeliveryTarget(summary, freshLocal, owner);
            const freshState = this.toItem(summary, freshLocal).installState;
            if (freshState !== 'not-installed' && freshState !== 'conflict') {
              return;
            }
            const freshInstalled = snapshotGhost(freshLocal, freshSummary);
            if (isPluginDowngrade(summary.currentRelease.version, freshInstalled)) return;
            let expectedInstalledApproval: string | undefined;
            if (freshState === 'conflict') {
              if (!freshInstalled) return;
              // approval 是读取 installOrigin 的前置条件。严格 receipt 读取
              // 失败必须上抛，不能把异常降级成可接管的 manual。
              const installOrigin =
                freshInstalled.approval.state === 'approved'
                  ? getGhostManager().readApprovedInstallOriginStrict(installedGhostPhysicalRelId(freshInstalled))
                  : 'manual';
              const eligibility = organizationDefaultTakeoverEligibility({
                summary: freshSummary,
                currentOrganization,
                uniqueGhostId: uniqueIdentity,
                installed: freshInstalled,
                record: snapshotInstallation({ installations: freshLedgerData.installations }, freshSummary) ?? null,
                installOrigin,
                runtimeAvailable: isGhostAvailableForActiveSession(summary.ghostId),
                optedOut: Boolean(
                  freshLedgerData.defaultInstallOptOuts[installSubject]?.includes(summary.id),
                ),
                builtinRemoved: isBuiltinGhostRemovedByUser(summary.ghostId),
                busy: isGhostBusy(freshSummary, freshLocal.ghosts),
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
            // 装完即开语义已收敛进市场安装入口本身,这里无需再显式声明。
            await this.installDetail(
              detail,
              {
                // 服务端为当前身份下发的默认插件由下发方决定，首装与接管都不向用户确认。
                consent: { mode: 'exempt', reason: 'server-default-install' },
                installSource: detail.scope === 'organization' ? 'organization_assignment' : 'default_install',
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
                      listMarketInstallations(),
                      freshInstalled,
                      trigger,
                    );
                  } else if (isGhostBusy(freshSummary, freshLocal.ghosts)) {
                    throw new SilentUpgradeBusyError('Plugin is busy');
                  }
                },
                // 下载期间用户可能从本地插件页完成显式卸载。最终落位前在
                // ghostId 锁内重读卸载意图，不能让旧 snapshot 把插件装回来。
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
                  const commitSummary = organizationDeliveryTarget(summary, commitLocal, owner);
                  if (freshState === 'not-installed') {
                    if (
                      !isGhostAvailableForActiveSession(summary.ghostId) ||
                      (commitSummary.namespace == null && isBuiltinGhostRemovedByUser(summary.ghostId)) ||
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
                  const commitOrigin = getGhostManager().readApprovedInstallOriginStrict(
                    installedGhostPhysicalRelId(commitInstalled),
                  );
                  this.assertIdleUpgradeAllowedSync(
                    commitSummary,
                    listMarketInstallations(),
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
                    runtimeAvailable: isGhostAvailableForActiveSession(summary.ghostId),
                    optedOut: false,
                    builtinRemoved: isBuiltinGhostRemovedByUser(summary.ghostId),
                    busy: isGhostBusy(commitSummary, commitLocal.ghosts),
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
            // 抢先完成的本地 mutation 已经释放 ghostId 锁；只按最新 receipt、
            // 来源与账本事实完整重跑一次，不能复用上一轮下载或 eligibility。
            await runFreshTakeoverPass();
          }
        });
        if (state === 'conflict') {
          this.clearAutomaticUpgradeFailure(takeoverRetryKey, releaseKey);
          this.idleUpgradeCoordinator?.resolve(takeoverRetryKey);
        }
      } catch (error) {
        // 单个默认插件失败不拖垮整个市场；命中 429 时立即记录冷却并停止同轮剩余请求。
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
        } else if (error instanceof SilentUpgradeBusyError) {
          if (state === 'conflict' && this.idleUpgradeCoordinator) {
            this.idleUpgradeCoordinator.defer({
              key: takeoverRetryKey,
              ownerKey: marketOwnerKey(owner),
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
    // A prior ordinary update may have awaited consent before this plugin
    // became a default delivery. The current delivery authority supersedes it.
    if (this.serverDefaultInstallUpdateConsent(owner, ledger, summary).mode === 'exempt') {
      this.automaticUpgradeConsentHolds.delete(retryKey);
    }
    if (
      (record?.source !== 'market' && record?.source !== 'legacy-adopted') ||
      (installState !== 'update-available' && !recoverUi) ||
      isPluginDowngrade(summary.currentRelease.version, binding.ghost) ||
      this.shouldDeferAutomaticUpgrade(retryKey, releaseKey) ||
      this.isAutomaticUpgradeHeldForConsent(retryKey, releaseKey, releaseKey)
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
          ownerKey: marketOwnerKey(owner),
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
    } else if (isGhostBusy(target, local.ghosts)) {
      return 'skipped';
    }
    const endpoint = getClientEndpoint('pluginApiBaseUrl');
    const activeCooldown = this.getActiveRateLimitRetryAt(owner, endpoint);
    if (activeCooldown !== null) {
      onRateLimited?.({ retryAt: activeCooldown, suppressedByCooldown: true });
      log.debug?.('automatic Plugin update skipped during rate-limit cooldown', {
        retryAfterMs: Math.max(0, activeCooldown - Date.now()),
      });
      return 'rate-limited';
    }
    try {
      await this.withMutation(summary.id, async () => {
        requireSameMarketOwner(owner);
        const freshLocal = this.localInstallSnapshot(ledger);
        const fresh = this.serverMarketBinding(summary, freshLocal);
        this.assertIdleUpgradeAllowedSync(fresh.target, freshLocal.ghosts, fresh.ghost, trigger);
        if (
          (fresh.record?.source !== 'market' && fresh.record?.source !== 'legacy-adopted') ||
          (fresh.installState !== 'update-available' && !this.needsDefaultUiRecovery(summary, fresh, owner, ledger))
        ) {
          log.debug?.('Plugin update already reconciled', { pluginId: summary.id });
          return;
        }
        const freshInstalled = fresh.ghost;
        if (isPluginDowngrade(summary.currentRelease.version, freshInstalled)) return;
        if (!freshInstalled) {
          log.warn('default plugin upgrade skipped because the installed record disappeared', {
            pluginId: summary.id,
          });
          return;
        }
        // 无有效 receipt 的安装不能被后台更新静默恢复为已批准；保留现状，
        // 等待用户从明确的手动安装/更新入口重新落位。
        if (freshInstalled.approval.state !== 'approved') {
          log.warn('automatic Plugin update skipped for unapproved install', {
            pluginId: summary.id,
            ghostId: summary.ghostId,
            approvalState: freshInstalled.approval.state,
          });
          return;
        }
        const detail = await this.api.detail(summary.id);
        requireSameMarketOwner(owner);
        assertDetailMatchesSummary(summary, detail);
        const consent = this.serverDefaultInstallUpdateConsent(owner, ledger, detail);
        // An opt-out may withdraw default entitlement while details are loading.
        // Same-version recovery cannot fall back to a normal automatic grant.
        if (fresh.installState === 'installed' && consent.mode !== 'exempt') return;
        await this.installDetail(
          detail,
          {
            // 只有当前用户仍具备默认下发资格时才免确认；显式重装和维护
            // 对账会清除符合条件的退订记录，仍有退订时扩权必须确认。
            consent,
            expectedInstalled: true,
            expectedInstalledApproval: ghostInstallApprovalToken(freshInstalled.approval),
            beforeCommitInLock: () => {
              this.assertIdleUpgradeAllowedSync(
                fresh.target,
                listMarketInstallations(),
                freshInstalled,
                trigger,
              );
            },
            beforeRuntimeStopInLock: () => {
              this.assertIdleUpgradeAllowedSync(
                fresh.target,
                listMarketInstallations(),
                freshInstalled,
                trigger,
              );
            },
          },
          owner,
          ledger,
        );
      });
      this.clearAutomaticUpgradeFailure(retryKey, releaseKey);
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
        // 等用户确认不是失败：不退避、不告警，同一 release 不再重复下载。
        this.holdAutomaticUpgradeForConsent(retryKey, releaseKey, releaseKey);
        this.idleUpgradeCoordinator?.resolve(retryKey);
        log.info('automatic Plugin update awaits user confirmation of new permissions', {
          pluginId: summary.id,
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
            ownerKey: marketOwnerKey(owner),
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
      // 实际来源已变（见 customToItem）：等用户显式确认换源，后台不尝试。
      projected.updateRequiresConsent === true ||
      isPluginDowngrade(entry.plugin.version, installed) ||
      installed?.approval.state !== 'approved' ||
      this.shouldDeferAutomaticUpgrade(retryKey, releaseKey) ||
      this.isAutomaticUpgradeHeldForConsent(retryKey, releaseKey, contentKey)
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
          ownerKey: marketOwnerKey(owner),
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
    } else if (isGhostBusy(projected, local.ghosts)) {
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
      this.idleUpgradeCoordinator?.resolve(retryKey);
      return 'updated';
    } catch (error) {
      if (error instanceof CustomSourceSwitchConsentRequiredError) {
        this.holdAutomaticUpgradeForConsent(retryKey, releaseKey, contentKey);
        this.idleUpgradeCoordinator?.resolve(retryKey);
        log.info('automatic custom Plugin update awaits user confirmation of a source change', {
          pluginId: projected.pluginId,
          market: entry.config.name,
          releaseId: releaseKey,
        });
        return 'skipped';
      }
      if (isGhostInstallConsentRequiredError(error)) {
        this.holdAutomaticUpgradeForConsent(retryKey, releaseKey, contentKey);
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
            ownerKey: marketOwnerKey(owner),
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

  /**
   * Apply only previously deferred upgrades that have entered an idle window.
   * Does not re-poll the full catalog; each entry revalidates under its own lock.
   */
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
        // Resolve upfront so non-busy early exits (opt-out, downgrade, state change)
        // never leave a stale entry; applyDefaultInstalls re-defers if still busy/not-idle.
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
            { installed: createMarketBackgroundRefresh() },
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

  /** Coalesce pending read-only scans; completed approval/installation facts are never cached. */
  private readLocalInstallSnapshot(owner: ActiveAppSession, fresh = false): Promise<LocalInstallSnapshot> {
    const ownerKey = marketOwnerKey(owner);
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

  /** Keep one read-only installation view per owner so pagination reuses the same scan. */
  private localRefreshContext(owner: ActiveAppSession, fresh = false): PluginMarketRefreshContext {
    const key = marketOwnerKey(owner);
    const now = Date.now();
    const existing = this.localRefreshContexts.get(key);
    if (existing && !fresh) {
      if (now - existing.lastUsed <= LOCAL_REFRESH_CONTEXT_TTL_MS) {
        existing.lastUsed = now;
        return existing.context;
      }
    }
    if (existing) this.localRefreshContexts.delete(key);
    const context: PluginMarketRefreshContext = { installed: createMarketBackgroundRefresh() };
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
    const ghosts = listMarketInstallations();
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
      ? findCachedMarketInstallation(plugin) : undefined;
    // A cold or legacy registry can miss the exact key. Preserve the existing
    // namespace and migration checks with asynchronous discovery in that case.
    const ghosts = exact && exact.namespaceState !== 'pending' ? [exact]
      : (await createMarketBackgroundRefresh().list()).filter((ghost) =>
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
      // Ledger routing stays fresh; mutation preflights re-read approval under
      // their locks. Only this refresh's read-only installation view is shared.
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

  /**
   * Persist the org plugin prefix from a successful market list.
   * Call only after `requireSameMarketOwner`, so the owner-scoped path matches
   * the identity that received this list. Personal / unsigned lists send
   * `currentOrganization: null` and are a no-op — they must not synthesize
   * `pluginPrefix: null` for an org that was never listed.
   */
  private rememberCurrentOrganization(
    currentOrganization: PluginCurrentOrganization | null | undefined,
  ): void {
    if (!currentOrganization) return;
    try {
      createOrganizationPrefixStore(
        ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
      ).remember(currentOrganization.organizationId, currentOrganization.pluginPrefix);
    } catch (error) {
      // This is a reconstructable cache. A failed write must not hide the market;
      // a later lookup still fails closed as unavailable/absent.
      log.warn('organization prefix cache write failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  private withLedgerMutation<T>(
    owner: ActiveAppSession,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const current = this.ledgerMutation.then(() => {
      requireSameMarketOwner(owner);
      return operation();
    });
    this.ledgerMutation = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }

  /**
   * Serializes a ledger mutation against other operations without resolving
   * the ledger path from the current session. Callers that use this directly
   * must pass a ledger already bound to the operation's original owner.
   */
  private withCapturedLedgerMutation<T>(
    _ledger: PluginMarketLedger,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const current = this.ledgerMutation.then(() => {
      return operation();
    });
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
      // The install's own final broadcast ran before this restore and saw the detached source;
      // publish again so the browser bridge matches the plugin that stayed installed.
      try { republishGhostRoster(); } catch { /* the next roster change republishes */ }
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

/** 详情页才请求介绍；服务端据此按界面语言选介绍文件。 */
function detailRequestArgs(includeReadme: boolean, includeUpdates: boolean, usage: 'none' | 'week'): [NonNullable<Parameters<PluginMarketApi['detail']>[1]>] {
  return [{
    usage,
    ...(includeReadme ? { readmeLocale: ghostReadmeLocale(getResolvedMainLocale()) } : {}),
    ...(includeUpdates ? { includeUpdates: true } : {}),
  }];
}

/** 服务端介绍投影成界面用的形状；图片地址是服务端签发的短期地址。旧服务端缺字段时不显示。 */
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

/** One market service for UI, background reconciliation and Agent calls. */
export function getPluginMarketService(): PluginMarketService {
  return serviceSingleton ??= new PluginMarketService();
}
