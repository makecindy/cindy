import type { MarketRouteChange } from '../plugin-market/ledger.js';
import { navIconMotion } from './navIconStatic.js';
import { NAV_ICON_INPUT_BYTES, sanitizeNavIconFile } from '@cindy/plugin-protocol/nav-icon';
import { getPluginToolUi, hasInvalidGhostNavIcon, pluginHasToolUi } from '@cindy/plugin-protocol';
import { MCP_APPS_MAX_BYTES } from '../mcp-apps/protocol.js';
import { findFeatureRetirement } from '../../shared/featureRetirements.js';
import { FeatureRetirementStore } from './featureRetirementStore.js';
import { GhostNotificationIndex } from './ghostNotificationIndex.js';
import { ghostUninstallStorageErrorCode } from './ghostUninstallDataCore.js';
import { ghostDeclaredNetworkTransportRejection } from './networkOriginPolicy.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import JSZip from 'jszip';
import {
  PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES,
} from '@cindy/plugin-protocol';

import { authorDeclaredNamespaceReason, isValidPluginNamespace } from '@cindy/plugin-protocol';
import {
  createPluginLogicalIdentity,
  findConflictingGhostCommand,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  hasDeliveryNamespace,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  isPluginInstanceKey,
  isValidPluginInstallRelId,
  isValidPluginStoragePart,
  LOCAL_PLUGIN_NAMESPACE,
  parsePluginInstallRelId,
  parsePluginStoragePart,
  PLUGIN_NS_INSTALL_ROOT,
  PLUGIN_ROOT_INSTALL_DIR,
  PLUGIN_ROOT_INSTALL_ROOT,
  pluginNewInstallRelId,
  pluginInstanceInstallRelId,
  pluginInstallStoragePart,
  pluginInstallRelId,
  pluginStoragePart,
  type PluginLogicalIdentity,
} from '../../shared/pluginIdentity.js';


import {
  GHOST_MANIFEST_FILE,
  GHOST_MANIFEST_MAX_BYTES,
  GHOST_LOCALE_MAX_BYTES,
  GHOST_ICON_MAX_BYTES,
  GHOST_MANUAL_ENTRY_FILE,
  GHOST_MANUAL_MD_MAX_BYTES,
  GHOST_SKILL_MD_MAX_BYTES,
  ghostLocalePathFor,
  ghostInstallApprovalToken,
  ghostIconMimeType,
  isValidGhostId,
  ghostManifestToLegacyV2DigestFormat,
  resolveGhostManifestLocale,
  validateGhostManifest,
  validateStoredGhostManifest,
  validateGhostManifestLocaleResource,
  validateNormalizedGhostManifest,
  withGhostResolvedLocale,
  type GhostManifest,
  type GhostManifestLocaleResource,
  type GhostTrustInfo,
  type GhostControlPointId,
  type InstalledGhost,
  declaredAutoApproveTools,
  declaredGhostControlPoints,
  declaredGhostHarnesses,
  isGhostRuntimeControlPoint,
} from '../../shared/ghost.js';
import { verifyGhostZipSignatures, type GhostTrustRegistry } from './ghostSignature.js';
import { isPathInsideDir } from './dirDeposit.js';
import {
  classifyGhostDirEntry,
  classifyGhostDirEntrySync,
  collectGhostContentFiles,
  hashGhostContentBuffers,
  hashGhostContentFiles,
  resolveGhostContentPathSync,
  type GhostDirEntryKind,
} from './ghostContentTree.js';
import { readBoundedFileNoFollowSync, readBoundedFileNoFollowSyncWithStat } from '../utils/readBoundedFile.js';
import { buildCompactIconDataUrl, compactIconDataUrlForRemote } from './ghostIconCompaction.js';
import { checkSkillMdConsistency } from './skillSlot.js';
import {
  adoptContentInstall,
  createPluginInstanceRegistryStore,
  findBlockingInstance,
  findInstanceByContentRelId,
  findReusableInstance,
  parsePluginInstanceRegistryDocument,
  pluginInstanceRegistryPath,
  reconcileInstanceReceipt,
  type InstanceConfirmationEvidence,
  type PluginInstanceCensus,
  type PluginInstanceReceiptFact,
  type PluginInstanceRecord,
  type PluginInstanceRegistry,
  type PluginInstanceSource,
} from './pluginInstanceRegistry.js';
import {
  type NamespaceClassification,
  type NamespaceMigrationBasis,
} from './pluginNamespaceMigration.js';
import { confirmUnconfirmedInstances } from './pluginInstanceConfirmation.js';
import {
  createGhostBackgroundRefresh,
  type GhostBackgroundRefresh,
  type GhostBackgroundScan,
  type GhostScanState,
} from './ghostBackgroundRefresh.js';
import {
  commitPendingNamespaceMigration,
  namespaceCommitReceiptSnapshot,
  reconcilePendingNamespaceMigrations,
  type NamespaceCommitReceiptSnapshot,
} from './pluginNamespaceMigration.js';
import {
  collectRootInstallCensusCandidates,
  PluginInstanceRegistryService,
} from './pluginInstanceRegistryService.js';
import { LedgerBusy } from '../plugin-market/ledgerWriteLock.js';
import { acquireApprovalLockSync, withApprovalLock } from './ghostApprovalLock.js';
import {
  assertManagedPluginParentSync,
  type ApprovedPluginSkillSnapshot,
  approvedCindyModelActionsField,
  approvedHarnessesField,
  approvedByokModelRelayField,
  runtimeDefaultOnField,
  approvedFileOpenerExtensionsField,
  createGhostInstallReceipt,
  effectiveInstallOrigin,
  legacyFirstPartyEligibilityAfterUpdate,
  GhostInstallReceiptStore,
  hashApprovedSkillContent,
  isValidGhostSourceStateArchiveId,
  matchesUninstallApproval,
  readLegacyInstallTrust,
  type GhostInstallReceipt,
  type GhostInstallReceiptReadResult,
  type GhostPendingMutation,
} from './ghostInstallReceipt.js';
import { parseInstalledGhostManifest, readInstalledGhostManifestSnapshot } from '../installedGhostManifest.js';
import { LEGACY_SIMULATOR_ID, validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';
import { pluginDeclaresCapability, type PluginTaskCapability } from './taskCapability.js';
import {
  decodeGhostManualMarkdown,
  ghostManualLogicalPathForEntry,
} from './ghostManualValidation.js';
import { installedFileModeFromZip, isZipSymbolicLinkMode } from './ghostZipPermissions.js';

function approvedAutoToolsProjection(receipt: Pick<GhostInstallReceipt, 'approvedAutoTools' | 'manifest'>) {
  const approved = new Set(receipt.approvedAutoTools ?? []);
  const tools = declaredAutoApproveTools(receipt.manifest).filter((tool) => approved.has(tool));
  return tools.length > 0 ? { approvedAutoTools: tools } : {};
}

function approvedControlPointsProjection(receipt: Pick<GhostInstallReceipt, 'approvedControlPoints' | 'manifest'>) {
  const approved = new Set(receipt.approvedControlPoints ?? []);
  const points = declaredGhostControlPoints(receipt.manifest).filter((point) => !isGhostRuntimeControlPoint(point) && approved.has(point));
  return points.length > 0 ? { approvedControlPoints: points } : {};
}

export const MAX_BASIC_CINDY_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_NODE_CINDY_FILE_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES;
const MAX_GHOST_MANIFEST_BYTES = GHOST_MANIFEST_MAX_BYTES;

async function readRegularFileStableWithLimit(
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      throw new Error('source is not a regular file');
    }
    if (opened.size > maxBytes) {
      throw new Error(`source exceeds ${maxBytes} bytes`);
    }
    const bytes = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, null);
      if (bytesRead === 0) throw new Error('source file shrank while being read');
      offset += bytesRead;
    }
    const after = await handle.stat();
    const sameIdentity = after.isFile() &&
      after.size === opened.size &&
      after.mtimeMs === opened.mtimeMs &&
      after.ctimeMs === opened.ctimeMs &&
      ((opened.dev === 0 && opened.ino === 0) ||
        (after.dev === opened.dev && after.ino === opened.ino));
    if (!sameIdentity) throw new Error('source file changed while being read');
    return bytes;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
export const MAX_BASIC_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_NODE_UNCOMPRESSED_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES;
export const MAX_BASIC_ZIP_ENTRIES = 256;
export const MAX_NODE_ZIP_ENTRIES = PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES;
const DISABLED_MARKER_FILE = '.disabled';
export const TRUST_METADATA_FILE = '.cindy-trust.json';

function isZipSymbolicLink(entry: JSZip.JSZipObject): boolean {
  return isZipSymbolicLinkMode(entry.unixPermissions);
}

function relIdFromUpdatingBackupName(name: string): string | null {
  const match = /^\.cindy-updating-(.+)-[0-9a-f]{8}$/.exec(name);
  if (!match) return null;
  return pluginInstanceInstallRelId(match[1]);
}

export const CINDY_OFFICIAL_GHOST_TRUST: GhostTrustInfo = Object.freeze({
  level: 'cindy-official',
  publisherSigned: true,
  publisherVerified: true,
  reviewed: true,
  publisherName: 'Cindy Plugin Market',
});

export type GhostHostTrustOverride = 'cindy-official';

export function isCindyOfficialTrustInfo(
  trust: GhostTrustInfo | null | undefined,
): boolean {
  return (
    trust?.level === CINDY_OFFICIAL_GHOST_TRUST.level &&
    trust.publisherSigned === CINDY_OFFICIAL_GHOST_TRUST.publisherSigned &&
    trust.publisherVerified === CINDY_OFFICIAL_GHOST_TRUST.publisherVerified &&
    trust.reviewed === CINDY_OFFICIAL_GHOST_TRUST.reviewed &&
    trust.publisherName === CINDY_OFFICIAL_GHOST_TRUST.publisherName
  );
}

export function canUseGithubHostCredentials(
  ghost: Pick<InstalledGhost, 'manifest' | 'namespaceState' | 'approval'>,
): boolean {
  return ghost.approval?.state === 'approved' &&
    ghost.namespaceState !== 'pending' &&
    ghost.namespaceState !== 'unconfirmed' &&
    ghost.manifest.network?.secrets?.some(secret => secret.source === 'gh-cli') === true;
}

export function canUseGitlabHostCredentials(
  ghost: Pick<InstalledGhost, 'manifest' | 'namespaceState' | 'approval'>,
): boolean {
  return ghost.approval?.state === 'approved' &&
    ghost.namespaceState !== 'pending' &&
    ghost.namespaceState !== 'unconfirmed' &&
    ghost.manifest.network?.connections?.some(conn => conn.source === 'glab-cli') === true;
}

export function hasCindyOfficialTrustMetadata(dir: string): boolean {
  try {
    const bytes = readBoundedFileNoFollowSync(path.join(dir, TRUST_METADATA_FILE), 64 * 1024);
    if (bytes === null) return false;
    const raw = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    return isCindyOfficialTrustInfo(raw as unknown as GhostTrustInfo);
  } catch {
    return false;
  }
}

export interface GhostManagerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

function declaredReceiptManifest(receipt: GhostInstallReceipt): GhostManifest {
  return receipt.declaredDownloadHosts
    ? { ...receipt.manifest, network: { ...receipt.manifest.network, hosts: receipt.declaredDownloadHosts } }
    : receipt.manifest;
}

export interface ApprovedGhostInstallEvidence {
  simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
  packageSha256: string | null;
  approvedManifest: GhostManifest;
  declaredDownloadHosts?: readonly string[];
  legacyMigrated: boolean;
}

export interface InstalledGhostAppAuth {
  dir: string;
  manifest: GhostManifest;
  enabled: boolean;
  approval: { state: 'approved'; revision: string };
  packageSha256: string | null;
  uiCapabilityApproved?: true;
  approvedMessageActions?: string;
}

interface ParsedGhostPackage {
  unavailableUiResources?: true;
  manifest: GhostManifest;
  approvedManifest: GhostManifest;
  canonicalManifest: GhostManifest;
  localeResources: Record<string, GhostManifestLocaleResource>;
  unsupportedLegacySlots: string[];
  trust: GhostTrustInfo;
  packageSha256: string;
  rawManifestSha256: string;
  releasedLegacyDigestFormat: unknown;
  iconDataUrl?: string;
  allEntries: JSZip.JSZipObject[];
  prefix: string;
}

function withoutToolUi(manifest: GhostManifest): GhostManifest {
  return { ...manifest, mcpApps: { ...(manifest.mcpApps as Record<string, unknown>), ui: undefined } };
}

function cloneParsedGhostPackage(parsed: ParsedGhostPackage): ParsedGhostPackage {
  const { allEntries, ...metadata } = parsed;
  return { ...structuredClone(metadata), allEntries };
}

export interface InstalledGhostTargetFacts {
  dir: string;
  instanceKey: string;
  enabled: boolean;
  manifest: GhostManifest;
  approval: { state: 'approved'; revision: string };
  approvedControlPoints?: GhostControlPointId[];
  namespaceState: PluginInstanceRecord['namespaceState'];
  namespace?: string | null;
}

export interface GhostManagerOptions {
  sourcesForInstance?: (record: PluginInstanceRecord, receipt: PluginInstanceReceiptFact | null | undefined) =>
    Pick<InstalledGhost, 'publishingSource' | 'installationSource' | 'defaultSidebarPlacement' | 'organizationAdopted'>;
  prepareListingSources?: () => {
    project: NonNullable<GhostManagerOptions['sourcesForInstance']>;
    isCurrent: () => boolean;
  };
  getRootDir: () => string;
  getRootDirForRead?: () => string | null;
  getStateDir?: () => string;
  getOwnerContextKey?: () => string;
  now?: () => number;
  onChanged?: (ghosts: InstalledGhost[]) => void;
  getLocale?: () => string;
  isTrustedBundledId?: (id: string) => boolean;
  prepareTrustedBundledIds?: () => (id: string) => boolean;
  wasBuiltinSeeded?: (id: string) => boolean;
  isTokenBrokerAuthorized?: (manifest: GhostManifest) => boolean;
  classifyPendingNamespace?: (
    ghostId: string,
    marketSyncCompleted?: boolean,
  ) => NamespaceClassification;
  readUnconfirmedConfirmationEvidence?: (
    record: PluginInstanceRecord,
  ) => InstanceConfirmationEvidence | null | undefined;
  captureLegacyFirstPartyEligibility?: (ghostId: string, approvedPackageSha256: string) => boolean;
  isNamespaceMigrationBusy?: (ghostId: string) => boolean;
  marketIdentityForInstance?: (instance: {
    ghostId: string;
    contentRelId: string;
    namespace: string | null;
    packageSha256: string | null;
  }) => { pluginId: string } | null;
  marketIdentityForScan?: () => NonNullable<GhostManagerOptions['marketIdentityForInstance']>;
  canReclaimLegacyBareInstance?: (input: { ghostId: string; namespace: string; pluginId: string }) => boolean;
  canResumePendingResidentOffline?: (ghostId: string) => boolean;
  onResumePendingResidentOffline?: (ghost: InstalledGhost) => void;
  preparePendingResidentForMigration?: (ghostId: string) => Promise<boolean>;
  onPendingResidentMigrationDeferred?: (ghostId: string) => void;
  onPendingResidentMigrationSettled?: (ghostId: string, committed: boolean) => void;
  onNamespaceCommitted?: (ghostId: string, namespace: string | null) => void;
  beforeNamespaceCommit?: (ghostId: string, namespace: string | null) => void;
  onArchiveSourceState?: (fromPart: string, archivePart: string) => Promise<void>;
  onCommittedSourceArchive?: (archivePart: string) => Promise<void>;
  onUninstallSourceState?: (fromPart: string, context: GhostUninstallStateContext) => Promise<boolean | void>;
  isTrustedBundledSource?: (id: string, sourceDir: string) => boolean;
  recordBuiltinTombstone?: (id: string) => void;
  clearBuiltinTombstone?: (id: string) => void;
  trustRegistry?: GhostTrustRegistry;
  log?: GhostManagerLogger;
  mutateSnapshot?: ConstructorParameters<typeof GhostInstallReceiptStore>[1];
  renameRetry?: { enabled?: boolean; delaysMs?: readonly number[] };
}

const TRANSIENT_RENAME_ERROR_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
export const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 3000, 3000];
const MANAGED_ROOT_RECHECK_MS = 1000;
const MAX_REGISTRY_READ_BYTES = 0x7fff_ffff;

export const RENAME_RETRY_EXHAUSTED_HINT = '文件可能被安全软件或其它程序占用,请稍后重试';

const STARTUP_UNINSTALL_CLEANUP_PENDING = {
  code: 'uninstall-startup-cleanup-pending',
  reason: '上次卸载尚未完成。Cindy 会在下次启动时继续清理，清理完成后可重新安装',
} as const;

export type InstallRejection =
  | { code: 'source-not-found'; reason: string }
  | { code: 'file-invalid'; reason: string }
  | { code: 'host-unsupported'; reason: string }
  | { code: 'already-installed'; reason: string }
  | { code: 'not-installed'; reason: string }
  | { code: 'command-conflict'; reason: string }
  | { code: 'state-changed'; reason: string }
  | { code: 'namespace-migration-pending'; reason: string }
  | { code: 'uninstall-cleanup-pending'; reason: string }
  | { code: 'uninstall-startup-cleanup-pending'; reason: string }
  | {
      code: 'io';
      reason: string;
      rollbackFailed?: boolean;
    };

export interface GhostPackageCommitPreparation {
  commit(): void;
  rollback(): void;
}

export type UninstallRejection =
  | { code: 'feature-retired'; reason: string }
  | { code: 'invalid-id'; reason: string }
  | { code: 'not-installed'; reason: string }
  | { code: 'approval-required'; reason: string }
  | { code: 'io'; reason: string };

export type UninstallResult = { ok: true } | { rejection: UninstallRejection };

export interface GhostUninstallOptions {
  notify?: boolean;
  assertCurrent?: () => void;
  confirmedPackage?: { approval: string; fingerprint?: string; assertCurrent(): void };
  cleanupPrivateState?: true;
  recordBuiltinTombstone?: boolean;
}

export interface GhostUninstallStateContext {
  readonly cleanupPrivateState: boolean;
  assertCurrent(): void;
}

type GhostPendingUninstall = Extract<GhostPendingMutation, { kind: 'uninstall' }>;

function uninstallTrashPath(installDir: string, trashId: string): string {
  return path.join(path.dirname(installDir), '.cindy-uninstall-' + trashId);
}

export interface LegacyGhostApprovalProjection {
  manifest: GhostManifest;
  enabled: boolean;
  trust: GhostTrustInfo;
  localeResources: Record<string, GhostManifestLocaleResource>;
  iconDataUrl?: string;
  skillContentSha256: Record<string, string>;
}

export function hashLegacyGhostApprovalProjection(
  projection: LegacyGhostApprovalProjection,
): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        manifest: projection.manifest,
        enabled: projection.enabled,
        trust: projection.trust,
        localeResources: projection.localeResources,
        iconDataUrl: projection.iconDataUrl ?? null,
        skillContentSha256: projection.skillContentSha256,
      }),
    )
    .digest('hex');
}

function sameLegacyApprovalDirectoryIdentity(expected: fs.Stats, current: fs.Stats): boolean {
  if (!current.isDirectory() || current.isSymbolicLink()) return false;
  if (expected.dev !== 0 || expected.ino !== 0 || current.dev !== 0 || current.ino !== 0) {
    return expected.dev === current.dev && expected.ino === current.ino;
  }
  return expected.birthtimeMs === current.birthtimeMs && expected.ctimeMs === current.ctimeMs;
}

function sameLegacyApprovalCanonicalPath(left: string, right: string): boolean {
  const fold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  return fold(path.resolve(left)) === fold(path.resolve(right));
}

function assertStableLegacyApprovalDirectory(
  dir: string,
  expectedStats: fs.Stats,
  expectedRealPath: string,
): void {
  const currentStats = fs.lstatSync(dir);
  const currentRealPath = fs.realpathSync(dir);
  if (
    !sameLegacyApprovalDirectoryIdentity(expectedStats, currentStats) ||
    !sameLegacyApprovalCanonicalPath(expectedRealPath, currentRealPath)
  ) {
    throw new Error('legacy approval directory changed while reading');
  }
}

function readLegacyDisabledMarkerForApproval(dir: string): boolean {
  const marker = path.join(dir, DISABLED_MARKER_FILE);
  try {
    const kind = classifyGhostDirEntrySync(marker);
    if (kind === 'file') return true;
    throw new Error('legacy disabled marker is not a regular file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function readLegacyLocaleResourcesForApproval(
  dir: string,
  realDir: string,
  manifest: GhostManifest,
): Record<string, GhostManifestLocaleResource> {
  const resources: Record<string, GhostManifestLocaleResource> = {};
  for (const localePath of Object.values(manifest.locales ?? {})) {
    if (!localePath) continue;
    const absPath = resolveGhostContentPathSync(dir, localePath, {
      expect: 'file',
      label: 'legacy locale',
    });
    const bytes = readBoundedFileNoFollowSync(absPath, GHOST_LOCALE_MAX_BYTES, {
      containWithin: realDir,
    });
    if (bytes === null) throw new Error(`legacy locale missing or oversized: ${localePath}`);
    let raw: unknown;
    try {
      raw = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      throw new Error(
        `legacy locale is not valid JSON: ${localePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const validated = validateGhostManifestLocaleResource(raw, manifest);
    if (!validated.ok) throw new Error(`legacy locale invalid: ${localePath}`);
    resources[localePath] = validated.resource;
  }
  return resources;
}

function readLegacyIconDataUrlForApproval(
  dir: string,
  realDir: string,
  manifest: GhostManifest,
): string | undefined {
  if (manifest.icon === undefined) return undefined;
  try {
    const iconPath = resolveGhostContentPathSync(dir, manifest.icon, {
      expect: 'file',
      label: 'legacy icon',
    });
    const bytes = readBoundedFileNoFollowSync(iconPath, GHOST_ICON_MAX_BYTES, {
      containWithin: realDir,
    });
    if (bytes === null) return undefined;
    return buildIconDataUrl(manifest.icon, bytes) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function readLegacyGhostApprovalProjection(
  dir: string,
  id: string,
): Promise<{ projection: LegacyGhostApprovalProjection; sha256: string }> {
  const dirStats = fs.lstatSync(dir);
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
    throw new Error('legacy approval source is not a real directory');
  }
  const realDir = fs.realpathSync(dir);
  assertStableLegacyApprovalDirectory(dir, dirStats, realDir);
  const manifestPath = resolveGhostContentPathSync(dir, GHOST_MANIFEST_FILE, {
    expect: 'file',
    label: 'legacy manifest',
  });
  const rawBytes = readBoundedFileNoFollowSync(manifestPath, GHOST_MANIFEST_MAX_BYTES, {
    containWithin: realDir,
  });
  if (rawBytes === null) throw new Error('legacy manifest is missing or oversized');
  let raw: unknown;
  try {
    raw = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    throw new Error(`invalid manifest JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const validated = parseInstalledGhostManifest(raw);
  if (!validated.ok) throw new Error(`invalid manifest: ${validated.reason}`);
  if (validated.manifest.id !== id) throw new Error('manifest id != install dir name');

  const trust: GhostTrustInfo = readLegacyInstallTrust(dir) ?? {
    level: 'unverified',
    publisherSigned: false,
    publisherVerified: false,
    reviewed: false,
  };
  const projection: LegacyGhostApprovalProjection = {
    manifest: validated.manifest,
    enabled: !readLegacyDisabledMarkerForApproval(dir),
    trust,
    localeResources: readLegacyLocaleResourcesForApproval(dir, realDir, validated.manifest),
    skillContentSha256: await hashApprovedSkillContent(validated.manifest, dir),
  };
  const iconDataUrl = readLegacyIconDataUrlForApproval(dir, realDir, validated.manifest);
  if (iconDataUrl !== undefined) projection.iconDataUrl = iconDataUrl;
  assertStableLegacyApprovalDirectory(dir, dirStats, realDir);
  return { projection, sha256: hashLegacyGhostApprovalProjection(projection) };
}

export interface GhostExclusiveMutation {
  setEnabled: GhostManager['setEnabled'];
  writeDisabledMarker(id: string): void;
  publishTrustedBundledSeed(
    id: string,
    sourceDir: string,
    options: {
      disabled: boolean;
      assertCurrent?: () => void;
      installedRelId?: string;
      trust?: typeof CINDY_OFFICIAL_GHOST_TRUST;
    },
  ): Promise<void>;
  approveTrustedBundledInstall(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string; beforeChange?: () => Promise<void>; assertCurrent?: () => void },
  ): Promise<boolean>;
  removeInstallApproval(id: string): Promise<boolean>;
  uninstall(id: string, options?: GhostUninstallOptions): Promise<UninstallResult>;
}

export function ghostManifestHostUnsupportedReason(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.schemaVersion === 'number' &&
    Number.isInteger(record.schemaVersion) &&
    record.schemaVersion > 3
  ) {
    return `插件使用了更新的清单格式(schemaVersion ${record.schemaVersion})`;
  }
  return null;
}

function canTakeBareKey(
  registry: PluginInstanceRegistry,
  ghostId: string,
  allowInactiveRootHolder: boolean,
): boolean {
  const holders = Object.values(registry.instances).filter((record) =>
    record.instanceKey === ghostId || record.contentRelId === ghostId);
  if (holders.length === 0) return true;
  return allowInactiveRootHolder && holders.every((record) => !record.active && record.namespace === null);
}

type NavIconSources = Pick<InstalledGhost, 'navIconDataUrl' | 'navIconStaticDataUrl' | 'navIconPlaybackDurationMs'>;

export class GhostManager {
  private readonly navIcons = new Map<string, { stamp: string; icons: NavIconSources }>();
  private readonly notificationIndex = new GhostNotificationIndex({
    roots: () => this.managedRootDirs(),
    scan: () => this.listAsync(),
  });
  private readonly receiptStore: GhostInstallReceiptStore;
  private readonly retirements = new FeatureRetirementStore(() => this.receiptStore.rootDir());
  private ownerContextKey: string;
  private mutationTail: Promise<void> = Promise.resolve();
  private completedMutations = 0;
  private parsedPackageCache: {
    manifestSource?: 'stored-release';
    packageSha256: string;
    locale: string | undefined;
    trustRegistry: string;
    expiresAt: number;
    parsed: ParsedGhostPackage;
  } | null = null;
  private activeMutationContext: {
    ownerContextKey: string;
    contentRoot: string;
    stateRoot: string;
  } | null = null;
  private readonly contendedUninstalls = new Map<string, string>();
  private readonly untrustedApprovals = new Set<string>();
  private readonly recoveryBlockedApprovalNamespaces = new Set<string>();
  private readonly pendingRecoverySideEffects = new Set<Promise<void>>();
  private readonly pendingMutationRecoveries = new Set<string>();
  private recoveryRetry: Promise<void> | null = null;
  private readonly instanceRegistryService = new PluginInstanceRegistryService({
    ensureOwner: () => this.ensureCurrentOwnerContextSync(),
    registryStore: () => this.instanceRegistryStore(),
    listContentEntries: () => this.listContentEntries(),
    isPresenceUnknown: (relId) => this.isContentPresenceUnknown(relId),
    receiptFact: (relId) => this.receiptFact(relId),
    censusCandidates: () => collectRootInstallCensusCandidates({
      contentRoot: this.contentRootDir(),
      readApproval: (relId) => this.readApproval(relId),
      listPendingMutationIds: () => this.receiptStore.listPendingMutationIdsSync(),
      readPendingMutation: (id) => this.receiptStore.readPendingMutationSync(id),
      readRecoveryApproval: (id) => this.receiptStore.readForRecovery(id),
      recoveryEntryKind: (absPath) => this.recoveryEntryKind(absPath),
    }),
    readApproval: (relId) => this.readApproval(relId),
    captureInstalledLegacy: (ghostId, packageSha256) =>
      this.options.captureLegacyFirstPartyEligibility?.(ghostId, packageSha256) === true,
    recordLegacyEligibility: (relId, revision) => {
      this.receiptStore.captureLegacyFirstPartyEligibilitySync(relId, revision);
    },
    marketIdentityForInstance: (instance) => this.options.marketIdentityForInstance?.(instance) ?? null,
    marketIdentityForScan: () => this.options.marketIdentityForScan?.()
      ?? ((instance) => this.options.marketIdentityForInstance?.(instance) ?? null),
    log: {
      warn: (message, meta) => { this.options.log?.warn(message, meta); },
    },
  });

  private isolationKey(id: string): string {
    return `${this.receiptStore.rootDir()}\u0000${id}`;
  }

  private async renameManagedDir(
    from: string,
    to: string,
    stage: string,
    id: string,
    beforeAttempt?: () => void,
  ): Promise<void> {
    const retry = this.options.renameRetry;
    const enabled = retry?.enabled ?? process.platform === 'win32';
    const delays = enabled ? (retry?.delaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS) : [];
    for (let attempt = 0; ; attempt += 1) {
      beforeAttempt?.();
      try {
        await fs.promises.rename(from, to);
        if (attempt > 0) {
          this.options.log?.info?.('ghost transaction rename succeeded after transient retry', {
            id, stage, attempts: attempt + 1,
          });
        }
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = Boolean(code && TRANSIENT_RENAME_ERROR_CODES.has(code));
        if (transient && delays.length > 0 && attempt >= delays.length) {
          this.options.log?.warn('ghost transaction rename retry exhausted', {
            id, stage, code, attempts: attempt + 1,
          });
          (error as Error).message = `${(error as Error).message};${RENAME_RETRY_EXHAUSTED_HINT}`;
          throw error;
        }
        if (attempt >= delays.length || !transient) throw error;
        this.options.log?.warn('ghost transaction rename hit transient error; retrying', {
          id, stage, code, attempt: attempt + 1, delayMs: delays[attempt],
        });
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
  }

  private archiveHandlers?: {
    captureArchiveAdmission(): () => void;
    settleMarketReplacement(relId: string, change: MarketRouteChange, revision: string, check: () => void): void;
    onArchiveSourceState(from: string, to: string, check?: () => void): Promise<void>;
    onCommittedSourceArchive(id: string, check?: () => void): Promise<void>;
  };
  configureSourceArchive(handlers: NonNullable<GhostManager['archiveHandlers']>) {
    this.archiveHandlers = handlers;
  }
  private settleMarketReplacement(id: string, change: MarketRouteChange, receipt: GhostInstallReceipt, check?: () => void) {
    if (!this.archiveHandlers) throw new Error('Market replacement recovery requires admission');
    if (change.next) {
      const snapshot = readInstalledGhostManifestSnapshot(this.contentPath(id), MAX_GHOST_MANIFEST_BYTES);
      if (!snapshot.ok || snapshot.snapshot.rawManifestSha256 !== change.next.rawManifestSha256 ||
          change.next.version !== receipt.manifest.version) throw new Error('Market receipt or manifest changed');
    }
    this.archiveHandlers.settleMarketReplacement(id, change, receipt.revision, check ?? this.archiveHandlers.captureArchiveAdmission());
  }
  private moveSourceState(from: string, to: string, check?: () => void) {
    return this.archiveHandlers ? this.archiveHandlers.onArchiveSourceState(from, to, check) : this.options.onArchiveSourceState!(from, to);
  }
  private settleSourceArchive(id: string, check?: () => void) {
    return this.archiveHandlers ? this.archiveHandlers.onCommittedSourceArchive(id, check) : this.options.onCommittedSourceArchive?.(id);
  }

  constructor(private readonly options: GhostManagerOptions) {
    this.receiptStore = new GhostInstallReceiptStore(
      () => this.stateRootDir(),
      this.options.mutateSnapshot,
    );
    const { contentRoot, stateRoot } = this.resolvePhysicalRoots();
    this.assertDisjointRoots(contentRoot, stateRoot);
    this.ownerContextKey = this.ownerContextKeyForRoots(contentRoot, stateRoot);
    this.recoverInterruptedMutationsSync();
  }

  private resolveContentRoot(): string {
    return this.resolvePhysicalRoots().contentRoot;
  }

  private resolveStateRoot(): string {
    return this.resolvePhysicalRoots().stateRoot;
  }

  private resolvePhysicalRoots(force = false, rootDir = this.options.getRootDir()): { contentRoot: string; stateRoot: string } {
    const key = this.managedRootInputKey(rootDir);
    const now = this.options.now?.() ?? Date.now();
    const cached = this.physicalRoots;
    if (
      !force &&
      cached &&
      cached.key === key &&
      now - cached.checkedAt < MANAGED_ROOT_RECHECK_MS &&
      this.isStillRealDir(cached.contentRoot) &&
      this.isStillRealDir(cached.stateRoot)
    ) {
      return cached;
    }
    const contentRoot = this.assertManagedRootPath(
      path.resolve(rootDir),
      'ghost content root',
    );
    const stateRoot = this.options.getStateDir
      ? this.assertManagedRootPath(
          path.resolve(this.options.getStateDir()),
          'ghost approval state root',
        )
      : this.assertManagedRootPath(
          path.join(path.dirname(contentRoot), `${path.basename(contentRoot)}-install-state`),
          'ghost approval state root',
        );
    this.physicalRoots = { key, checkedAt: now, contentRoot, stateRoot };
    return this.physicalRoots;
  }

  private isStillRealDir(root: string): boolean {
    try {
      return classifyGhostDirEntrySync(root) === 'directory';
    } catch {
      return false;
    }
  }

  private managedRootInputKey(root: string): string {
    const rootDir = path.resolve(root);
    const stateDir = this.options.getStateDir ? path.resolve(this.options.getStateDir()) : '';
    return `${this.options.getOwnerContextKey?.() ?? ''}\u0000${rootDir}\u0000${stateDir}`;
  }

  private physicalRoots: {
    key: string;
    checkedAt: number;
    contentRoot: string;
    stateRoot: string;
  } | null = null;

  private activeReadRoots: { ownerContextKey: string; contentRoot: string; stateRoot: string } | null = null;
  private readOnlyRegistryView: { registry: PluginInstanceRegistry; blocked: boolean } | null = null;

  private withResolvedReadRootsSync<T>(run: (roots: { contentRoot: string; stateRoot: string }) => T): T {
    const roots = this.ensureCurrentOwnerContextSync();
    const ownerKey = this.ownerContextKey;
    const previous = this.activeReadRoots;
    this.activeReadRoots = { ownerContextKey: ownerKey, ...roots };
    try {
      return run(roots);
    } finally {
      this.activeReadRoots =
        previous && previous.ownerContextKey === this.ownerContextKey ? previous : null;
    }
  }

  private contentRootDir(): string {
    if (this.activeMutationContext) return this.activeMutationContext.contentRoot;
    if (this.activeReadRoots && this.activeReadRoots.ownerContextKey === this.ownerContextKey) {
      return this.activeReadRoots.contentRoot;
    }
    return this.resolveContentRoot();
  }

  private contentPath(relId: string): string {
    const root = this.contentRootDir();
    const parts = relId.split('/');
    if (parts.length > 1) {
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = path.join(parent, part);
        try {
          if (classifyGhostDirEntrySync(parent) !== 'directory') {
            throw new Error('plugin namespace parent is not a real directory');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    return path.join(root, ...parts);
  }

  private instanceRegistryStore() {
    return createPluginInstanceRegistryStore(pluginInstanceRegistryPath(this.stateRootDir()));
  }

  private readonly unavailableContentRoots = new Set<string>();

  isInstallationScanComplete(): boolean {
    return this.unavailableContentRoots.size === 0;
  }

  private isContentPresenceUnknown(relId: string): boolean {
    return [...this.unavailableContentRoots].some((root) => relId === root || relId.startsWith(root + '/'));
  }

  private listContentEntries(root = this.contentRootDir()): Array<{ relId: string; dir: string }> {
    this.unavailableContentRoots.clear();
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const listed = this.listManagedInstallDirs(root);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === PLUGIN_NS_INSTALL_ROOT) continue;
      const dir = path.join(root, entry.name);
      try {
        if (classifyGhostDirEntrySync(dir) !== 'directory') continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        this.unavailableContentRoots.add(entry.name);
        continue;
      }
      if (!isValidGhostId(entry.name)) {
        this.options.log?.warn('ghost dir skipped: invalid directory id', { dir });
        continue;
      }
      listed.push({ relId: entry.name, dir });
    }
    return listed;
  }

  private receiptFact(
    relId: string,
    recovery = this.receiptStore.read(relId),
  ): PluginInstanceReceiptFact | null | undefined {
    if (recovery.state === 'invalid') return undefined;
    if (recovery.state !== 'approved') return null;
    const receipt = recovery.receipt;
    return {
      ghostId: receipt.id,
      ...(receipt.simulatorPreviousRelId ? { simulatorPreviousRelId: receipt.simulatorPreviousRelId } : {}),
      hasNamespace: hasDeliveryNamespace(receipt),
      namespace: hasDeliveryNamespace(receipt) ? receipt.namespace ?? null : null,
      revision: receipt.revision,
      packageSha256: receipt.packageSha256 ?? null,
      ...(receipt.installOrigin === 'agent-forge' ? { installOrigin: 'agent-forge' } : {}),
    };
  }

  private syncInstanceRegistry(): PluginInstanceRegistry {
    return this.instanceRegistryService.sync();
  }

  private instanceRecordForAddress(id: string): PluginInstanceRecord | null {
    const view = this.readOnlyRegistryView;
    if (view) return view.blocked ? null : this.instanceRegistryService.recordIn(view.registry, id);
    return this.instanceRegistryService.recordForAddress(id);
  }

  private registryBlockedForReaders(): boolean {
    return this.readOnlyRegistryView?.blocked ?? this.instanceRegistryService.isBlocked();
  }

  readInstanceForContent(relId: string): Readonly<PluginInstanceRecord> | null {
    this.ensureCurrentOwnerContextSync();
    const record = this.instanceRecordForAddress(relId);
    if (this.instanceRegistryService.isBlocked()) throw new Error('Plugin instance registry is unavailable');
    return record?.contentRelId === relId ? { ...record } : null;
  }

  assertContributionReadAvailable(ghostId?: string): void {
    this.ensureCurrentOwnerContextSync();
    const registry = this.instanceRegistryStore().read();
    if (registry.kind !== 'ok' && registry.kind !== 'missing') {
      throw new Error('plugin instance registry is ' + registry.kind);
    }
    if (registry.kind === 'ok' && Object.values(registry.registry.instances).some((record) =>
      record.active && (!ghostId || record.ghostId === ghostId) &&
      this.hasPendingMutationJournal(record.contentRelId))) {
      throw new Error('plugin installation is changing');
    }
    const entries = this.listContentEntries();
    if (!this.isInstallationScanComplete()) throw new Error('plugin installation state is unavailable');
    for (const { relId, dir } of entries) {
      const identity = parsePluginInstallRelId(relId);
      if (!identity || (ghostId && identity.ghostId !== ghostId)) continue;
      if (this.hasPendingMutationJournal(relId)) throw new Error('plugin installation is changing');
      const approval = this.readApproval(relId);
      if (approval.state === 'invalid') throw new Error('plugin approval evidence is unavailable');
      if (approval.state === 'approved') continue;
      try {
        const manifestPath = resolveGhostContentPathSync(dir, GHOST_MANIFEST_FILE, {
          expect: 'file', label: 'installed manifest',
        });
        const bytes = readBoundedFileNoFollowSync(manifestPath, MAX_GHOST_MANIFEST_BYTES);
        const parsed = bytes && parseInstalledGhostManifest(JSON.parse(bytes.toString('utf8')));
        if (!parsed || !parsed.ok || parsed.manifest.id !== identity.ghostId) {
          throw new Error('invalid manifest');
        }
      } catch {
        throw new Error('plugin manifest evidence is unavailable');
      }
    }
  }


  private instanceProjection(relId: string, ghostId: string, approval: GhostInstallReceiptReadResult,
    sources = this.options.sourcesForInstance,
    registry = this.instanceRegistryService.isBlocked() ? null : this.instanceRegistryService.current()): {
    instanceKey?: string;
    publishingSource?: InstalledGhost['publishingSource'];
    installationSource?: InstalledGhost['installationSource'];
    defaultSidebarPlacement?: InstalledGhost['defaultSidebarPlacement'];
    organizationAdopted?: InstalledGhost['organizationAdopted'];
    namespace?: string | null;
    namespaceState?: PluginInstanceRecord['namespaceState'];
  } {
    if (!registry) return {};
    const record = findInstanceByContentRelId(registry, relId);
    if (!record || record.ghostId !== ghostId) return {};
    const fact = this.receiptFact(relId, approval);
    const projected = sources?.(record, fact && approval.state === 'approved'
      ? { ...fact, installOrigin: approval.receipt.installOrigin } : fact);
    const source = projected?.installationSource;
    return {
      instanceKey: record.instanceKey,
      ...projected,
      ...(source?.kind === 'market' && approval.state === 'approved' && approval.receipt.trust?.level === 'cindy-official'
        ? { installationSource: { kind: 'official' as const } } : {}),
      namespaceState: record.namespaceState,
      ...(record.namespaceState === 'confirmed' || record.namespaceState === 'unconfirmed'
        ? { namespace: record.namespace } : {}),
    };
  }

  private storageKeyForContent(relId: string): string {
    const record = this.instanceRegistryService.isBlocked() ? undefined : findInstanceByContentRelId(this.syncInstanceRegistry(), relId);
    return record?.instanceKey ?? pluginInstallStoragePart(relId);
  }

  private planInstancePlacement(
    registry: PluginInstanceRegistry,
    ghostId: string,
    namespace: string | null,
    source?: PluginInstanceSource,
    pluginId?: string | null,
    userConfirmedBareReclaim = false,
  ):
    | { kind: 'blocked'; relId: string; reason: string }
    | { kind: 'ok'; instanceKey: string; relId: string } {
    const relId = pluginNewInstallRelId(createPluginLogicalIdentity(namespace, ghostId));
    const instanceKey = pluginInstallStoragePart(relId);
    if (!this.instanceRegistryService.isBlocked()) {
      const blocker = findBlockingInstance(registry, ghostId, namespace);
      if (blocker && blocker.namespaceState !== 'pending') {
        return { kind: 'blocked', relId: blocker.contentRelId, reason: '意识 ' + ghostId + ' 已装入' };
      }
      const reusable = findReusableInstance(registry, { ghostId, namespace, source, pluginId });
      if (reusable) return { kind: 'ok', instanceKey: reusable.instanceKey, relId: reusable.contentRelId };
      if (namespace !== null && source === 'market' && pluginId &&
          canTakeBareKey(registry, ghostId, userConfirmedBareReclaim) &&
          (userConfirmedBareReclaim ||
            this.options.canReclaimLegacyBareInstance?.({ ghostId, namespace, pluginId }) === true)) {
        return { kind: 'ok', instanceKey: ghostId, relId: ghostId };
      }
    }
    return { kind: 'ok', instanceKey, relId };
  }

  plannedForgeInstanceKey(ghostId: string, namespace: string | null): string | null {
    this.ensureCurrentOwnerContextSync();
    const placement = this.planInstancePlacement(this.syncInstanceRegistry(), ghostId, namespace, 'agent-forge');
    return placement.kind === 'ok' ? placement.instanceKey : null;
  }

  bareLibraryOffer(ghostId: string, namespace: string | null): 'available' | 'in-use' | 'unavailable' {
    this.ensureCurrentOwnerContextSync();
    const registry = this.syncInstanceRegistry();
    if (this.instanceRegistryService.isBlocked()) return 'unavailable';
    const holders = Object.values(registry.instances).filter((record) =>
      record.instanceKey === ghostId || record.contentRelId === ghostId);
    if (holders.some((record) => !record.active && record.namespace !== null && record.namespace !== namespace)) {
      return 'unavailable';
    }
    if (holders.some((record) => record.active)) return 'in-use';
    try {
      return fs.lstatSync(this.contentPath(ghostId), { throwIfNoEntry: false }) === undefined ? 'available' : 'in-use';
    } catch {
      return 'unavailable';
    }
  }

  canOfferBareReclaim(ghostId: string, namespace: string, pluginId: string): boolean {
    this.ensureCurrentOwnerContextSync();
    const registry = this.syncInstanceRegistry();
    if (this.instanceRegistryService.isBlocked()) return false;
    if (findReusableInstance(registry, { ghostId, namespace, source: 'market', pluginId })) return false;
    if (!canTakeBareKey(registry, ghostId, true)) return false;
    try {
      return fs.lstatSync(this.contentPath(ghostId), { throwIfNoEntry: false }) === undefined;
    } catch {
      return false;
    }
  }

  private publishInstalledInstance(record: PluginInstanceRecord): void {
    try {
      this.instanceRegistryService.publish(record);
    } catch (error) {
      this.options.log?.warn('plugin instance registry publish failed after install commit', {
        instanceKey: record.instanceKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private confirmRecordedNamespace(
    relOrKey: string,
    namespace: string | null,
    revision: string,
    packageSha256: string | null,
  ): boolean {
    try {
      return this.instanceRegistryService.confirmNamespace(relOrKey, namespace, revision, packageSha256);
    } catch (error) {
      this.options.log?.warn('plugin instance registry confirm failed after namespace commit', {
        instanceKey: relOrKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }


  private persistedNamespaceFields(
    opts: { namespace?: string | null },
    existing: { namespace?: string | null } | null,
  ): { namespace: string | null } | Record<string, never> {
    if (hasDeliveryNamespace(opts)) {
      return { namespace: opts.namespace ?? null };
    }
    if (existing && hasDeliveryNamespace(existing)) {
      return { namespace: existing.namespace };
    }
    return existing === null ? { namespace: null } : {};
  }


  ensureNamespaceMigrationCensus(): PluginInstanceCensus | null {
    return this.instanceRegistryService.ensureCensus();
  }

  isInstanceRegistryBlocked(): boolean {
    return this.instanceRegistryService.isBlocked();
  }

  private async resolvePendingNamespaceInstall(
    ghostId: string,
    requestedNamespace: string | null,
  ): Promise<{ kind: 'proceed' } | { kind: 'already-installed' } | { kind: 'wait'; reason: string }> {
    const registry = this.syncInstanceRegistry();
    if (!this.instanceRegistryService.isBlocked()) {
      const blocker = findBlockingInstance(registry, ghostId, requestedNamespace);
      if (blocker?.namespaceState === 'pending') {
        return { kind: 'wait', reason: 'namespace migration is pending' };
      }
      if (blocker) return { kind: 'already-installed' };
    }
    return { kind: 'proceed' };
  }

  async reconcilePendingRootNamespaces(marketSyncCompleted: boolean, refresh?: GhostBackgroundRefresh): Promise<void> {
    await reconcilePendingNamespaceMigrations({
      ensureCensus: () => this.ensureNamespaceMigrationCensus(),
      ownerContextKey: () => this.currentOwnerContextKey(),
      preparePendingResident: this.options.preparePendingResidentForMigration,
      onPendingResidentDeferred: this.options.onPendingResidentMigrationDeferred,
      onPendingResidentMigrationSettled: this.options.onPendingResidentMigrationSettled,
      readApproval: (ghostId) => this.readApproval(ghostId),
      classify: this.options.classifyPendingNamespace,
      commit: (ghostId, namespace, basis, expectedReceipt) =>
        this.commitPendingNamespace(ghostId, namespace, basis, expectedReceipt),
      confirmUnconfirmed: () => this.confirmUnconfirmedInstances(refresh),
      log: this.options.log,
    }, marketSyncCompleted);
  }


  async confirmUpdatedInstanceNamespace(ghost: InstalledGhost, replacementPluginId?: string): Promise<InstalledGhost> {
    if (ghost.namespaceState !== 'unconfirmed') return ghost;
    const instanceKey = installedGhostStoragePart(ghost);
    await this.confirmUnconfirmedInstances(undefined, instanceKey, replacementPluginId);
    return this.findInstalledInstance(instanceKey) ?? ghost;
  }

  private async confirmUnconfirmedInstances(refresh?: GhostBackgroundRefresh, instanceKey?: string, replacementPluginId?: string): Promise<void> {
    const result = await confirmUnconfirmedInstances({
      readEvidence: this.options.readUnconfirmedConfirmationEvidence,
      isBlocked: () => this.instanceRegistryService.isBlocked(),
      sync: () => this.syncInstanceRegistry(),
      prepare: refresh ? () => refresh.registry() : undefined,
      ownerContextKey: () => this.currentOwnerContextKey(),
      readApproval: (relId) => this.readApproval(relId),
      orphanPendingNamespace: (record, approval) => {
        if (approval.state !== 'approved') return undefined;
        if (hasDeliveryNamespace(approval.receipt)) return { namespace: approval.receipt.namespace ?? null };
        const classification = this.options.classifyPendingNamespace?.(record.ghostId, true);
        if (classification?.kind !== 'commit' || classification.basis === 'forge-current-org' ||
            classification.basis === 'manual-after-sync' || classification.basis === 'builtin') return undefined;
        return { namespace: classification.namespace };
      },
      log: this.options.log,
      runExclusive: (body) => this.runExclusiveMutation(body),
      contentPath: (relId) => this.contentPath(relId),
      writeReceipt: (relId, receipt) => this.receiptStore.write(receipt, {
        skillSourceDir: this.contentPath(relId),
        requireSkillSnapshot: false,
        relId,
      }),
      writeRegistry: (registry) => {
        this.instanceRegistryStore().write(registry);
        this.instanceRegistryService.replaceCache(registry);
      },
    }, instanceKey, replacementPluginId);
    if (result.mutationFailures > 0) {
      throw new Error('plugin instance namespace confirmation failed');
    }
    if (result.unresolvedPending > 0) {
      this.options.log?.warn('pending plugin instances await namespace evidence', {
        pendingCount: result.unresolvedPending,
      });
    }
  }

  resumePendingResidentsOffline(installed?: readonly InstalledGhost[]): void {
    const ledger = this.ensureNamespaceMigrationCensus();
    if (!ledger || !this.options.canResumePendingResidentOffline ||
        !this.options.onResumePendingResidentOffline) return;
    const ghosts = installed ?? this.list();
    for (const ghost of ghosts) {
      const ghostId = ghost.manifest.id;
      if (ghost.dir !== this.contentPath(ghostId) ||
          ghost.namespaceState !== 'pending' || !ghost.enabled ||
          ghost.approval.state !== 'approved' || this.hasPendingMutationJournal(ghostId)) continue;
      const approval = this.readApproval(ghostId);
      if (approval.state !== 'approved' || hasDeliveryNamespace(approval.receipt) ||
          approval.receipt.revision !== ghost.approval.revision ||
          !this.effectiveEnabled(ghost.dir, approval.receipt.enabled)) continue;
      if (this.options.canResumePendingResidentOffline(ghostId)) {
        this.options.onResumePendingResidentOffline(ghost);
      }
    }
  }

  async commitPendingRootNamespace(
    ghostId: string,
    basis: NamespaceMigrationBasis,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.commitPendingNamespace(ghostId, null, basis);
  }

  async commitPendingNamespace(
    ghostId: string,
    namespace: string | null,
    basis: NamespaceMigrationBasis,
    expectedReceipt?: NamespaceCommitReceiptSnapshot,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.runExclusiveMutation(() =>
      this.commitPendingNamespaceUnlocked(ghostId, namespace, basis, expectedReceipt),
    );
  }

  private async commitPendingNamespaceUnlocked(
    ghostId: string,
    namespace: string | null,
    basis: NamespaceMigrationBasis,
    expectedReceipt?: NamespaceCommitReceiptSnapshot,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (namespace === null && (basis === 'builtin' || (basis === 'manual-after-sync' &&
        (this.options.isTrustedBundledId?.(ghostId) || this.options.wasBuiltinSeeded?.(ghostId))))) {
      const approval = this.readApproval(ghostId);
      if (approval.state === 'approved' && !hasDeliveryNamespace(approval.receipt)) {
        if (!isCindyOfficialTrustInfo(approval.receipt.trust) ||
            approval.receipt.installOrigin === 'agent-forge' || !approval.receipt.packageSha256 ||
            await hashApprovedDirectory(this.contentPath(ghostId)) !== approval.receipt.packageSha256) {
          return { ok: false, reason: 'awaiting-builtin-provenance' };
        }
        expectedReceipt ??= namespaceCommitReceiptSnapshot(approval);
      }
    }
    return commitPendingNamespaceMigration({
      ownerContextKey: () => this.currentOwnerContextKey(),
      ensureCensus: () => this.ensureNamespaceMigrationCensus(),
      readApproval: (id) => this.readApproval(id),
      hasPendingMutationJournal: (id) => this.hasPendingMutationJournal(id),
      isNamespaceMigrationBusy: (id) => this.options.isNamespaceMigrationBusy?.(id) === true,
      beforeNamespaceCommit: (id, committedNamespace) => {
        this.options.beforeNamespaceCommit?.(id, committedNamespace);
      },
      writeReceiptNamespace: async (id, receipt, committedNamespace) => {
        await this.receiptStore.write(
          { ...receipt, namespace: committedNamespace },
          { skillSourceDir: this.contentPath(id), requireSkillSnapshot: false, relId: id },
        );
      },
      onNamespaceCommitted: (id, committedNamespace) => {
        this.options.onNamespaceCommitted?.(id, committedNamespace);
      },
      confirmRecordedNamespace: (id, committedNamespace, revision, packageSha256) =>
        this.confirmRecordedNamespace(id, committedNamespace, revision, packageSha256),
      notifyChanged: () => { this.options.onChanged?.(this.list()); },
    }, ghostId, namespace, basis, expectedReceipt);
  }

  private listManagedInstallDirs(root: string): Array<{ relId: string; dir: string }> {
    const listed: Array<{ relId: string; dir: string }> = [];
    const managedRoot = path.join(root, PLUGIN_NS_INSTALL_ROOT);
    let parents: string[];
    try {
      if (classifyGhostDirEntrySync(managedRoot) !== 'directory') return listed;
      parents = fs.readdirSync(managedRoot)
        .filter((namespace) => namespace === PLUGIN_ROOT_INSTALL_DIR || isValidPluginNamespace(namespace))
        .map((namespace) => PLUGIN_NS_INSTALL_ROOT + '/' + namespace);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return listed;
      this.unavailableContentRoots.add(PLUGIN_NS_INSTALL_ROOT);
      return listed;
    }
    for (const parent of parents) {
      const parentDir = path.join(root, ...parent.split('/'));
      let entries: string[];
      try {
        if (classifyGhostDirEntrySync(parentDir) !== 'directory') continue;
        entries = fs.readdirSync(parentDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        this.unavailableContentRoots.add(parent);
        continue;
      }
      for (const entry of entries) {
        const relId = parent + '/' + entry;
        if (!parsePluginInstallRelId(relId)) continue;
        const dir = path.join(parentDir, entry);
        try {
          if (classifyGhostDirEntrySync(dir) === 'directory') listed.push({ relId, dir });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          this.unavailableContentRoots.add(relId);
          continue;
        }
      }
    }
    return listed;
  }

  private stateRootDir(): string {
    if (this.activeMutationContext) return this.activeMutationContext.stateRoot;
    if (this.activeReadRoots && this.activeReadRoots.ownerContextKey === this.ownerContextKey) {
      return this.activeReadRoots.stateRoot;
    }
    return this.resolveStateRoot();
  }

  private assertDisjointRoots(contentRoot: string, stateRoot: string): void {
    const physicalContentRoot = this.assertManagedRootPath(contentRoot, 'ghost content root');
    const physicalStateRoot = this.assertManagedRootPath(stateRoot, 'ghost approval state root');
    if (
      isPathInsideDir(physicalContentRoot, physicalStateRoot) ||
      isPathInsideDir(physicalStateRoot, physicalContentRoot)
    ) {
      throw new Error('ghost install content and approval state roots must be disjoint');
    }
  }

  private assertManagedRootPath(absPath: string, label: string): string {
    const resolved = path.resolve(absPath);
    try {
      const kind = classifyGhostDirEntrySync(resolved);
      if (kind !== 'directory') throw new Error(`${label} is not a real directory`);
      return fs.realpathSync.native(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const missingSegments: string[] = [];
    let ancestor = resolved;
    while (true) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error(`${label} has no existing directory ancestor`);
      missingSegments.unshift(path.basename(ancestor));
      ancestor = parent;
      try {
        const realAncestor = fs.realpathSync.native(ancestor);
        if (!fs.statSync(realAncestor).isDirectory()) {
          throw new Error(`${label} ancestor is not a directory`);
        }
        return path.join(realAncestor, ...missingSegments);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
    }
  }

  private uninstallReadRoots: { contentRoot: string; stateRoot: string } | null = null;

  private ensureCurrentOwnerContextSync(): { contentRoot: string; stateRoot: string } {
    if (this.uninstallReadRoots) return this.uninstallReadRoots;
    if (this.activeMutationContext) {
      return {
        contentRoot: this.activeMutationContext.contentRoot,
        stateRoot: this.activeMutationContext.stateRoot,
      };
    }
    const roots = this.resolvePhysicalRoots();
    const next = this.ownerContextKeyForRoots(roots.contentRoot, roots.stateRoot);
    if (next === this.ownerContextKey) return roots;
    this.assertDisjointRoots(roots.contentRoot, roots.stateRoot);
    this.ownerContextKey = next;
    this.notificationIndex.dispose();
    this.instanceRegistryService.clear();
    const previousReadRoots = this.activeReadRoots;
    this.activeReadRoots = { ownerContextKey: next, ...roots };
    try {
      this.recoverInterruptedMutationsSync();
    } finally {
      this.activeReadRoots =
        previousReadRoots && previousReadRoots.ownerContextKey === this.ownerContextKey
          ? previousReadRoots
          : null;
    }
    return roots;
  }

  retryInterruptedMutationsAfterDbReady(): Promise<void> {
    if (this.recoveryRetry) return this.recoveryRetry;
    const ownerContextKey = this.currentOwnerContextKey();
    const retry = (async () => {
      await Promise.allSettled([...this.pendingRecoverySideEffects]);
      if (this.currentOwnerContextKey() !== ownerContextKey) return;
      this.ensureCurrentOwnerContextSync();
      await Promise.allSettled([...this.pendingRecoverySideEffects]);
      if (this.currentOwnerContextKey() !== ownerContextKey) return;
      await this.runExclusiveMutation(async () => {
        if (this.currentOwnerContextKey() !== ownerContextKey) return;
        this.recoverInterruptedMutationsSync();
      });
      await Promise.allSettled([...this.pendingRecoverySideEffects]);
    })();
    this.recoveryRetry = retry;
    const clearRetry = () => {
      if (this.recoveryRetry === retry) this.recoveryRetry = null;
    };
    void retry.then(clearRetry, clearRetry);
    return retry;
  }

  hasPendingMutationRecovery(): boolean {
    return this.untrustedApprovals.size > 0 || this.recoveryBlockedApprovalNamespaces.size > 0 ||
      this.pendingRecoverySideEffects.size > 0;
  }

  private ownerContextKeyForRoots(contentRoot: string, stateRoot: string): string {
    return `${this.options.getOwnerContextKey?.() ?? ''}\u0000${contentRoot}\u0000${stateRoot}`;
  }

  private currentOwnerContextKey(): string {
    const { contentRoot, stateRoot } = this.resolvePhysicalRoots();
    return this.ownerContextKeyForRoots(contentRoot, stateRoot);
  }

  private approvalNamespaceKey(): string {
    return this.activeMutationContext?.ownerContextKey ?? this.ownerContextKey;
  }

  private quarantineAllInstalledApprovalsSync(): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.contentRootDir(), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !isValidGhostId(entry.name)) continue;
      try {
        if (classifyGhostDirEntrySync(path.join(this.contentRootDir(), entry.name)) !== 'directory') {
          continue;
        }
      } catch {
        continue;
      }
      this.untrustedApprovals.add(this.isolationKey(entry.name));
    }
  }

  private recoverInterruptedMutationsSync(): void {
    const root = this.contentRootDir();

    const handledBackupNames = new Set<string>();
    const blockedMutationIds = new Set<string>();
    const pendingScan = this.receiptStore.listPendingMutationIdsSync();
    if (pendingScan.state === 'unreadable') {
      this.recoveryBlockedApprovalNamespaces.add(this.approvalNamespaceKey());
      this.quarantineAllInstalledApprovalsSync();
      (this.options.log?.error ?? this.options.log?.warn)?.call(
        this.options.log,
        'ghost mutation journal root unreadable; skipped all recovery heuristics',
        { error: pendingScan.reason },
      );
      return;
    }
    let recoveryHeuristicsBlocked = false;
    if (pendingScan.blocked) {
      this.recoveryBlockedApprovalNamespaces.add(this.approvalNamespaceKey());
      this.quarantineAllInstalledApprovalsSync();
      recoveryHeuristicsBlocked = true;
      (this.options.log?.error ?? this.options.log?.warn)?.call(
        this.options.log,
        'invalid ghost mutation journal marker blocks orphan-backup heuristics',
      );
    } else {
      this.recoveryBlockedApprovalNamespaces.delete(this.approvalNamespaceKey());
    }
    for (const id of pendingScan.ids) {
      const markerResult = this.receiptStore.readPendingMutationSync(id);
      const finalDir = path.join(root, ...id.split('/'));
      if (markerResult.state === 'missing') continue;
      this.untrustedApprovals.add(this.isolationKey(id));
      if (markerResult.state !== 'valid') {
        blockedMutationIds.add(id);
        recoveryHeuristicsBlocked = true;
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'ghost mutation journal unavailable; left for manual/next-launch recovery',
          { id, state: markerResult.state, reason: markerResult.reason },
        );
        continue;
      }
      const marker = markerResult.mutation;
      if (marker.kind === 'update' && marker.simulatorPreviousRelId) {
        this.untrustedApprovals.add(this.isolationKey(marker.simulatorPreviousRelId));
      }
      if (marker.kind !== 'uninstall' && marker.marketRouteChange && !this.archiveHandlers) {
        recoveryHeuristicsBlocked = true;
        continue;
      }
      try {
        if (marker.kind === 'uninstall') {
          using lock = acquireApprovalLockSync(this.receiptStore.rootDir(), id);
          if (JSON.stringify(markerResult) !== JSON.stringify(this.receiptStore.readPendingMutationSync(id))) {
            this.contendedUninstalls.set(this.isolationKey(id), id);
            continue;
          }
          const trashDir = marker.trashId && uninstallTrashPath(finalDir, marker.trashId);
          const packageDir = trashDir || finalDir;
          const replacementPresent = () => Boolean(trashDir) && this.recoveryEntryKind(finalDir) !== 'missing';
          const current = this.receiptStore.readForRecovery(id, undefined, true);
          const isLegacyJournal = marker.approval === undefined;
          const removePackage = () => {
            const target = isLegacyJournal ? trashDir : packageDir;
            if (target && this.recoveryEntryKind(target) === 'directory') {
              fs.rmSync(target, { recursive: true, force: true });
            }
          };
          if (isLegacyJournal ? this.recoveryEntryKind(finalDir) !== 'missing' || current.state !== 'missing' :
              !matchesUninstallApproval(current, marker.approval, marker.approvalFingerprint)) {
            blockedMutationIds.add(id);
            this.contendedUninstalls.set(this.isolationKey(id), id);
            continue;
          }
          if (replacementPresent() && !isLegacyJournal) {
            removePackage();
            this.receiptStore.clearPendingMutationSync(id);
            this.contendedUninstalls.delete(this.isolationKey(id));
            this.untrustedApprovals.delete(this.isolationKey(id));
            continue;
          }
          const revokeCorrupt = current.state === 'invalid';
          const fromPart = revokeCorrupt ? undefined : this.prepareInterruptedUninstall(id, marker);
          if (current.state === 'approved') this.receiptStore.removeSync(id);
          if (revokeCorrupt || fromPart !== undefined) {
            const recoveryKey = this.isolationKey(id);
            if (!this.pendingMutationRecoveries.has(recoveryKey)) {
              const recoveryOwner = this.currentOwnerContextKey();
              this.pendingMutationRecoveries.add(recoveryKey);
              const recovery = this.runExclusiveMutation(() => this.withInstallApprovalLock(id, async () => {
                if (this.currentOwnerContextKey() !== recoveryOwner ||
                    JSON.stringify(this.receiptStore.readPendingMutationSync(id)) !== JSON.stringify(markerResult)) {
                  throw new Error('uninstall recovery transaction superseded');
                }
                const assertPackage = () => {
                  if (replacementPresent() ||
                      (isLegacyJournal && this.recoveryEntryKind(finalDir) !== 'missing')) {
                    throw new Error('plugin installation replaced during uninstall recovery');
                  }
                };
                assertPackage();
                let recoveryPart = fromPart;
                if (revokeCorrupt) {
                  if (!matchesUninstallApproval(this.receiptStore.readForRecovery(id, undefined, true),
                    marker.approval, marker.approvalFingerprint)) throw new Error('uninstall approval changed');
                  recoveryPart = this.prepareInterruptedUninstall(id, marker);
                  await this.receiptStore.remove(id, marker.approval, marker.approvalFingerprint);
                }
                const assertNoReplacement = () => {
                  assertPackage();
                  if (this.receiptStore.readForRecovery(id, undefined, true).state !== 'missing') {
                    throw new Error('uninstall approval changed');
                  }
                };
                assertNoReplacement();
                const cleanupComplete = recoveryPart === undefined ||
                  await this.cleanupUninstallSourceState(id, recoveryPart, assertNoReplacement);
                assertNoReplacement();
                removePackage();
                if (!cleanupComplete) {
                  this.options.log?.warn('ghost uninstall left journal for private state cleanup', { id });
                  return;
                }
                this.completeInterruptedUninstall(id);
              })).catch(error => this.options.log?.warn('ghost uninstall state cleanup failed; journal retained', {
                id, error: error instanceof Error ? error.message : String(error),
              }));
              this.pendingRecoverySideEffects.add(recovery);
              const clearRecovery = () => {
                this.pendingRecoverySideEffects.delete(recovery);
                this.pendingMutationRecoveries.delete(recoveryKey);
              };
              void recovery.then(clearRecovery, clearRecovery);
            }
            continue;
          }
          removePackage();
          this.completeInterruptedUninstall(id);
          continue;
        } else {
          const approval = this.receiptStore.readForRecovery(id);
          if (approval.state === 'unreadable') {
            blockedMutationIds.add(id);
            recoveryHeuristicsBlocked = true;
            (this.options.log?.error ?? this.options.log?.warn)?.call(
              this.options.log,
              'ghost approval receipt unreadable during recovery; journal retained',
              { id, kind: marker.kind, reason: approval.reason },
            );
            continue;
          }
          if (marker.marketRouteChange) {
            if (!this.archiveHandlers) throw new Error('Market replacement recovery requires admission');
            this.archiveHandlers.captureArchiveAdmission()();
            if (approval.state === 'approved' && approval.receipt.revision === marker.receiptRevision &&
                approval.receipt.packageSha256 !== marker.packageSha256) throw new Error('Market receipt digest changed');
          }
          if (marker.kind === 'install') {
            const finalKind = this.recoveryEntryKind(finalDir);
            const receiptCommitted =
              approval.state === 'approved' &&
              (marker.receiptRevision !== undefined
                ? approval.receipt.revision === marker.receiptRevision
                : approval.receipt.packageSha256 === marker.packageSha256);
            const committed = receiptCommitted && finalKind === 'directory';
            if (receiptCommitted && finalKind !== 'directory') {
              throw new Error('committed install receipt has no published directory');
            }
            if (committed && marker.marketRouteChange) this.settleMarketReplacement(id, marker.marketRouteChange, approval.receipt);
            if (committed && marker.clearBuiltinTombstone) {
              if (!this.options.clearBuiltinTombstone) {
                throw new Error('builtin install recovery has no tombstone clearer');
              }
              this.options.clearBuiltinTombstone(id);
            }
            if (!committed && finalKind === 'directory') {
              fs.rmSync(finalDir, { recursive: true, force: true });
            }
          } else {
            handledBackupNames.add(marker.backupDirName);
            const backupPath = path.join(root, marker.backupDirName);
            const backupKind = this.recoveryEntryKind(backupPath);
            const finalKind = this.recoveryEntryKind(finalDir);
            const committed =
              approval.state === 'approved' &&
              finalKind === 'directory' &&
              (marker.receiptRevision !== undefined
                ? approval.receipt.revision === marker.receiptRevision
                : approval.receipt.packageSha256 === marker.packageSha256 &&
                  (marker.oldPackageSha256 !== undefined
                    ? marker.oldPackageSha256 !== marker.packageSha256
                    : marker.phase === 'published'));
            if (committed && marker.marketRouteChange) this.settleMarketReplacement(id, marker.marketRouteChange, approval.receipt);
            if (marker.simulatorPreviousRelId) {
              const previousId = marker.simulatorPreviousRelId;
              const previousDir = this.contentPath(previousId);
              const previousKind = this.recoveryEntryKind(previousDir);
              if (committed) {
                if (approval.state !== 'approved' || approval.receipt.simulatorPreviousRelId !== previousId ||
                    previousKind !== 'missing' || (backupKind !== 'missing' && backupKind !== 'directory')) {
                  throw new Error('Simulator migration commit evidence changed');
                }
                this.receiptStore.removeSync(previousId);
                if (backupKind === 'directory') fs.rmSync(backupPath, { recursive: true, force: true });
              } else {
                if (approval.state === 'approved') throw new Error('Simulator migration receipt changed');
                const previousApproval = this.receiptStore.readForRecovery(previousId);
                if (previousApproval.state !== 'approved' ||
                    (marker.oldPackageSha256 && previousApproval.receipt.packageSha256 !== marker.oldPackageSha256)) {
                  throw new Error('Simulator migration original approval changed');
                }
                if (backupKind === 'directory' && previousKind === 'missing') {
                  if (finalKind === 'directory') fs.rmSync(finalDir, { recursive: true, force: true });
                  else if (finalKind !== 'missing') throw new Error('Simulator migration target is not a directory');
                  fs.renameSync(backupPath, previousDir);
                  this.receiptStore.removeSync(id);
                } else if (!(backupKind === 'missing' && previousKind === 'directory' &&
                    finalKind === 'missing' && marker.phase === 'prepared')) {
                  throw new Error('Simulator migration rollback has no unique original directory');
                }
              }
              this.receiptStore.clearPendingMutationSync(id);
              this.untrustedApprovals.delete(this.isolationKey(id));
              this.untrustedApprovals.delete(this.isolationKey(previousId));
              continue;
            }
            if (marker.sourceStateArchiveId !== undefined) {
              if (!this.archiveHandlers && !this.options.onArchiveSourceState) throw new Error('source archive recovery callback unavailable');
              if (backupKind !== 'directory' && backupKind !== 'missing') {
                throw new Error('managed update backup is not a real directory');
              }
              if (finalKind !== 'directory' && finalKind !== 'missing') {
                throw new Error('managed update final is not a real directory');
              }
              if (!committed && approval.state === 'approved' &&
                  approval.receipt.revision === marker.receiptRevision) {
                throw new Error('committed update receipt has no published directory');
              }
              if (!committed && backupKind === 'missing' &&
                  (finalKind !== 'directory' || marker.phase !== 'prepared')) {
                throw new Error('source archive update rollback has no verified backup');
              }
              const recoveryKey = this.isolationKey(id);
              if (!this.pendingMutationRecoveries.has(recoveryKey)) {
                const recoveryOwner = this.currentOwnerContextKey();
                const fromPart = this.storageKeyForContent(id);
                const archivePart = marker.sourceStateArchiveId;
                const admission = this.archiveHandlers?.captureArchiveAdmission();
                this.pendingMutationRecoveries.add(recoveryKey);
                const recovery = this.runExclusiveMutation(async () => {
                  let expectedMarker = marker;
                  const assertRecoveryCurrent = () => {
                    admission?.();
                    if (this.currentOwnerContextKey() !== recoveryOwner) {
                      throw new Error('source archive recovery owner changed');
                    }
                    const currentMarker = this.receiptStore.readPendingMutationSync(id);
                    const currentApproval = this.receiptStore.readForRecovery(id);
                    if (currentMarker.state !== 'valid' ||
                        JSON.stringify(currentMarker.mutation) !== JSON.stringify(expectedMarker) ||
                        JSON.stringify(currentApproval) !== JSON.stringify(approval)) {
                      throw new Error('source archive recovery transaction superseded');
                    }
                  };
                  assertRecoveryCurrent();
                  await this.moveSourceState(
                    committed ? fromPart : archivePart, committed ? archivePart : fromPart, assertRecoveryCurrent,
                  );
                  assertRecoveryCurrent();
                  if (committed) {
                    if (this.archiveHandlers || this.options.onCommittedSourceArchive) {
                      await this.settleSourceArchive(archivePart, assertRecoveryCurrent);
                      assertRecoveryCurrent();
                    }
                    if (this.recoveryEntryKind(backupPath) === 'directory') {
                      fs.rmSync(backupPath, { recursive: true, force: true });
                    }
                  } else if (backupKind === 'directory') {
                    expectedMarker = { ...marker, phase: 'prepared' };
                    await this.receiptStore.writePendingMutation(id, expectedMarker);
                    assertRecoveryCurrent();
                    if (this.recoveryEntryKind(finalDir) === 'directory') {
                      fs.rmSync(finalDir, { recursive: true, force: true });
                    }
                    fs.renameSync(backupPath, finalDir);
                  }
                  assertRecoveryCurrent();
                  this.receiptStore.clearPendingMutationSync(id);
                  this.untrustedApprovals.delete(recoveryKey);
                }).catch((error) => {
                  this.options.log?.warn('ghost source archive recovery failed', {
                    id, error: error instanceof Error ? error.message : String(error),
                  });
                });
                this.pendingRecoverySideEffects.add(recovery);
                const clearRecovery = () => {
                  this.pendingRecoverySideEffects.delete(recovery);
                  this.pendingMutationRecoveries.delete(recoveryKey);
                };
                void recovery.then(clearRecovery, clearRecovery);
              }
              continue;
            }
            if (committed) {
              if (backupKind === 'directory') {
                fs.rmSync(backupPath, { recursive: true, force: true });
              } else if (backupKind !== 'missing') {
                throw new Error('managed update backup is not a real directory');
              }
            } else {
              if (
                marker.receiptRevision !== undefined &&
                approval.state === 'approved' &&
                approval.receipt.revision === marker.receiptRevision &&
                finalKind !== 'directory'
              ) {
                throw new Error('committed update receipt has no published directory');
              }
              if (backupKind === 'missing' && finalKind === 'directory') {
                if (marker.phase === 'prepared') {
                  this.receiptStore.clearPendingMutationSync(id);
                  this.untrustedApprovals.delete(this.isolationKey(id));
                  continue;
                }
                throw new Error('managed update final present without backup at an unknown phase');
              }
              if (finalKind === 'directory') {
                fs.rmSync(finalDir, { recursive: true, force: true });
              } else if (finalKind !== 'missing') {
                throw new Error('managed update final is not a real directory');
              }
              if (backupKind === 'directory') {
                fs.renameSync(backupPath, finalDir);
              } else if (backupKind === 'missing') {
                throw new Error('managed update final and backup are both missing');
              } else {
                throw new Error('managed update backup is not a real directory');
              }
            }
          }
        }
        this.receiptStore.clearPendingMutationSync(id);
        this.untrustedApprovals.delete(this.isolationKey(id));
      } catch (err) {
        if (marker.kind === 'uninstall' && err instanceof LedgerBusy) this.contendedUninstalls.set(this.isolationKey(id), id);
        blockedMutationIds.add(id);
        recoveryHeuristicsBlocked = true;
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'interrupted ghost mutation recovery failed; left for next launch',
          {
            id,
            kind: marker?.kind,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }

    for (const [key, id] of this.contendedUninstalls) {
      if (key !== this.isolationKey(id) || pendingScan.blocked) continue;
      try {
        using lock = acquireApprovalLockSync(this.receiptStore.rootDir(), id);
        if (!this.isRealDirChildRel(id)) continue;
        const journal = this.receiptStore.readPendingMutationSync(id);
        const receipt = this.receiptStore.read(id);
        if (receipt.state !== 'approved') continue;
        if (journal.state !== 'missing' && !(journal.state === 'valid' && journal.mutation.kind === 'uninstall' &&
            journal.mutation.approval !== approvalTokenFor(receipt))) continue;
        const file = resolveGhostContentPathSync(this.contentPath(id), GHOST_MANIFEST_FILE, { expect: 'file', label: 'installed manifest' });
        const bytes = readBoundedFileNoFollowSync(file, MAX_GHOST_MANIFEST_BYTES);
        const installed = bytes && parseInstalledGhostManifest(JSON.parse(bytes.toString('utf8')));
        if (!installed?.ok || !isDeepStrictEqual(installed.manifest, declaredReceiptManifest(receipt.receipt)) ||
            approvalTokenFor(this.receiptStore.read(id)) !== 'approved:' + receipt.receipt.revision) continue;
        this.untrustedApprovals.delete(key);
        this.contendedUninstalls.delete(key);
      } catch { continue; }
    }
    if (recoveryHeuristicsBlocked) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    const backups = entries.filter(
      (entry) => entry.name.startsWith('.cindy-updating-') && !handledBackupNames.has(entry.name),
    );
    for (const entry of backups) {
      const id = relIdFromUpdatingBackupName(entry.name);
      if (!id) continue;
      if (blockedMutationIds.has(id)) continue;
      const backupPath = path.join(root, entry.name);
      try {
        if (classifyGhostDirEntrySync(backupPath) !== 'directory') continue;
      } catch {
        continue;
      }
      const finalDir = path.join(root, ...id.split('/'));
      const siblings = backups.filter((other) => relIdFromUpdatingBackupName(other.name) === id);
      let finalKind: GhostDirEntryKind | 'missing';
      try {
        finalKind = this.recoveryEntryKind(finalDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          finalKind = 'missing';
        } else {
          (this.options.log?.error ?? this.options.log?.warn)?.call(
            this.options.log,
            'interrupted-update final path unreadable; backup left untouched',
            { id, backup: entry.name, error: err instanceof Error ? err.message : String(err) },
          );
          continue;
        }
      }
      if (finalKind === 'directory') {
        try {
          fs.rmSync(backupPath, { recursive: true, force: true });
        } catch (err) {
          this.options.log?.warn('stale ghost update backup cleanup failed', {
            id,
            backup: entry.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      if (finalKind !== 'missing') {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'interrupted-update final path is not a directory; backup left untouched',
          { id, backup: entry.name, finalKind },
        );
        continue;
      }
      if (siblings.length !== 1) {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'multiple interrupted-update backups for one ghost; left untouched for manual recovery',
          {
            id,
            backups: siblings.map((other) => other.name),
          },
        );
        continue;
      }
      try {
        fs.renameSync(backupPath, finalDir);
        this.options.log?.info('ghost restored from interrupted update backup', { id });
      } catch (err) {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'ghost interrupted-update recovery failed; plugin stays missing until manual recovery',
          {
            id,
            backup: entry.name,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
    for (const entry of entries) {
      if (!entry.name.startsWith('.cindy-installing-')) continue;
      try {
        fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      } catch {
      }
    }
  }

  private resolvePhysicalRelId(id: string, allowLegacyRoot = false): string | null {
    const identity = parsePluginInstallRelId(id) ?? parsePluginStoragePart(id);
    if (!identity) return null;
    if (isValidGhostId(id) && this.isRealDirChildRel(id)) return id;
    const logicalRel = pluginNewInstallRelId(identity);
    if (this.isRealDirChildRel(logicalRel)) return logicalRel;
    if (!allowLegacyRoot && (id.startsWith(PLUGIN_ROOT_INSTALL_ROOT + '/') ||
        id.startsWith(PLUGIN_ROOT_INSTALL_DIR + '__'))) return logicalRel;
    if (this.isRealDirChildRel(identity.ghostId)) {
      const approval = this.receiptStore.read(identity.ghostId);
      if (identity.namespace === null) {
        if (approval.state !== 'approved' || !hasDeliveryNamespace(approval.receipt) ||
            approval.receipt.namespace === null) return identity.ghostId;
      } else if (approval.state === 'approved' && hasDeliveryNamespace(approval.receipt) &&
          approval.receipt.namespace === identity.namespace) {
        return identity.ghostId;
      }
    }
    return logicalRel;
  }

  private approvalRelIdFor(id: string): string | null {
    const record = this.instanceRecordForAddress(id);
    if (record) return record.contentRelId;
    const identity = parsePluginStoragePart(id) ?? parsePluginInstallRelId(id);
    if (!identity) return null;
    return this.resolvePhysicalRelId(id) ?? pluginInstallRelId(identity);
  }

  private isRealDirChildRel(relId: string): boolean {
    return this.isRealDirChild(this.contentRootDir(), relId);
  }

  private isRealDirChild(root: string, id: string): boolean {
    try {
      if (!assertManagedPluginParentSync(root, id)) return false;
      return classifyGhostDirEntrySync(path.join(root, ...id.split('/'))) === 'directory';
    } catch {
      return false;
    }
  }

  private recoveryEntryKind(absPath: string): GhostDirEntryKind | 'missing' {
    try {
      const root = this.contentRootDir();
      const relPath = path.relative(root, absPath).split(path.sep).join('/');
      if (!assertManagedPluginParentSync(root, relPath)) return 'missing';
      return classifyGhostDirEntrySync(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw error;
    }
  }

  private async hashSkillContentFromPackage(
    manifest: GhostManifest,
    allEntries: JSZip.JSZipObject[],
    prefix: string,
  ): Promise<Record<string, string>> {
    const items = manifest.skill?.items ?? [];
    if (items.length === 0) return {};
    const result: Record<string, string> = {};
    for (const item of items) {
      const itemPrefix = `${item.dir}/`;
      const files: { path: string; bytes: Buffer }[] = [];
      for (const entry of allEntries) {
        if (entry.dir) continue;
        const rel = entry.name.slice(prefix.length);
        if (!rel.startsWith(itemPrefix)) continue;
        files.push({ path: rel.slice(itemPrefix.length), bytes: await entry.async('nodebuffer') });
      }
      result[item.dir] = hashGhostContentBuffers(files);
    }
    return result;
  }

  managedRootDirs(): string[] {
    return [this.contentRootDir(), this.receiptStore.rootDir()];
  }

  withInstallApprovalLock<T>(relId: string, run: () => Promise<T>): Promise<T> {
    return withApprovalLock(this.receiptStore.rootDir(), relId, run);
  }

  approvalStateRoot(): string {
    return this.receiptStore.rootDir();
  }

  readEffectiveInstallOrigin(id: string): 'manual' | 'agent-forge' {
    this.ensureCurrentOwnerContextSync();
    const relId = this.approvalRelIdFor(id);
    if (!relId) return 'manual';
    try {
      const approval = this.readApproval(relId);
      if (approval.state !== 'approved') return 'manual';
      return effectiveInstallOrigin(approval.receipt);
    } catch {
      return 'manual';
    }
  }

  readNamespaceState(id: string): 'confirmed' | 'pending' | 'unconfirmed' | 'unknown' {
    this.ensureCurrentOwnerContextSync();
    if (this.registryBlockedForReaders()) return 'unknown';
    const record = this.instanceRecordForAddress(id);
    return record?.namespaceState ?? 'unknown';
  }

  readDeliveryNamespace(id: string): string | null | undefined {
    this.ensureCurrentOwnerContextSync();
    const record = this.instanceRecordForAddress(id);
    if (record) return record.namespaceState === 'confirmed' ? record.namespace : undefined;
    if (this.registryBlockedForReaders()) return undefined;
    const relId = this.approvalRelIdFor(id);
    if (!relId) return undefined;
    try {
      const approval = this.readApproval(relId);
      if (approval.state !== 'approved' || !hasDeliveryNamespace(approval.receipt)) {
        return undefined;
      }
      return approval.receipt.namespace ?? null;
    } catch {
      return undefined;
    }
  }

  readLegacyFirstPartyEligible(id: string): boolean {
    this.ensureCurrentOwnerContextSync();
    const relId = this.approvalRelIdFor(id);
    if (!relId) return false;
    try {
      const approval = this.readApproval(relId);
      return approval.state === 'approved' && approval.receipt.legacyFirstPartyEligible === true;
    } catch {
      return false;
    }
  }

  isPendingLegacyForge(id: string): boolean {
    return this.isPendingLegacyNamespace(id) && this.readEffectiveInstallOrigin(id) === 'agent-forge';
  }

  isPendingLegacyNamespace(id: string): boolean {
    this.ensureCurrentOwnerContextSync();
    const record = this.instanceRecordForAddress(id);
    return record?.active === true && record.namespaceState === 'pending';
  }

  readApprovedInstallOriginStrict(id: string): 'manual' | 'agent-forge' {
    this.ensureCurrentOwnerContextSync();
    const relId = this.approvalRelIdFor(id);
    if (!relId) {
      throw new Error('approved Plugin receipt is unavailable: invalid-id');
    }
    const approval = this.readApproval(relId);
    if (approval.state !== 'approved') {
      throw new Error(`approved Plugin receipt is unavailable: ${approval.state}`);
    }
    return effectiveInstallOrigin(approval.receipt);
  }

  pendingLegacyForgeUpdateTarget(ghostId: string): { ghost: InstalledGhost; packageSha256: string } | null {
    this.ensureCurrentOwnerContextSync();
    if (!isValidGhostId(ghostId) || this.instanceRegistryService.isBlocked()) return null;
    const registry = this.syncInstanceRegistry();
    const matches = Object.values(registry.instances).filter((entry) => entry.active && entry.ghostId === ghostId);
    const record = matches.length === 1 ? matches[0] : undefined;
    if (!record || record.namespaceState !== 'pending' || record.contentRelId !== ghostId ||
        record.instanceKey !== ghostId || record.source !== 'agent-forge') return null;
    const receipt = this.readApprovedInstallReceipt(ghostId, record.receiptRevision ?? undefined);
    if (!receipt || receipt.id !== ghostId || hasDeliveryNamespace(receipt) ||
        receipt.installOrigin !== 'agent-forge' || !receipt.packageSha256 ||
        record.packageSha256 !== receipt.packageSha256 || record.receiptRevision !== receipt.revision) return null;
    const ghost = this.findInstalledInstance(record.instanceKey);
    if (!ghost || ghost.builtin || ghost.namespaceState !== 'pending' || hasDeliveryNamespace(ghost)) return null;
    try {
      const file = resolveGhostContentPathSync(ghost.dir, GHOST_MANIFEST_FILE, { expect: 'file', label: 'legacy Forge manifest' });
      const bytes = readBoundedFileNoFollowSync(file, MAX_GHOST_MANIFEST_BYTES, {
        containWithin: fs.realpathSync(ghost.dir),
      });
      if (!bytes) return null;
      const parsed = parseInstalledGhostManifest(JSON.parse(bytes.toString('utf8')));
      if (!parsed.ok || !isDeepStrictEqual(parsed.manifest, receipt.manifest)) return null;
    } catch {
      return null;
    }
    return { ghost, packageSha256: receipt.packageSha256 };
  }

  readApprovedInstallReceipt(id: string, expectedRevision?: string): GhostInstallReceipt | null {
    this.ensureCurrentOwnerContextSync();
    const relId = this.approvalRelIdFor(id);
    if (!relId) return null;
    try {
      if (this.hasPendingMutationJournal(relId)) return null;
      const approval = this.readApproval(relId);
      if (approval.state !== 'approved' ||
          (expectedRevision !== undefined && approval.receipt.revision !== expectedRevision)) return null;
      return approval.receipt;
    } catch {
      return null;
    }
  }

  approvedInstallEvidence(id: string): ApprovedGhostInstallEvidence | null {
    this.ensureCurrentOwnerContextSync();
    const identity = parsePluginStoragePart(id) ?? parsePluginInstallRelId(id);
    if (!identity) return null;
    const relId = this.approvalRelIdFor(id) ?? pluginInstallRelId(identity);
    if (this.hasPendingMutationJournal(relId)) return null;
    const approval = this.readApproval(relId);
    if (approval.state !== 'approved') return null;
    const packageSha256 = approval.receipt.packageSha256;
    const migration = this.receiptStore.readMigrationLedger();
    return {
      packageSha256:
        packageSha256 && /^[a-f0-9]{64}$/.test(packageSha256) ? packageSha256 : null,
      approvedManifest: approval.receipt.manifest,
      ...(approval.receipt.declaredDownloadHosts ? { declaredDownloadHosts: approval.receipt.declaredDownloadHosts } : {}),
      ...(approval.receipt.simulatorMarketRelease ? { simulatorMarketRelease: approval.receipt.simulatorMarketRelease } : {}),
      legacyMigrated: Boolean(
        migration
        && migration.state !== 'in-progress'
        && migration.migratedIds.includes(identity.ghostId)
      ),
    };
  }

  readInstalledInstanceAppAuth(instanceKey: string): InstalledGhostAppAuth | null | undefined {
    return this.withResolvedReadRootsSync(() => {
      if (this.instanceRegistryService.isBlocked()) return undefined;
      const registry = this.instanceRegistryService.current();
      if (!registry) return undefined;
      const record = registry.instances[instanceKey];
      if (
        !record?.active ||
        record.instanceKey !== instanceKey ||
        !isValidPluginInstallRelId(record.contentRelId) ||
        !isPluginInstanceKey(record.instanceKey)
      ) {
        return null;
      }
      const identity = parsePluginInstallRelId(record.contentRelId);
      if (
        !identity ||
        record.ghostId !== identity.ghostId ||
        findInstanceByContentRelId(registry, record.contentRelId)?.instanceKey !== instanceKey
      ) {
        return null;
      }
      if (this.hasPendingMutationJournal(record.contentRelId)) return null;
      let dir: string;
      try {
        dir = this.contentPath(record.contentRelId);
        if (classifyGhostDirEntrySync(dir) !== 'directory') return null;
      } catch {
        return null;
      }
      const approval = this.readApproval(record.contentRelId);
      if (approval.state !== 'approved') return null;
      const receipt = approval.receipt;
      const packageSha256 =
        receipt.packageSha256 && /^[a-f0-9]{64}$/.test(receipt.packageSha256)
          ? receipt.packageSha256
          : null;
      const retired = findFeatureRetirement(receipt.manifest);
      const enabled = !retired && this.effectiveEnabled(dir, receipt.enabled);
      const manifest = this.applyAvailableToolUi(
        receipt.manifest,
        receipt.unavailableUiResources,
        dir,
      );
      return {
        dir,
        manifest,
        enabled,
        approval: { state: 'approved', revision: receipt.revision },
        packageSha256,
        ...(receipt.approvedMessageActions ? { approvedMessageActions: receipt.approvedMessageActions } : {}),
        ...(receipt.uiCapabilityApproved === true && pluginHasToolUi(manifest)
          ? { uiCapabilityApproved: true as const }
          : {}),
      };
    });
  }

  private effectiveEnabled(dir: string, receiptEnabled: boolean): boolean {
    return receiptEnabled && !this.isDisabledMarkerPresentSync(dir);
  }

  private isDisabledMarkerPresentSync(dir: string): boolean {
    const marker = path.join(dir, DISABLED_MARKER_FILE);
    try {
      classifyGhostDirEntrySync(marker);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  private writeDisabledMarkerSync(dir: string): void {
    if (classifyGhostDirEntrySync(dir) !== 'directory') {
      throw new Error('ghost disabled marker parent is not a real directory');
    }
    const marker = path.join(dir, DISABLED_MARKER_FILE);
    try {
      if (classifyGhostDirEntrySync(marker) !== 'file') {
        throw new Error('ghost disabled marker is not a regular file');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    fs.writeFileSync(marker, '');
  }

  private readApproval(
    id: string,
    readReceipt = (relId: string) => this.receiptStore.read(relId),
  ): GhostInstallReceiptReadResult {
    if (this.recoveryBlockedApprovalNamespaces.has(this.approvalNamespaceKey())) {
      return { state: 'invalid', reason: 'ghost mutation journal namespace is unreadable' };
    }
    if (this.untrustedApprovals.size > 0 && this.untrustedApprovals.has(this.isolationKey(id))) {
      return { state: 'invalid', reason: '批准状态已被判定不可信(撤销失败)' };
    }
    return readReceipt(id);
  }

  async verifyApprovedSkillSnapshot(ghost: InstalledGhost): Promise<boolean> {
    this.ensureCurrentOwnerContextSync();
    if (
      ghost.approval.state !== 'approved' ||
      !ghost.manifest.skill?.items.length ||
      !ghost.approvedSkillRoot
    ) {
      return false;
    }
    const relId = path.relative(this.contentRootDir(), ghost.dir).split(path.sep).join('/');
    if (!isValidPluginInstallRelId(relId)) return false;
    const current = this.readApproval(relId);
    if (current.state !== 'approved' || current.receipt.revision !== ghost.approval.revision) {
      return false;
    }
    const expectedRoot = this.receiptStore.skillSnapshotRoot(
      relId,
      current.receipt.revision,
    );
    if (path.resolve(ghost.approvedSkillRoot) !== path.resolve(expectedRoot)) {
      return false;
    }
    return this.receiptStore.skillSnapshotMatchesReceipt(current.receipt, expectedRoot);
  }

  async runExclusiveMutation<T>(
    operation: (mutation: GhostExclusiveMutation) => Promise<T>,
  ): Promise<T> {
    this.ensureCurrentOwnerContextSync();
    this.notificationIndex.invalidate();
    const queuedOwnerContextKey = this.ownerContextKey;
    const previous = this.mutationTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mutationTail = previous.then(() => gate);
    await previous;
    let capabilityActive = true;
    try {
      const currentOwnerContextKey = this.currentOwnerContextKey();
      if (
        this.ownerContextKey !== queuedOwnerContextKey ||
        currentOwnerContextKey !== queuedOwnerContextKey
      ) {
        throw new Error('ghost owner context changed while mutation was queued');
      }
      const { contentRoot, stateRoot } = this.resolvePhysicalRoots(true);
      this.assertDisjointRoots(contentRoot, stateRoot);
      this.activeMutationContext = {
        ownerContextKey: currentOwnerContextKey,
        contentRoot,
        stateRoot,
      };
      const assertCapabilityActive = (): void => {
        if (
          !capabilityActive ||
          this.activeMutationContext?.ownerContextKey !== currentOwnerContextKey
        ) {
          throw new Error('ghost exclusive mutation capability is no longer active');
        }
      };
      const mutation: GhostExclusiveMutation = {
        setEnabled: async (id, enabled, approval, check, afterDisabled) => {
          assertCapabilityActive();
          check?.();
          const result = await this.setEnabledUnlocked(id, enabled, approval, check);
          if (!enabled && 'ok' in result) await afterDisabled?.();
          return result;
        },
        writeDisabledMarker: (id) => {
          assertCapabilityActive();
          if (!isValidPluginInstallRelId(id) || !this.isRealDirChildRel(id)) {
            throw new Error('ghost disabled marker target is not a managed plugin directory');
          }
          this.writeDisabledMarkerSync(this.contentPath(id));
        },
        publishTrustedBundledSeed: async (id, sourceDir, options) => {
          assertCapabilityActive();
          await this.publishTrustedBundledSeedUnlocked(id, sourceDir, options);
        },
        approveTrustedBundledInstall: async (manifest, markerEnabled, options) => {
          assertCapabilityActive();
          const relId = this.bundledInstallRelId(manifest.id, options?.installedRelId);
          const pendingNamespace = relId === manifest.id && this.isPendingLegacyNamespace(manifest.id);
          if (pendingNamespace) this.ensureNamespaceMigrationCensus();
          const changed = await this.approveTrustedBundledInstallUnlocked(manifest, markerEnabled, {
            ...options, installedRelId: relId,
          });
          if (pendingNamespace) {
            const committed = await this.commitPendingNamespaceUnlocked(manifest.id, null, 'builtin');
            if (!committed.ok) throw new Error(`Builtin namespace confirmation deferred: ${committed.reason}`);
          }
          return changed;
        },
        removeInstallApproval: async (id) => {
          assertCapabilityActive();
          return this.removeInstallApprovalUnlocked(this.resolvePhysicalRelId(id) ?? id);
        },
        uninstall: async (id, options = {}) => {
          assertCapabilityActive();
          return this.uninstallUnlocked(id, options);
        },
      };
      return await operation(mutation);
    } finally {
      capabilityActive = false;
      this.activeMutationContext = null;
      this.notificationIndex.invalidate();
      this.completedMutations++;
      release();
    }
  }

  installationRevision(): number {
    return this.completedMutations;
  }

  async migrateLegacyApprovalsOnce(): Promise<{
    migrated: string[];
    skipped: string[];
    failed: string[];
    retryPending: string[];
  }> {
    return this.runExclusiveMutation(() => this.migrateLegacyApprovalsUnlocked());
  }

  hasPendingLegacyApprovalMigration(): boolean {
    return this.receiptStore.readMigrationLedger()?.state === 'in-progress';
  }

  private async migrateLegacyApprovalsUnlocked(): Promise<{
    migrated: string[];
    skipped: string[];
    failed: string[];
    retryPending: string[];
  }> {
    const result = {
      migrated: [] as string[],
      skipped: [] as string[],
      failed: [] as string[],
      retryPending: [] as string[],
    };
    if (this.receiptStore.migrationDoorClosed()) {
      if (this.receiptStore.hasMigrationLedger() && !this.receiptStore.readMigrationLedger()) {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'legacy migration ledger unreadable; migration door kept closed',
          { path: this.receiptStore.rootDir() },
        );
      }
      return result;
    }
    const resumeLedger = this.receiptStore.readMigrationLedger();
    const resumePending =
      resumeLedger?.state === 'in-progress' ? new Set(resumeLedger.pendingIds ?? []) : null;
    const resumeApprovalProjectionDigest =
      resumeLedger?.recoveryApprovalProjectionSha256ById ?? undefined;

    const root = this.contentRootDir();
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return result;
      }
      throw err;
    }

    const candidates: string[] = [];
    const blockedByPendingJournal: string[] = [];
    const unreadableReceiptIds: string[] = [];
    const preMigrated: string[] = [];
    let sawApprovedNonBundledInstall = false;
    const pendingForRetry = new Set<string>();
    for (const entry of entries) {
      const id = entry.name;
      if (id.startsWith('.') || !isValidGhostId(id)) continue;
      if (classifyGhostDirEntrySync(path.join(root, ...id.split('/'))) !== 'directory') continue;
      if (resumePending && !resumePending.has(id)) {
        result.skipped.push(id);
        continue;
      }
      const approval = this.receiptStore.readForRecovery(id);
      if (approval.state === 'approved') {
        sawApprovedNonBundledInstall = true;
        (resumePending ? preMigrated : result.skipped).push(id);
        pendingForRetry.delete(id);
        continue;
      }
      if (approval.state === 'unreadable') {
        result.failed.push(id);
        pendingForRetry.delete(id);
        unreadableReceiptIds.push(id);
        this.options.log?.warn('legacy migration found an unreadable receipt; automatic backfill blocked', {
          id,
          reason: approval.reason,
        });
        continue;
      }
      if (this.hasPendingMutationJournal(id)) {
        result.skipped.push(id);
        blockedByPendingJournal.push(id);
        continue;
      }
      if (this.receiptStore.hasMigrationMarker(id)) {
        result.skipped.push(id);
        continue;
      }
      candidates.push(id);
    }

    if (
      candidates.length === 0 &&
      !resumePending &&
      blockedByPendingJournal.length === 0 &&
      unreadableReceiptIds.length === 0
    ) {
      if (sawApprovedNonBundledInstall) {
        await this.receiptStore.writeMigrationLedger({
          version: 1,
          migratedAt: new Date().toISOString(),
          migratedIds: [],
          state: 'completed',
        });
      }
      return result;
    }
    if (
      resumePending ||
      candidates.length > 0 ||
      blockedByPendingJournal.length > 0 ||
      unreadableReceiptIds.length > 0
    ) {
      const checkpointPendingIds = [
        ...new Set([...candidates, ...blockedByPendingJournal]),
      ].sort();
      const checkpointFailedIds = [
        ...new Set([...(resumeLedger?.failedIds ?? []), ...unreadableReceiptIds]),
      ].sort();
      await this.receiptStore.writeMigrationLedger({
        version: 1,
        migratedAt: new Date().toISOString(),
        migratedIds: [...new Set([...(resumeLedger?.migratedIds ?? []), ...preMigrated])].sort(),
        state: checkpointPendingIds.length > 0 ? 'in-progress' : 'completed',
        ...(checkpointPendingIds.length > 0 ? { pendingIds: checkpointPendingIds } : {}),
        ...(checkpointFailedIds.length > 0 ? { failedIds: checkpointFailedIds } : {}),
        ...(checkpointPendingIds.length > 0 && resumeApprovalProjectionDigest
          ? {
              recoveryApprovalProjectionSha256ById: Object.fromEntries(
                Object.entries(resumeApprovalProjectionDigest).filter(([id]) =>
                  checkpointPendingIds.includes(id)),
              ),
            }
          : {}),
      });
    }

    for (const id of candidates) {
      try {
        const migrated = await this.backfillLegacyApproval(path.join(root, ...id.split('/')), id, {
          expectedApprovalProjectionSha256:
            resumeApprovalProjectionDigest?.[id],
        });
        (migrated ? result.migrated : result.skipped).push(id);
        pendingForRetry.delete(id);
      } catch (err) {
        const transient = isTransientBackfillError(err);
        if (transient) {
          result.retryPending.push(id);
          pendingForRetry.add(id);
          this.options.log?.warn(
            'legacy ghost approval migration hit transient IO; will retry next launch',
            {
              id,
              code: (err as NodeJS.ErrnoException | null)?.code,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        } else {
          result.failed.push(id);
          pendingForRetry.delete(id);
          this.options.log?.warn('legacy ghost approval migration failed; kept fail-closed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const migratedIds = [...new Set([...result.migrated, ...preMigrated])].sort();
    const failedIds = [...new Set([...result.failed, ...(resumeLedger?.failedIds ?? [])])].sort();
    for (const id of blockedByPendingJournal) pendingForRetry.add(id);
    const retryIds = [...pendingForRetry].sort();
    const nextRecoveryDigests =
      retryIds.length > 0 && resumeLedger?.recoveryApprovalProjectionSha256ById
        ? Object.fromEntries(
            Object.entries(resumeLedger.recoveryApprovalProjectionSha256ById).filter(
              ([id]) => pendingForRetry.has(id),
            ),
          )
        : undefined;
    await this.receiptStore.writeMigrationLedger({
      version: 1,
      migratedAt: new Date().toISOString(),
      migratedIds,
      ...(retryIds.length > 0
        ? {
            state: 'in-progress' as const,
            pendingIds: retryIds,
            ...(nextRecoveryDigests && Object.keys(nextRecoveryDigests).length > 0
              ? { recoveryApprovalProjectionSha256ById: nextRecoveryDigests }
              : {}),
          }
        : { state: 'completed' as const }),
      ...(failedIds.length > 0 ? { failedIds } : {}),
    });
    if (result.migrated.length > 0) this.options.onChanged?.(this.list());
    return result;
  }

  private hasPendingMutationJournal(id: string): boolean {
    return this.receiptStore.readPendingMutationSync(id).state !== 'missing';
  }

  async backfillRecoveredLegacyGhosts(
    ids: readonly string[],
    options: {
      includePending?: boolean;
      assertCurrent?: () => void;
      expectedApprovalProjectionSha256ById: Readonly<Record<string, string>>;
    },
  ): Promise<{ migrated: string[]; failed: string[]; pending?: string[] }> {
    return this.runExclusiveMutation(async () => {
      options.assertCurrent?.();
      const out = { migrated: [] as string[], failed: [] as string[] };
      const retryIds: string[] = [];
      const root = this.contentRootDir();
      const hasLedger = this.receiptStore.hasMigrationLedger();
      const prev = this.receiptStore.readMigrationLedger();
      if (hasLedger && !prev) {
        throw new Error('legacy migration ledger exists but is unreadable; recovery queue preserved');
      }
      const pendingForRetry = new Set(prev?.pendingIds ?? []);
      const permanentlyBlockedIds = new Set(prev?.failedIds ?? []);
      const workIds = [...new Set(ids)].filter(
        (id): id is string =>
          isValidGhostId(id) &&
          !permanentlyBlockedIds.has(id),
      );
      const queuedIds = [...new Set([...pendingForRetry, ...workIds])].sort();
      const hadQueuedWork = queuedIds.length > 0;
      if (queuedIds.length > 0) {
        await this.receiptStore.writeMigrationLedger({
          version: 1,
          migratedAt: prev?.migratedAt ?? new Date().toISOString(),
          migratedIds: prev?.migratedIds ?? [],
          ...(prev?.failedIds?.length ? { failedIds: prev.failedIds } : {}),
          state: 'in-progress',
          pendingIds: queuedIds,
          recoveryApprovalProjectionSha256ById: (() => {
            const merged: Record<string, string> = {
              ...prev?.recoveryApprovalProjectionSha256ById,
            };
            for (const id of queuedIds) {
              const current = options.expectedApprovalProjectionSha256ById[id];
              if (current !== undefined) merged[id] = current;
            }
            return merged;
          })(),
        }, options.assertCurrent);
        for (const id of queuedIds) pendingForRetry.add(id);
      }
      for (const id of workIds) {
        options.assertCurrent?.();
        const approval = this.receiptStore.readForRecovery(id);
        if (approval.state === 'approved') {
          pendingForRetry.delete(id);
          continue;
        }
        if (approval.state === 'unreadable') {
          out.failed.push(id);
          pendingForRetry.delete(id);
          this.options.log?.warn('recovered legacy receipt unreadable; automatic backfill blocked', {
            id,
            reason: approval.reason,
          });
          continue;
        }
        if (this.hasPendingMutationJournal(id)) {
          retryIds.push(id);
          pendingForRetry.add(id);
          this.options.log?.warn('recovered legacy ghost has an unsettled mutation journal; will retry', {
            id,
          });
          continue;
        }
        try {
          const targetDir = path.join(root, ...id.split('/'));
          const expectedApprovalProjectionSha256 =
            options.expectedApprovalProjectionSha256ById[id];
          if (expectedApprovalProjectionSha256 === undefined) {
            throw new Error(`recovered legacy approval projection is missing or invalid: ${id}`);
          }
          if (!/^[a-f0-9]{64}$/.test(expectedApprovalProjectionSha256)) {
            throw new Error(`recovered legacy approval projection is missing or invalid: ${id}`);
          }
          if (
            await this.backfillLegacyApproval(targetDir, id, {
              expectedApprovalProjectionSha256, assertCurrent: options.assertCurrent,
            })
          ) {
            out.migrated.push(id);
          }
          pendingForRetry.delete(id);
        } catch (err) {
          options.assertCurrent?.();
          if (isTransientBackfillError(err)) {
            retryIds.push(id);
            pendingForRetry.add(id);
            this.options.log?.warn('recovered legacy ghost backfill hit transient IO; will retry', {
              id,
              error: err instanceof Error ? err.message : String(err),
            });
          } else {
            out.failed.push(id);
            pendingForRetry.delete(id);
            this.options.log?.warn('recovered legacy ghost backfill failed; kept fail-closed', {
              id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      if (
        hadQueuedWork ||
        out.migrated.length > 0 ||
        out.failed.length > 0 ||
        retryIds.length > 0 ||
        pendingForRetry.size > 0
      ) {
        const failedIds = [...new Set([...(prev?.failedIds ?? []), ...out.failed])].sort();
        await this.receiptStore.writeMigrationLedger({
          version: 1,
          migratedAt: new Date().toISOString(),
          migratedIds: [...new Set([...(prev?.migratedIds ?? []), ...out.migrated])].sort(),
          ...(failedIds.length > 0 ? { failedIds } : {}),
          state: pendingForRetry.size > 0 ? 'in-progress' : 'completed',
          ...(pendingForRetry.size > 0
            ? {
                pendingIds: [...pendingForRetry].sort(),
                recoveryApprovalProjectionSha256ById: (() => {
                  const merged: Record<string, string> = {
                    ...prev?.recoveryApprovalProjectionSha256ById,
                  };
                  for (const id of pendingForRetry) {
                    const current = options.expectedApprovalProjectionSha256ById[id];
                    if (current !== undefined) merged[id] = current;
                  }
                  return Object.fromEntries(
                    [...pendingForRetry]
                      .filter((id) => merged[id] !== undefined)
                      .map((id) => [id, merged[id]]),
                  );
                })(),
              }
            : {}),
        }, options.assertCurrent);
      }
      if (out.migrated.length > 0) this.options.onChanged?.(this.list());
      const pending = [...new Set(retryIds)].sort();
      return options.includePending && pending.length > 0 ? { ...out, pending } : out;
    });
  }

  private async backfillLegacyApproval(
    dir: string,
    id: string,
    options: { expectedApprovalProjectionSha256?: string; assertCurrent?: () => void } = {},
  ): Promise<boolean> {
    const { projection, sha256 } = await readLegacyGhostApprovalProjection(dir, id);
    if (
      options.expectedApprovalProjectionSha256 !== undefined &&
      sha256 !== options.expectedApprovalProjectionSha256
    ) {
      throw new Error('legacy approval projection changed after recovery discovery');
    }

    await this.receiptStore.write(
      createGhostInstallReceipt({
        manifest: projection.manifest,
        localeResources: projection.localeResources,
        enabled: projection.enabled,
        trust: projection.trust,
        skillContentSha256: projection.skillContentSha256,
        ...(projection.iconDataUrl !== undefined ? { iconDataUrl: projection.iconDataUrl } : {}),
      }),
      { skillSourceDir: dir, relId: id, assertCurrent: options.assertCurrent },
    );
    this.options.log?.info('legacy ghost approval migrated', {
      id,
      enabled: projection.enabled,
      trustLevel: projection.trust.level,
      origin: 'legacy-migration',
    });
    return true;
  }

  notifyRosterChanged(): void {
    this.options.onChanged?.(this.list());
  }

  list(): InstalledGhost[] {
    return this.scanInstalled().ghosts;
  }

  readUninstallRoster(): InstalledGhost[] | null {
    const cached = this.physicalRoots;
    if (!cached || this.ownerContextKeyForRoots(cached.contentRoot, cached.stateRoot) !== this.ownerContextKey) return null;
    if (this.activeMutationContext && this.activeMutationContext.ownerContextKey !== this.ownerContextKey) return null;
    const roots = this.resolvePhysicalRoots(true);
    if (this.ownerContextKeyForRoots(roots.contentRoot, roots.stateRoot) !== this.ownerContextKey) return null;
    const previous = this.uninstallReadRoots;
    this.uninstallReadRoots = roots;
    try {
      const { ghosts, registryBlocked } = this.scanInstalled(true);
      return registryBlocked || !this.isInstallationScanComplete() ? null : ghosts;
    } finally {
      this.uninstallReadRoots = previous;
    }
  }

  listReadOnly(locale?: string): InstalledGhost[] {
    return this.scanInstalled(true, locale).ghosts;
  }

  private damagedRosterSources(isolatedPaths: ReadonlySet<string>, observe: (file: string) => void) {
    try {
      const root = this.contentRootDir();
      observe(root);
      for (const name of fs.readdirSync(root)) {
        if (!name.startsWith('.cindy-updating-')) continue;
        const target = relIdFromUpdatingBackupName(name);
        if (!target || !isolatedPaths.has(target)) return;
        const dir = path.join(root, name);
        if (classifyGhostDirEntrySync(dir) !== 'directory') return;
        const manifest = path.join(dir, GHOST_MANIFEST_FILE);
        observe(dir);
        observe(manifest);
        if (classifyGhostDirEntrySync(manifest) !== 'file') return;
        const bytes = readBoundedFileNoFollowSync(manifest, MAX_GHOST_MANIFEST_BYTES, { containWithin: dir });
        if (!bytes || JSON.parse(bytes.toString('utf8'))?.id !== parsePluginInstallRelId(target)?.ghostId) return;
      }
      const saved = this.instanceRegistryStore().read();
      if (saved.kind !== 'ok') return;
      const others = Object.values(saved.registry.instances).filter(record =>
        record.active && !isolatedPaths.has(record.contentRelId));
      for (const record of others) observe(path.dirname(path.join(root, record.contentRelId)));
      return others;
    } catch { return; }
  }

  captureSettledRoster() {
    const version = (file: string) => {
      try {
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':');
      } catch { return null; }
    };
    const capture = () => {
      const observed = new Map<string, ReturnType<typeof version>>();
      const observe = (file: string) => { if (!observed.has(file)) observed.set(file, version(file)); };
      const owner = this.currentOwnerContextKey();
      const pending = this.receiptStore.listPendingMutationIdsSync(observe);
      if (pending.state !== 'ok' || pending.blocked) return;
      const isolatedPaths = new Set(pending.ids);
      for (const id of isolatedPaths) {
        observe(this.receiptStore.pendingMutationPath(id));
        const marker = this.receiptStore.readPendingMutationSync(id);
        if (marker.state !== 'invalid' && marker.state !== 'unreadable') return;
        const identity = parsePluginInstallRelId(id);
        if (!identity || validSimulatorMigration(LEGACY_SIMULATOR_ID, identity.ghostId, identity.namespace)) return;
      }
      const sourceRecords = isolatedPaths.size ? this.damagedRosterSources(isolatedPaths, observe) : [];
      if (!sourceRecords) return;
      const unchanged = () => owner === this.currentOwnerContextKey()
        && [...observed].every(([file, before]) => before !== null && version(file) === before);
      const { ghosts, registry, registryBlocked } = this.scanInstalled(true);
      const isolated = new Set<string>();
      if (isolatedPaths.size) {
        if (registryBlocked || !this.isInstallationScanComplete()) return;
        const visiblePaths = new Map(ghosts.map(ghost => [installedGhostStoragePart(ghost), installedGhostPhysicalRelId(ghost)]));
        if (sourceRecords.some(record => visiblePaths.get(record.instanceKey) !== record.contentRelId)) return;
        for (const id of isolatedPaths) isolated.add(pluginInstallStoragePart(id));
        for (const record of Object.values(registry.instances)) {
          if (isolatedPaths.has(record.contentRelId)) isolated.add(record.instanceKey);
        }
        for (const ghost of ghosts) {
          if (isolatedPaths.has(installedGhostPhysicalRelId(ghost))) isolated.add(installedGhostStoragePart(ghost));
        }
      }
      const settled = isolated.size ? ghosts.filter(ghost => !isolated.has(installedGhostStoragePart(ghost))) : ghosts;
      if (unchanged()) return { ghosts: settled, isolated, unchanged, owner };
    };
    const first = capture();
    if (!first) return;
    let unchanged = first.unchanged;
    return { ghosts: first.ghosts, isolated: first.isolated, current: () => {
      if (unchanged()) return true;
      const next = capture();
      if (!next || next.owner !== first.owner || !isDeepStrictEqual(first.isolated, next.isolated)
        || !isDeepStrictEqual(first.ghosts, next.ghosts)) return false;
      unchanged = next.unchanged;
      return true;
    } };
  }

  readHandoffStorageKey(id: string, visible: (manifest: GhostManifest) => boolean): string | null {
    try {
      const root = this.options.getRootDirForRead ? this.options.getRootDirForRead() : this.options.getRootDir();
      if (!root) return null;
      const { contentRoot, stateRoot } = this.resolvePhysicalRoots(true, root);
      if (this.activeMutationContext || this.ownerContextKeyForRoots(contentRoot, stateRoot) !== this.ownerContextKey) return null;
      const read = createPluginInstanceRegistryStore(pluginInstanceRegistryPath(stateRoot)).read();
      if (read.kind !== 'ok') return null;
      const all = Object.values(read.registry.instances);
      const rel = pluginInstanceInstallRelId(id);
      const exact = all.filter(record => record.instanceKey === id || record.contentRelId === rel);
      if (exact.length > 1) return null;
      let candidates = exact;
      if (!exact.length) {
        if (!isValidGhostId(id)) return null;
        const entries = this.listContentEntries(contentRoot);
        if (!this.isInstallationScanComplete()) return null;
        candidates = all.filter(record => record.active && record.ghostId === id);
        if (entries.some(entry => parsePluginInstallRelId(entry.relId)?.ghostId === id &&
          !candidates.some(record => record.contentRelId === entry.relId))) return null;
      }
      const receipts = new GhostInstallReceiptStore(() => stateRoot);
      const keys = [];
      for (const { active, instanceKey, ghostId, contentRelId, receiptRevision } of candidates) {
        if (!active || parsePluginInstallRelId(contentRelId)?.ghostId !== ghostId ||
          !assertManagedPluginParentSync(contentRoot, contentRelId) ||
          classifyGhostDirEntrySync(path.join(contentRoot, contentRelId)) !== 'directory' ||
          receipts.readPendingMutationSync(contentRelId).state !== 'missing') return null;
        const approval = this.readApproval(contentRelId, () => receipts.read(contentRelId));
        if (approval.state !== 'approved' || approval.receipt.id !== ghostId || approval.receipt.revision !== receiptRevision) return null;
        if (visible(approval.receipt.manifest)) keys.push(instanceKey);
      }
      return keys.length === 1 ? keys[0] : null;
    } catch { return null; }
  }

  readRegisteredGhostStates(): ReadonlyArray<{ id: string; name: string; enabled: boolean }> | null {
    try {
      const owner = this.ownerContextKey;
      const mutation = this.mutationTail;
      const { contentRoot, stateRoot } = this.resolvePhysicalRoots(true);
      if (this.activeMutationContext || this.ownerContextKeyForRoots(contentRoot, stateRoot) !== owner) return null;
      type EntryKind = 'directory' | 'file' | 'marker';
      const inputs: Array<{ file: string; kind: EntryKind; version: string | null }> = [];
      const versionOf = (stat: fs.BigIntStats) => {
        if (stat.ino === 0n) throw new Error('Unable to verify Ghost roster identity');
        return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
      };
      const readVersion = (file: string, kind: EntryKind) => {
        let stat: fs.BigIntStats;
        try {
          stat = fs.lstatSync(file, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
        if ((kind === 'directory' && !stat.isDirectory()) || (kind === 'file' && !stat.isFile())) {
          throw new Error('Unable to verify Ghost roster entry type');
        }
        return versionOf(stat);
      };
      const observePath = (file: string, kind: EntryKind) => {
        const version = readVersion(file, kind);
        inputs.push({ file, kind, version });
        return version;
      };
      const observeFile = (file: string, stat: fs.BigIntStats) => {
        inputs.push({ file, kind: 'file', version: versionOf(stat) });
      };
      if (observePath(contentRoot, 'directory') === null || observePath(stateRoot, 'directory') === null) return null;
      const registryFile = pluginInstanceRegistryPath(stateRoot);
      const registry = readBoundedFileNoFollowSyncWithStat(registryFile, MAX_REGISTRY_READ_BYTES, { containWithin: stateRoot });
      if (!registry) return null;
      observeFile(registryFile, registry.stat);
      const read = parsePluginInstanceRegistryDocument(JSON.parse(registry.bytes.toString('utf8')));
      if (read.kind !== 'ok' || !read.registry.census) return null;
      const installed = Object.values(read.registry.instances).filter(record => record.active);
      const installedIds = new Set(installed.map(record => record.contentRelId));
      if (read.registry.census.pendingRelIds.some(id => !installedIds.has(id))) return null;
      const receipts = new GhostInstallReceiptStore(() => stateRoot);
      const states = [];
      for (const record of installed) {
        const relId = record.contentRelId;
        const identity = parsePluginInstallRelId(relId);
        if (identity?.ghostId !== record.ghostId || !assertManagedPluginParentSync(contentRoot, relId)
          || observePath(receipts.pendingMutationPath(relId), 'marker') !== null) return null;
        const dir = path.join(contentRoot, relId);
        if (observePath(dir, 'directory') === null) return null;
        const approval = this.readApproval(relId, () => receipts.read(relId, observeFile));
        if (approval.state !== 'approved' || approval.receipt.id !== record.ghostId
          || approval.receipt.revision !== record.receiptRevision) return null;
        const disabled = observePath(path.join(dir, DISABLED_MARKER_FILE), 'marker') !== null;
        const { manifest, enabled } = approval.receipt;
        states.push({ id: manifest.id, name: manifest.name, enabled: enabled && !disabled && !findFeatureRetirement(manifest) });
      }
      const roots = this.resolvePhysicalRoots(true);
      if (inputs.some(input => readVersion(input.file, input.kind) !== input.version)
        || this.mutationTail !== mutation || this.ownerContextKey !== owner
        || this.ownerContextKeyForRoots(roots.contentRoot, roots.stateRoot) !== owner) return null;
      return states;
    } catch {
      return null;
    }
  }

  isReadOnlyRosterTargetCurrent(target: InstalledGhost, allowDisabled = false): boolean {
    return this.withResolvedReadRootsSync(() => {
      const relId = installedGhostPhysicalRelId(target);
      const identity = parsePluginInstallRelId(relId);
      if (!identity || identity.ghostId !== target.manifest.id || target.approval.state !== 'approved') return false;
      const dir = this.contentPath(relId);
      if (dir !== target.dir || classifyGhostDirEntrySync(dir) !== 'directory' || this.hasPendingMutationJournal(relId)) return false;
      const approval = this.readApproval(relId);
      if (approval.state !== 'approved' || approval.receipt.revision !== target.approval.revision
        || (!allowDisabled && !this.effectiveEnabled(dir, approval.receipt.enabled))
        || findFeatureRetirement(approval.receipt.manifest)) return false;

      const read = this.instanceRegistryStore().read();
      let record: PluginInstanceRecord | null = null;
      if (read.kind === 'ok' || read.kind === 'missing') {
        const registry = read.kind === 'ok' ? read.registry : undefined;
        const existing = registry && findInstanceByContentRelId(registry, relId);
        const receipt = this.receiptFact(relId, approval) ?? null;
        record = existing
          ? reconcileInstanceReceipt(existing, { directoryPresent: true, receipt })
          : adoptContentInstall({ relId, ghostId: identity.ghostId, receipt,
            pendingMigration: registry?.census ? registry.census.pendingRelIds.includes(relId) : relId === identity.ghostId });
      }
      if (record && record.ghostId !== identity.ghostId) return false;
      const namespace = record?.namespaceState === 'confirmed' || record?.namespaceState === 'unconfirmed'
        ? record.namespace : undefined;
      return (record?.instanceKey ?? pluginInstallStoragePart(relId)) === installedGhostStoragePart(target)
        && record?.namespaceState === target.namespaceState && namespace === target.namespace;
    });
  }

  readOnlyRoster(locale?: string): { ghosts: InstalledGhost[]; readFacts<T>(run: () => T): T } {
    const { ghosts, registry, registryBlocked } = this.scanInstalled(true, locale);
    const view = { registry, blocked: registryBlocked };
    return {
      ghosts,
      readFacts: (run) => {
        const previous = this.readOnlyRegistryView;
        this.readOnlyRegistryView = view;
        try {
          return run();
        } finally {
          this.readOnlyRegistryView = previous;
        }
      },
    };
  }

  async listAsync(): Promise<InstalledGhost[]> {
    return (await this.scanInstalledAsync()).ghosts;
  }

  async listApprovedSkillSnapshotsReadOnly(
    allowManifest: (manifest: GhostManifest) => boolean,
    expected?: ApprovedPluginSkillSnapshot,
  ) {
    const { contentRoot, stateRoot } = this.resolvePhysicalRoots(true);
    const owner = this.ownerContextKeyForRoots(contentRoot, stateRoot);
    const mutation = this.mutationTail;
    const receipts = new GhostInstallReceiptStore(() => stateRoot);
    const result: Array<ApprovedPluginSkillSnapshot & { items: NonNullable<GhostManifest['skill']>['items'] }> = [];
    const entries = expected
      ? [{ relId: expected.relId, dir: path.join(contentRoot, expected.relId) }]
      : await this.listContentEntriesAsync(contentRoot);
    for (const { relId, dir } of entries) {
      const readActiveReceipt = () => {
        if (!parsePluginInstallRelId(relId) || !assertManagedPluginParentSync(contentRoot, relId)
          || classifyGhostDirEntrySync(dir) !== 'directory' || !this.effectiveEnabled(dir, true)
          || receipts.readPendingMutationSync(relId).state !== 'missing') return undefined;
        const approval = this.readApproval(relId, () => receipts.read(relId));
        return approval.state === 'approved' && approval.receipt.enabled ? approval.receipt : undefined;
      };
      try {
        const receipt = readActiveReceipt();
        if (!receipt?.manifest.skill?.items.length || findFeatureRetirement(receipt.manifest)
          || !allowManifest(receipt.manifest)) continue;
        const { revision, skillContentSha256 } = receipt;
        const root = receipts.skillSnapshotRoot(relId, revision);
        if (expected && (expected.revision !== revision || expected.root !== root
          || !isDeepStrictEqual(expected.skillContentSha256, skillContentSha256))) continue;
        if (!await receipts.skillSnapshotMatchesReceipt(receipt, root)) continue;
        const current = readActiveReceipt();
        if (current?.revision === revision && isDeepStrictEqual(current.skillContentSha256, skillContentSha256)) {
          result.push({ relId, revision, root, skillContentSha256, items: receipt.manifest.skill.items });
        }
      } catch { }
    }
    const current = this.resolvePhysicalRoots(true);
    return this.ownerContextKeyForRoots(current.contentRoot, current.stateRoot) === owner
      && this.mutationTail === mutation ? result : [];
  }

  listNotificationCandidatesAsync(): Promise<InstalledGhost[]> {
    this.ensureCurrentOwnerContextSync();
    return this.notificationIndex.read();
  }

  invalidateNotificationCandidates(): void {
    this.notificationIndex.invalidate();
  }

  disposeNotificationIndex(): void {
    this.notificationIndex.dispose();
  }

  createBackgroundRefresh(): GhostBackgroundRefresh {
    return createGhostBackgroundRefresh({
      state: () => this.backgroundScanState(),
      scan: () => this.scanInstalledAsync(),
    });
  }

  private backgroundScanState(): GhostScanState {
    return {
      owner: this.currentOwnerContextKey(),
      mutation: this.mutationTail,
      identity: JSON.stringify([
        this.options.getLocale?.(),
        this.instanceRegistryService.current(),
        this.instanceRegistryService.isBlocked(),
        [...this.untrustedApprovals],
        [...this.recoveryBlockedApprovalNamespaces],
        [...this.unavailableContentRoots],
      ]),
    };
  }

  private async scanInstalledAsync(): Promise<GhostBackgroundScan> {
    const owner = this.currentOwnerContextKey();
    const ownerKey = this.options.getOwnerContextKey?.();
    const contentRoot = this.options.getRootDir();
    const stateRootOption = this.options.getStateDir?.();
    const assertOwner = (checkPhysicalRoots = false) => {
      if (this.options.getOwnerContextKey?.() !== ownerKey ||
          this.options.getRootDir() !== contentRoot ||
          this.options.getStateDir?.() !== stateRootOption ||
          (checkPhysicalRoots && this.currentOwnerContextKey() !== owner)) {
        throw new Error('ghost owner context changed during background scan');
      }
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const mutations = this.mutationTail;
      await mutations;
      assertOwner(true);
      if (mutations !== this.mutationTail) continue;
      this.ensureCurrentOwnerContextSync();
      const locale = this.options.getLocale?.();
      const root = this.contentRootDir();
      const stateRoot = this.stateRootDir();
      const receipts = new GhostInstallReceiptStore(() => stateRoot);
      const entries = await this.listContentEntriesAsync(root);
      assertOwner();
      if (mutations !== this.mutationTail) continue;
      const approved = new Map<string, GhostInstallReceiptReadResult>();
      const disabled = new Map<string, boolean>();
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (next < entries.length) {
          const { relId, dir } = entries[next++];
          approved.set(relId, await receipts.readAsync(relId));
          try {
            await classifyGhostDirEntry(path.join(dir, DISABLED_MARKER_FILE));
            disabled.set(dir, true);
          } catch (error) {
            disabled.set(dir, (error as NodeJS.ErrnoException).code !== 'ENOENT');
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }));
      assertOwner(true);
      if (mutations !== this.mutationTail) continue;
      this.unavailableContentRoots.clear();
      const readReceipt = (relId: string) => approved.get(relId)!;
      const registry = this.instanceRegistryService.sync({
        listContentEntries: () => entries,
        receiptFact: (relId) => this.receiptFact(relId, readReceipt(relId)),
        isPresenceUnknown: () => false,
      });
      const result: InstalledGhost[] = [];
      const sources = this.createListingSources();
      const isTrustedBundledId = this.options.prepareTrustedBundledIds?.() ?? this.options.isTrustedBundledId;
      for (const entry of entries) {
        result.push(...this.projectListedEntries([entry], readReceipt, disabled, sources?.project, isTrustedBundledId));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assertOwner();
        if (mutations !== this.mutationTail) break;
      }
      if (mutations !== this.mutationTail) continue;
      assertOwner(true);
      if (locale !== this.options.getLocale?.() ||
          (registry !== this.instanceRegistryService.current() &&
           JSON.stringify(registry) !== JSON.stringify(this.instanceRegistryService.current()))) continue;
      if (sources && !sources.isCurrent()) continue;
      return {
        ghosts: result.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id)),
        registry,
        state: this.backgroundScanState(),
      };
    }
    throw new Error('ghost installations changed repeatedly during background scan');
  }

  private createListingSources(): ReturnType<NonNullable<GhostManagerOptions['prepareListingSources']>> | undefined {
    const prepare = this.options.prepareListingSources?.bind(this.options);
    if (!prepare) return undefined;
    let snapshot: ReturnType<typeof prepare> | undefined;
    return {
      project: (record, receipt) => {
        snapshot ??= prepare();
        return snapshot.project(record, receipt);
      },
      isCurrent: () => snapshot?.isCurrent() ?? true,
    };
  }

  private async listContentEntriesAsync(root: string): Promise<Array<{ relId: string; dir: string }>> {
    const listed: Array<{ relId: string; dir: string }> = [];
    const scan = async (parent: string): Promise<string[]> => {
      const dir = path.join(root, ...parent.split('/'));
      try {
        if (await classifyGhostDirEntry(dir) !== 'directory') return [];
        return await fs.promises.readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    };
    const add = async (parent: string, names: string[]) => {
      for (const name of names) {
        const relId = parent ? parent + '/' + name : name;
        if (!parsePluginInstallRelId(relId)) continue;
        const dir = path.join(root, ...relId.split('/'));
        try {
          if (await classifyGhostDirEntry(dir) === 'directory') listed.push({ relId, dir });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    };
    const names = await scan('');
    for (const namespace of await scan(PLUGIN_NS_INSTALL_ROOT)) {
      if (namespace !== PLUGIN_ROOT_INSTALL_DIR && !isValidPluginNamespace(namespace)) continue;
      const parent = PLUGIN_NS_INSTALL_ROOT + '/' + namespace;
      await add(parent, await scan(parent));
    }
    await add('', names.filter((name) => !name.startsWith('.') && name !== PLUGIN_NS_INSTALL_ROOT));
    return listed;
  }

  private scanInstalled(readOnly = false, locale?: string): { ghosts: InstalledGhost[]; registry: PluginInstanceRegistry; registryBlocked: boolean } {
    return this.withResolvedReadRootsSync(() => {
      let registryBlocked = false;
      const entries = this.listContentEntries();
      const receipts = new Map<string, GhostInstallReceiptReadResult>();
      const readReceipt = (relId: string): GhostInstallReceiptReadResult => {
        let receipt = receipts.get(relId);
        if (!receipt) {
          receipt = this.receiptStore.read(relId);
          receipts.set(relId, receipt);
        }
        return receipt;
      };
      const registry = this.instanceRegistryService.sync({
        listContentEntries: () => entries,
        receiptFact: (relId) => this.receiptFact(relId, readReceipt(relId)),
        isPresenceUnknown: (relId) => this.isContentPresenceUnknown(relId),
      }, { readOnly, onReadOnlyBlocked: () => { registryBlocked = true; } });
      const isTrustedBundledId = this.options.prepareTrustedBundledIds?.() ?? this.options.isTrustedBundledId;
      const result = this.projectListedEntries(entries, readReceipt, undefined,
        this.createListingSources()?.project, isTrustedBundledId, readOnly ? registry : undefined, locale);
      result.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
      return { ghosts: result, registry, registryBlocked };
    });
  }

  findInstalledInstance(instanceKey: string): InstalledGhost | undefined {
    return this.withResolvedReadRootsSync(() => {
      if (this.instanceRegistryService.isBlocked()) return undefined;
      const record = this.instanceRegistryService.current()?.instances[instanceKey];
      if (!record?.active || !isValidPluginInstallRelId(record.contentRelId)) return undefined;
      let dir: string;
      try {
        dir = this.contentPath(record.contentRelId);
        if (classifyGhostDirEntrySync(dir) !== 'directory') return undefined;
      } catch {
        return undefined;
      }
      const [ghost] = this.projectListedEntries([{ relId: record.contentRelId, dir }]);
      return ghost && installedGhostStoragePart(ghost) === instanceKey ? ghost : undefined;
    });
  }

  private readApprovedInstanceRecord(
    instanceKey: string,
  ): { dir: string; record: PluginInstanceRecord; receipt: GhostInstallReceipt } | null | undefined {
    if (this.instanceRegistryService.isBlocked()) return undefined;
    const registry = this.instanceRegistryService.current();
    if (!registry) return undefined;
    const record = registry.instances[instanceKey];
    if (
      !record?.active ||
      record.instanceKey !== instanceKey ||
      !isValidPluginInstallRelId(record.contentRelId) ||
      !isPluginInstanceKey(record.instanceKey)
    ) {
      return null;
    }
    const identity = parsePluginInstallRelId(record.contentRelId);
    if (!identity || record.ghostId !== identity.ghostId ||
        findInstanceByContentRelId(registry, record.contentRelId)?.instanceKey !== instanceKey) return null;
    let dir: string;
    try {
      dir = this.contentPath(record.contentRelId);
      if (classifyGhostDirEntrySync(dir) !== 'directory') return null;
    } catch {
      return null;
    }
    const approval = this.readApproval(record.contentRelId);
    if (approval.state !== 'approved') return null;
    return { dir, record, receipt: approval.receipt };
  }

  readInstalledInstanceTarget(instanceKey: string): InstalledGhostTargetFacts | null | undefined {
    return this.withResolvedReadRootsSync(() => {
      const approved = this.readApprovedInstanceRecord(instanceKey);
      if (approved === undefined) return undefined;
      if (!approved) return null;
      const { dir, record, receipt } = approved;
      const enabled = !findFeatureRetirement(receipt.manifest) &&
        this.effectiveEnabled(dir, receipt.enabled);
      return {
        dir,
        instanceKey: record.instanceKey,
        enabled,
        manifest: receipt.manifest,
        approval: { state: 'approved', revision: receipt.revision },
        ...approvedControlPointsProjection(receipt),
        namespaceState: record.namespaceState,
        ...(record.namespaceState === 'confirmed' || record.namespaceState === 'unconfirmed'
          ? { namespace: record.namespace } : {}),
      };
    });
  }

  readInstalledInstanceApproval(
    instanceKey: string,
  ): { revision: string; manifest: GhostManifest } | undefined {
    return this.withResolvedReadRootsSync(() => {
      const approved = this.readApprovedInstanceRecord(instanceKey);
      return approved ? { revision: approved.receipt.revision, manifest: approved.receipt.manifest } : undefined;
    });
  }

  resolveConfirmedSkillProjectionStoragePart(identity: PluginLogicalIdentity): string | null {
    this.ensureCurrentOwnerContextSync();
    if (this.instanceRegistryService.isBlocked()) return null;
    const registry = this.instanceRegistryService.current() ?? this.syncInstanceRegistry();
    if (this.instanceRegistryService.isBlocked()) return null;
    const matches = Object.values(registry.instances).filter((record) =>
      record.active &&
      record.namespaceState === 'confirmed' &&
      record.ghostId === identity.ghostId &&
      record.namespace === identity.namespace,
    );
    if (matches.length !== 1) return null;
    const record = matches[0]!;
    if (!isValidPluginInstallRelId(record.contentRelId) || !isValidPluginStoragePart(record.instanceKey)) {
      return null;
    }
    const contentIdentity = parsePluginInstallRelId(record.contentRelId);
    if (!contentIdentity || contentIdentity.ghostId !== record.ghostId) return null;
    if (record.contentRelId !== record.ghostId && contentIdentity.namespace !== record.namespace) {
      return null;
    }
    if (findInstanceByContentRelId(registry, record.contentRelId)?.instanceKey !== record.instanceKey) {
      return null;
    }
    if (this.hasPendingMutationJournal(record.contentRelId)) return null;
    let dir: string;
    try {
      dir = this.contentPath(record.contentRelId);
      if (classifyGhostDirEntrySync(dir) !== 'directory') return null;
    } catch {
      return null;
    }
    const approval = this.readApproval(record.contentRelId);
    if (approval.state !== 'approved' || approval.receipt.id !== record.ghostId) return null;
    if (!hasDeliveryNamespace(approval.receipt) || (approval.receipt.namespace ?? null) !== record.namespace) {
      return null;
    }
    if (!this.effectiveEnabled(dir, approval.receipt.enabled)) return null;
    if (findFeatureRetirement(approval.receipt.manifest)) return null;
    return record.instanceKey;
  }

  private projectListedEntries(
    listedDirs: Array<{ relId: string; dir: string }>,
    readReceipt?: (relId: string) => GhostInstallReceiptReadResult,
    disabledMarkers?: ReadonlyMap<string, boolean>,
    sources = this.options.sourcesForInstance,
    isTrustedBundledId = this.options.isTrustedBundledId,
    registry?: PluginInstanceRegistry | null,
    locale?: string,
  ): InstalledGhost[] {
    const readOnly = registry !== undefined;
    const result: InstalledGhost[] = [];
    for (const listed of listedDirs) {
      const { relId, dir } = listed;
      const identity = parsePluginInstallRelId(relId);
      if (!identity) continue;
      const approvalResult = this.readApproval(relId, readReceipt);
      if (approvalResult.state === 'approved') {
        const receipt = approvalResult.receipt;
        const enabled = disabledMarkers
          ? receipt.enabled && disabledMarkers.get(dir) === false
          : this.effectiveEnabled(dir, receipt.enabled);
        const localizedManifest = this.projectAvailableToolUi(receipt, dir, locale);
        const retired = findFeatureRetirement(receipt.manifest);
        let retirement: InstalledGhost['retirement'];
        if (retired) {
          try {
            retirement = readOnly
              ? this.retirements.observeReadOnly(retired.id, pluginInstallStoragePart(relId), enabled)
              : this.retirements.observe(
                retired.id,
                pluginInstallStoragePart(relId),
                enabled,
              );
          } catch (error) {
            this.options.log?.warn('feature retirement record unavailable; will retry', {
              id: receipt.id,
              error: String(error),
            });
            retirement = {
              id: retired.id,
              eligible: enabled,
              unread: false,
            };
          }
        }
        result.push({
          manifest: localizedManifest,
          ...this.readNavIcon(dir, localizedManifest),
          dir,
          ...this.instanceProjection(relId, identity.ghostId, approvalResult, sources, registry),
          enabled: !retired && enabled,
          ...(retirement ? { retirement } : {}),
          approval: { state: 'approved', revision: receipt.revision },
          ...(receipt.packageSha256 ? { installedPackageSha256: receipt.packageSha256 } : {}),
          ...(receipt.taskCapabilityApproved === true ? { taskCapabilityApproved: true as const } : {}),
          ...(receipt.uiCapabilityApproved === true && pluginHasToolUi(localizedManifest) ? { uiCapabilityApproved: true as const } : {}),
          ...(receipt.targetCapabilityApproved === true ? { targetCapabilityApproved: true as const } : {}),
          ...(receipt.delegationCapabilityApproved === true ? { delegationCapabilityApproved: true as const } : {}),
          ...approvedControlPointsProjection(receipt),
          ...approvedAutoToolsProjection(receipt),
          ...(receipt.observeCapabilityApproved === true ? { observeCapabilityApproved: true as const } : {}),
          ...(receipt.companionsCapabilityApproved === true ? { companionsCapabilityApproved: true as const } : {}),
          ...approvedCindyModelActionsField(receipt.approvedCindyModelActions, receipt.manifest),
          ...approvedHarnessesField(receipt.approvedHarnesses, receipt.manifest),
          ...approvedByokModelRelayField(receipt.approvedByokModelRelay, receipt.manifest),
          ...(receipt.declaredDownloadHosts ? { deferredDownloadHosts: receipt.declaredDownloadHosts
            .filter(host => !receipt.manifest.network?.hosts.includes(host)) } : {}),
          ...runtimeDefaultOnField(receipt.approvedRuntimeDefaultOn, receipt.manifest),
          ...(receipt.approvedComposerPet ? { approvedComposerPet: receipt.approvedComposerPet } : {}),
          ...(receipt.approvedMessageActions ? { approvedMessageActions: receipt.approvedMessageActions } : {}),
          ...approvedFileOpenerExtensionsField(receipt.approvedFileOpenerExtensions, receipt.manifest),
          ...(receipt.approvedSelfUpdate ? { approvedSelfUpdate: receipt.approvedSelfUpdate } : {}),
          ...(receipt.checksCapabilityApproved === true ? { checksCapabilityApproved: true as const } : {}),
          trust: receipt.trust,
          ...(!retired && receipt.manifest.skill?.items.length
            ? {
                approvedSkillRoot: this.receiptStore.skillSnapshotRoot(
                  relId,
                  receipt.revision,
                ),
              }
            : {}),
          ...(receipt.iconDataUrl !== undefined ? { iconDataUrl: receipt.iconDataUrl } : {}),
          ...(identity.namespace === null && isTrustedBundledId?.(identity.ghostId) ? { builtin: true } : {}),
        });
        continue;
      }
      if (approvalResult.state === 'invalid') {
        this.options.log?.warn('ghost approval receipt invalid; plugin kept disabled', {
          id: relId,
          reason: approvalResult.reason,
        });
      }

      let raw: unknown;
      try {
        const manifestPath = resolveGhostContentPathSync(dir, GHOST_MANIFEST_FILE, {
          expect: 'file',
          label: 'installed manifest',
        });
        const bytes = readBoundedFileNoFollowSync(manifestPath, MAX_GHOST_MANIFEST_BYTES);
        if (bytes === null) throw new Error('manifest is not a bounded regular file');
        raw = JSON.parse(bytes.toString('utf-8'));
      } catch (err) {
        this.options.log?.warn('ghost dir skipped: unreadable manifest', {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const parsedInstalled = parseInstalledGhostManifest(raw);
      const v = parsedInstalled;
      if (parsedInstalled.ok && parsedInstalled.legacyManualIgnored) {
        this.options.log?.warn('ghost legacy manual metadata ignored', {
          code: 'LEGACY_MANUAL_METADATA_IGNORED',
          manifestId: parsedInstalled.manifest.id,
        });
      }
      if (!v.ok) {
        this.options.log?.warn('ghost dir skipped: invalid manifest', { dir, reason: v.reason });
        continue;
      }
      if (v.manifest.id !== identity.ghostId) {
        this.options.log?.warn('ghost dir skipped: dir name != manifest id', {
          dir,
          manifestId: v.manifest.id,
        });
        continue;
      }
      const manifest = v.manifest;
      const retired = findFeatureRetirement(manifest);
      const iconDataUrl = this.readInstalledIconDataUrl(dir, v.manifest);
      const localizedManifest = this.readInstalledLocalizedManifest(dir, v.manifest);
      result.push({
        manifest: localizedManifest,
        ...this.readNavIcon(dir, localizedManifest),
        dir,
        ...this.instanceProjection(relId, identity.ghostId, approvalResult, sources, registry),
        enabled: false,
        approval: approvalResult.state === 'invalid' && approvalResult.fingerprint
          ? { state: 'invalid', fingerprint: approvalResult.fingerprint } : { state: approvalResult.state },
        ...(retired ? { retirement: { id: retired.id, eligible: false, unread: false } } : {}),
        trust: {
          level: 'unverified',
          publisherSigned: false,
          publisherVerified: false,
          reviewed: false,
        },
        ...(iconDataUrl !== null ? { iconDataUrl } : {}),
        ...(identity.namespace === null && isTrustedBundledId?.(identity.ghostId) ? { builtin: true } : {}),
      });
    }
    return result;
  }

  private projectCommittedMutationResult(fallback: InstalledGhost): {
    ghost: InstalledGhost;
    list: InstalledGhost[];
  } {
    const list = this.list();
    const ghost =
      list.find((item) => item.dir === fallback.dir) ??
      findInstalledGhostByInstanceId(list, installedGhostStoragePart(fallback)) ??
      ({
        ...fallback,
        enabled: false,
        approval: { state: 'invalid' },
        approvedSkillRoot: undefined,
      } satisfies InstalledGhost);
    return { ghost, list };
  }

  acknowledgeRetirement(id: string): void {
    const listed = this.list();
    let ghost = findInstalledGhostByInstanceId(listed, id);
    if (!ghost) {
      const sameName = listed.filter((item) => item.manifest.id === id);
      if (sameName.length === 1) ghost = sameName[0];
    }
    if (!ghost?.retirement) throw new Error('Retired plugin is not installed');
    this.retirements.acknowledge(ghost.retirement.id, installedGhostStoragePart(ghost));
    this.options.onChanged?.(this.list());
  }

  private applyAvailableToolUi(
    manifest: GhostManifest,
    unavailableUiResources: true | undefined,
    dir: string,
  ): GhostManifest {
    const ui = getPluginToolUi(manifest);
    if (!ui) return manifest;
    if (unavailableUiResources) return withoutToolUi(manifest);
    try {
      for (const resource of ui.resources) {
        const file = resolveGhostContentPathSync(dir, resource.file, { expect: 'file', label: 'plugin App HTML' });
        if (fs.lstatSync(file).size > MCP_APPS_MAX_BYTES) return withoutToolUi(manifest);
      }
      return manifest;
    } catch {
      return withoutToolUi(manifest);
    }
  }

  private projectAvailableToolUi(receipt: GhostInstallReceipt, dir: string, locale?: string): GhostManifest {
    return this.applyAvailableToolUi(
      this.localizeApprovedManifest(receipt, locale),
      receipt.unavailableUiResources,
      dir,
    );
  }

  private localizeApprovedManifest(receipt: GhostInstallReceipt, requestedLocale = this.options.getLocale?.()): GhostManifest {
    const runtimeManifest = withGhostResolvedLocale(receipt.manifest, requestedLocale);
    const localePath = ghostLocalePathFor(receipt.manifest, requestedLocale);
    const fallbackPath = receipt.manifest.locales?.en;
    const candidates = [
      ...new Set([localePath, fallbackPath].filter((value): value is string => Boolean(value))),
    ];
    for (const candidate of candidates) {
      const resource = receipt.localeResources[candidate];
      if (resource) return resolveGhostManifestLocale(runtimeManifest, resource);
    }
    return runtimeManifest;
  }

  private readInstalledLocalizedManifest(dir: string, manifest: GhostManifest): GhostManifest {
    const requestedLocale = this.options.getLocale?.();
    const runtimeManifest = withGhostResolvedLocale(manifest, requestedLocale);
    const localePath = ghostLocalePathFor(manifest, requestedLocale);
    if (!localePath) return runtimeManifest;
    const fallbackPath = manifest.locales?.en;
    const candidates = [
      ...new Set([localePath, fallbackPath].filter((value): value is string => Boolean(value))),
    ];
    for (const candidatePath of candidates) {
      try {
        const absPath = resolveGhostContentPathSync(dir, candidatePath, {
          expect: 'file',
          label: 'ghost locale',
        });
        const bytes = readBoundedFileNoFollowSync(absPath, GHOST_LOCALE_MAX_BYTES, {
          containWithin: fs.realpathSync(dir),
        });
        if (bytes === null) {
          throw new Error(`locale 文件缺失、超过 ${GHOST_LOCALE_MAX_BYTES} 字节或位于插件目录之外`);
        }
        const raw = JSON.parse(bytes.toString('utf8'));
        const validated = validateGhostManifestLocaleResource(raw, manifest);
        if (!validated.ok) throw new Error(validated.reason);
        return resolveGhostManifestLocale(runtimeManifest, validated.resource);
      } catch (err) {
        this.options.log?.warn('ghost locale candidate invalid', {
          id: manifest.id,
          localePath: candidatePath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.options.log?.warn('ghost locale fallback to base manifest', {
      id: manifest.id,
      localePath,
    });
    return runtimeManifest;
  }

  async approveTaskCapability(id: string, revision: string, isCurrent: () => boolean, capability: PluginTaskCapability = 'tasks'): Promise<boolean> {
    return this.runExclusiveMutation(async () => {
      const relId = this.approvalRelIdFor(id);
      if (!relId) return false;
      const approval = this.readApproval(relId);
      if (!isCurrent() || approval.state !== 'approved' || approval.receipt.revision !== revision ||
          !pluginDeclaresCapability(approval.receipt.manifest, capability) ||
          (capability === 'targets' && (approval.receipt.manifest.agent?.targets !== true || approval.receipt.taskCapabilityApproved !== true)) ||
          (capability === 'delegation' && (approval.receipt.manifest.agent?.delegation !== true || approval.receipt.manifest.agent?.targets !== true || approval.receipt.targetCapabilityApproved !== true || approval.receipt.taskCapabilityApproved !== true)) ||
          !findInstalledGhostByInstanceId(this.list(), id)?.enabled) return false;
      const field = capability === 'checks' ? 'checksCapabilityApproved' : capability === 'companions' ? 'companionsCapabilityApproved' : capability === 'observe' ? 'observeCapabilityApproved' : capability === 'delegation' ? 'delegationCapabilityApproved' : capability === 'targets' ? 'targetCapabilityApproved' : 'taskCapabilityApproved';
      if (approval.receipt[field] !== true) {
        const expired = new Error('Task capability approval owner changed');
        try {
          await this.receiptStore.write({ ...approval.receipt, [field]: true }, {
            relId,
            assertCurrent: () => { if (!isCurrent()) throw expired; },
          });
        } catch (error) {
          if (error === expired) return false;
          throw error;
        }
      }
      return isCurrent();
    });
  }

  async approveUiCapability(id: string, revision: string, isCurrent: () => boolean): Promise<boolean> {
    return this.runExclusiveMutation(async () => {
      const relId = this.approvalRelIdFor(id);
      if (!relId) return false;
      const approval = this.readApproval(relId);
      const installed = findInstalledGhostByInstanceId(this.list(), id);
      if (!isCurrent() || approval.state !== 'approved' || approval.receipt.revision !== revision ||
        !installed?.enabled || !pluginHasToolUi(installed.manifest)) return false;
      await this.receiptStore.write({ ...approval.receipt, uiCapabilityApproved: true }, {
        relId, assertCurrent: () => { if (!isCurrent()) throw new Error('Page capability approval expired'); },
      });
      return isCurrent();
    });
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    expectedInstalledApproval?: string,
    assertCurrent?: () => void,
    afterDisabled?: () => Promise<void>,
  ): Promise<{ ok: true } | { rejection: UninstallRejection }> {
    return this.runExclusiveMutation(mutation =>
      mutation.setEnabled(id, enabled, expectedInstalledApproval, assertCurrent, afterDisabled));
  }

  private async setEnabledUnlocked(
    id: string,
    enabled: boolean,
    expectedInstalledApproval?: string,
    assertCurrent?: () => void,
  ): Promise<{ ok: true } | { rejection: UninstallRejection }> {
    const identity = parsePluginInstallRelId(id);
    if (!identity) {
      return { rejection: { code: 'invalid-id', reason: '非法意识 id' } };
    }
    const relId = this.resolvePhysicalRelId(id) ?? pluginInstallRelId(identity);
    const dir = this.contentPath(relId);
    let dirKind: GhostDirEntryKind | null;
    try {
      dirKind = classifyGhostDirEntrySync(dir);
    } catch {
      dirKind = null;
    }
    if (dirKind !== 'directory') {
      return { rejection: { code: 'not-installed', reason: `意识 ${identity.ghostId} 未装入` } };
    }
    const receiptResult = this.readApproval(relId);
    if (
      enabled &&
      receiptResult.state === 'approved' &&
      findFeatureRetirement(receiptResult.receipt.manifest)
    ) {
      return {
        rejection: {
          code: 'feature-retired',
          reason: '该功能已下线，请在插件详情页查看替代插件。',
        },
      };
    }
    if (expectedInstalledApproval !== undefined && approvalTokenFor(receiptResult) !== expectedInstalledApproval) {
      return { rejection: { code: 'not-installed', reason: '目标插件安装状态已变化，请重新操作' } };
    }
    if (receiptResult.state !== 'approved' && enabled) {
      return {
        rejection: {
          code: 'approval-required',
          reason: `插件 ${identity.ghostId} 缺少有效的安装验证记录，请重新安装`,
        },
      };
    }
    if (!this.isRealDirChildRel(relId)) {
      return { rejection: { code: 'not-installed', reason: `意识 ${identity.ghostId} 未装入` } };
    }
    const marker = path.join(dir, DISABLED_MARKER_FILE);
    const markerExisted = this.isDisabledMarkerPresentSync(dir);
    assertCurrent?.();
    try {
      if (enabled) {
        try {
          if (classifyGhostDirEntrySync(marker) !== 'file') {
            throw new Error('ghost disabled marker is not a regular file');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await fs.promises.rm(marker, { force: true });
      } else {
        try {
          if (classifyGhostDirEntrySync(marker) !== 'file') {
            throw new Error('ghost disabled marker is not a regular file');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await fs.promises.writeFile(marker, '');
      }
    } catch (err) {
      return {
        rejection: {
          code: 'io',
          reason: `启停标记写入失败:${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
    if (receiptResult.state === 'approved') {
      try {
        await this.receiptStore.write(
          { ...receiptResult.receipt, enabled },
          { skillSourceDir: dir, requireSkillSnapshot: enabled, relId, assertCurrent },
        );
      } catch (err) {
        if (!enabled) {
          this.options.log?.warn('ghost disable persisted via mirror only; receipt write failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          this.options.onChanged?.(this.list());
          return { ok: true };
        }
        if (markerExisted) {
          await fs.promises.writeFile(marker, '').catch((rollbackErr) => {
            (this.options.log?.error ?? this.options.log?.warn)?.call(
              this.options.log,
              'ghost enable failed and mirror rollback also failed; old clients may see it enabled',
              {
                id,
                error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
              },
            );
          });
        }
        assertCurrent?.();
        return {
          rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    this.options.log?.info('ghost enabled state changed', { id, enabled });
    this.options.onChanged?.(this.list());
    return { ok: true };
  }

  private readNavIcon(dir: string, manifest: GhostManifest): NavIconSources {
    const file = manifest.mainView?.navIcon;
    if (!file) return {};
    try {
      const target = resolveGhostContentPathSync(dir, file, { expect: 'file', label: 'navigation icon' });
      const stampOf = (stat: fs.BigIntStats) => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = this.navIcons.get(target);
      if (cached && cached.stamp === stampOf(fs.lstatSync(target, { bigint: true }))) {
        return cached.icons;
      }
      const read = readBoundedFileNoFollowSyncWithStat(target, NAV_ICON_INPUT_BYTES, { containWithin: fs.realpathSync(dir) });
      if (!read) throw new Error('missing or oversized');
      const result = sanitizeNavIconFile(read.bytes, file);
      const icons: NavIconSources = {};
      const dataUrl = (svg: string) => 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
      if (result.ok) {
        const motion = navIconMotion(result.svg);
        icons.navIconDataUrl = motion?.playback
          ? 'data:image/svg+xml,' + encodeURIComponent(motion.playback.svg)
          : dataUrl(motion?.staticSvg ?? result.svg);
        if (motion) icons.navIconStaticDataUrl = dataUrl(motion.staticSvg);
        if (motion?.playback) icons.navIconPlaybackDurationMs = motion.playback.durationMs;
      }
      if (!result.ok) this.options.log?.warn('ghost navigation icon skipped', { id: manifest.id, code: result.code });
      this.navIcons.delete(target);
      if (this.navIcons.size >= 256) this.navIcons.delete(this.navIcons.keys().next().value!);
      this.navIcons.set(target, { stamp: stampOf(read.stat), icons });
      return icons;
    } catch {
      this.options.log?.warn('ghost navigation icon unavailable', { id: manifest.id });
      return {};
    }
  }

  private readInstalledIconDataUrl(dir: string, manifest: GhostManifest): string | null {
    if (manifest.icon === undefined) return null;
    try {
      const iconPath = resolveGhostContentPathSync(dir, manifest.icon, {
        expect: 'file',
        label: 'ghost icon',
      });
      const bytes = readBoundedFileNoFollowSync(iconPath, GHOST_ICON_MAX_BYTES, {
        containWithin: fs.realpathSync(dir),
      });
      if (bytes === null) {
        this.options.log?.warn('ghost icon skipped: missing or oversize', {
          dir,
          icon: manifest.icon,
        });
        return null;
      }
      return buildIconDataUrl(manifest.icon, bytes);
    } catch {
      this.options.log?.warn('ghost icon skipped: unreadable', { dir, icon: manifest.icon });
      return null;
    }
  }

  async inspect(lizFilePath: string, manifestSource?: 'stored-release'): Promise<
    | {
        manifest: GhostManifest;
        canonicalManifest: GhostManifest;
        unsupportedLegacySlots: string[];
        trust: GhostTrustInfo;
        packageSha256: string;
        rawManifestSha256: string;
        releasedLegacyDigestFormat: unknown;
        iconDataUrl?: string;
      }
    | { rejection: InstallRejection }
  > {
    const parsed = await this.parse(lizFilePath, manifestSource);
    if ('rejection' in parsed) return parsed;
    return {
      manifest: parsed.manifest,
      canonicalManifest: parsed.canonicalManifest,
      unsupportedLegacySlots: parsed.unsupportedLegacySlots,
      trust: parsed.trust,
      packageSha256: parsed.packageSha256,
      rawManifestSha256: parsed.rawManifestSha256,
      releasedLegacyDigestFormat: parsed.releasedLegacyDigestFormat,
      ...(parsed.iconDataUrl !== undefined ? { iconDataUrl: parsed.iconDataUrl } : {}),
    };
  }

  private async parse(lizFilePath: string, manifestSource?: 'stored-release'): Promise<ParsedGhostPackage | { rejection: InstallRejection }> {
    let buf: Buffer;
    try {
      buf = await readRegularFileStableWithLimit(lizFilePath, MAX_NODE_CINDY_FILE_BYTES);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { rejection: { code: 'source-not-found', reason: '文件不存在' } };
      }
      if (err instanceof Error && err.message.includes('exceeds')) {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `文件超过 ${MAX_NODE_CINDY_FILE_BYTES} 字节上限`,
          },
        };
      }
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }

    const packageSha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const locale = this.options.getLocale?.();
    const trustRegistry = structuredClone(this.options.trustRegistry ?? {});
    const trustRegistryKey = JSON.stringify(trustRegistry);
    const cached = this.parsedPackageCache;
    if (
      cached && cached.expiresAt > Date.now() &&
      cached.manifestSource === manifestSource && cached.packageSha256 === packageSha256 && cached.locale === locale &&
      cached.trustRegistry === trustRegistryKey
    ) {
      return cloneParsedGhostPackage(cached.parsed);
    }
    this.parsedPackageCache = null;

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buf);
    } catch {
      return { rejection: { code: 'file-invalid', reason: '不是合法的 .cindy 压缩包' } };
    }
    const allEntries = Object.values(zip.files).filter((e) => !e.name.startsWith('__MACOSX/'));
    if (allEntries.length === 0) {
      return { rejection: { code: 'file-invalid', reason: '压缩包是空的' } };
    }
    if (allEntries.length > MAX_NODE_ZIP_ENTRIES) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `压缩包条目过多:${allEntries.length}(上限 ${MAX_NODE_ZIP_ENTRIES})`,
        },
      };
    }
    const nonCanonicalEntry = allEntries.find((entry) => hasNonCanonicalZipPath(entry.name));
    if (nonCanonicalEntry) {
      return {
        rejection: { code: 'file-invalid', reason: `压缩包内有非法路径:${nonCanonicalEntry.name}` },
      };
    }

    const prefix = detectSingleTopFolderPrefix(allEntries.map((e) => e.name));
    const seenEntryPaths = new Set<string>();
    const aliasedEntry = allEntries.find((entry) => {
      const rel = entry.name.slice(prefix.length).replace(/\/$/, '');
      if (rel.length === 0) return false;
      const folded = rel.toLowerCase();
      if (seenEntryPaths.has(folded)) return true;
      seenEntryPaths.add(folded);
      return false;
    });
    if (aliasedEntry) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `压缩包含大小写折叠后重复的路径:${aliasedEntry.name.slice(prefix.length)}`,
        },
      };
    }
    const reservedHostFile = allEntries.find((entry) => {
      if (entry.dir || !entry.name.startsWith(prefix)) return false;
      const rel = entry.name.slice(prefix.length).toLowerCase();
      return rel === DISABLED_MARKER_FILE || rel === TRUST_METADATA_FILE;
    });
    if (reservedHostFile) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `压缩包不能包含主机保留文件:${reservedHostFile.name.slice(prefix.length)}`,
        },
      };
    }
    const manifestEntry = zip.file(`${prefix}${GHOST_MANIFEST_FILE}`);
    if (!manifestEntry) {
      return {
        rejection: { code: 'file-invalid', reason: `压缩包根部缺少 ${GHOST_MANIFEST_FILE}` },
      };
    }

    let manifestRaw: unknown;
    let manifestBytes: Buffer;
    try {
      manifestBytes = await readZipEntryBufferWithLimit(
        manifestEntry,
        MAX_GHOST_MANIFEST_BYTES,
        GHOST_MANIFEST_FILE,
      );
      manifestRaw = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      return {
        rejection: { code: 'file-invalid', reason: `${GHOST_MANIFEST_FILE} 不是合法 JSON` },
      };
    }
    const reservedNamespace = authorDeclaredNamespaceReason(manifestRaw);
    if (reservedNamespace) {
      return { rejection: { code: 'file-invalid', reason: reservedNamespace } };
    }
    const hostUnsupportedReason = ghostManifestHostUnsupportedReason(manifestRaw);
    if (hostUnsupportedReason) {
      return { rejection: { code: 'host-unsupported', reason: hostUnsupportedReason } };
    }
    const v = manifestSource === 'stored-release' ? validateStoredGhostManifest(manifestRaw) : validateGhostManifest(manifestRaw);
    if (!v.ok) {
      return { rejection: { code: 'file-invalid', reason: `清单不合格:${v.reason}` } };
    }
    if (hasInvalidGhostNavIcon(manifestRaw)) {
      this.options.log?.warn('ghost navigation icon path ignored', { id: v.manifest.id });
    }
    const transportError = ghostDeclaredNetworkTransportRejection(v.manifest);
    if (transportError) return { rejection: { code: 'file-invalid', reason: `NETWORK_INSECURE_ORIGIN: ${transportError}` } };
    if (findFeatureRetirement(v.manifest)) {
      return {
        rejection: {
          code: 'host-unsupported',
          reason: '该插件依赖的内置功能已下线，请使用替代插件。',
        },
      };
    }
    if (!v.manifest.node && buf.byteLength > MAX_BASIC_CINDY_FILE_BYTES) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `普通沙箱插件文件过大:${buf.byteLength} 字节(上限 ${MAX_BASIC_CINDY_FILE_BYTES})`,
        },
      };
    }
    const maxEntries = v.manifest.node ? MAX_NODE_ZIP_ENTRIES : MAX_BASIC_ZIP_ENTRIES;
    if (allEntries.length > maxEntries) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `压缩包条目过多:${allEntries.length}(上限 ${maxEntries})`,
        },
      };
    }
    if (v.manifest.node && !zip.file(`${prefix}${v.manifest.node.entry}`)) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `清单声明了 node.entry,但压缩包内缺少 ${v.manifest.node.entry}`,
        },
      };
    }
    if (v.manifest.mainView && !zip.file(`${prefix}${v.manifest.mainView.html}`)) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `清单声明了 mainView.html,但压缩包内缺少 ${v.manifest.mainView.html}`,
        },
      };
    }
    if (v.manifest.taskView && !zip.file(`${prefix}${v.manifest.taskView.html}`)) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: `清单声明了 taskView.html,但压缩包内缺少 ${v.manifest.taskView.html}`,
        },
      };
    }
    let unavailableUiResources = false;
    for (const resource of getPluginToolUi(v.manifest)?.resources ?? []) {
      const entry = zip.file(`${prefix}${resource.file}`);
      let valid = Boolean(entry && !entry.dir && !isZipSymbolicLink(entry));
      if (valid) {
        try {
          await readZipEntryBufferWithLimit(entry!, MCP_APPS_MAX_BYTES, `plugin App ${resource.file}`);
        } catch {
          valid = false;
        }
      }
      if (!valid) {
        if (manifestSource === 'stored-release') {
          unavailableUiResources = true;
          break;
        }
        return {
          rejection: {
            code: 'file-invalid',
            reason: `mcpApps.ui.resources 文件 ${resource.file} 必须是包内普通文件且不超过 ${MCP_APPS_MAX_BYTES} 字节`,
          },
        };
      }
    }
    let localizedManifest = withGhostResolvedLocale(unavailableUiResources ? withoutToolUi(v.manifest) : v.manifest, locale);
    const localeResources: Record<string, GhostManifestLocaleResource> = {};
    if (v.manifest.locales !== undefined) {
      const resources = new Map<string, GhostManifestLocaleResource>();
      for (const localePath of Object.values(v.manifest.locales)) {
        if (!localePath) continue;
        const localeEntry = zip.file(`${prefix}${localePath}`);
        if (!localeEntry) {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `清单声明了 locale,但压缩包内缺少 ${localePath}`,
            },
          };
        }
        let localeRaw: unknown;
        try {
          localeRaw = JSON.parse(
            (
              await readZipEntryBufferWithLimit(
                localeEntry,
                GHOST_LOCALE_MAX_BYTES,
                `locale ${localePath}`,
              )
            ).toString('utf8'),
          );
        } catch {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `locale 文件不是合法 JSON 或超过 ${GHOST_LOCALE_MAX_BYTES} 字节:${localePath}`,
            },
          };
        }
        const validated = validateGhostManifestLocaleResource(localeRaw, v.manifest);
        if (!validated.ok) {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `locale 文件不合格(${localePath}):${validated.reason}`,
            },
          };
        }
        resources.set(localePath, validated.resource);
        localeResources[localePath] = validated.resource;
      }
      const localePath = ghostLocalePathFor(v.manifest, locale);
      const resource = localePath ? resources.get(localePath) : undefined;
      if (resource) localizedManifest = resolveGhostManifestLocale(localizedManifest, resource);
    }
    const maxUncompressedBytes = v.manifest.node
      ? MAX_NODE_UNCOMPRESSED_BYTES
      : MAX_BASIC_UNCOMPRESSED_BYTES;
    try {
      await assertZipUncompressedLimit(allEntries, maxUncompressedBytes);
    } catch (err) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const signature = await verifyGhostZipSignatures(
      zip,
      prefix,
      v.manifest,
      trustRegistry,
    );
    if (!signature.ok) {
      return { rejection: { code: 'file-invalid', reason: `签名验证失败:${signature.reason}` } };
    }

    let iconDataUrl: string | undefined;
    if (v.manifest.icon !== undefined) {
      const iconEntry = zip.file(`${prefix}${v.manifest.icon}`);
      if (!iconEntry) {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `清单声明了 icon,但压缩包内缺少 ${v.manifest.icon}`,
          },
        };
      }
      let iconData: Buffer;
      try {
        iconData = await readZipEntryBufferWithLimit(iconEntry, GHOST_ICON_MAX_BYTES, 'icon');
      } catch {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `icon 过大(上限 ${GHOST_ICON_MAX_BYTES} 字节)`,
          },
        };
      }
      iconDataUrl = (await buildCompactIconDataUrl(v.manifest.icon, iconData)) ?? undefined;
    }

    for (const skillItem of v.manifest.skill?.items ?? []) {
      const relPath = `${skillItem.dir}/SKILL.md`;
      const skillEntry = zip.file(`${prefix}${relPath}`);
      if (!skillEntry) {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `skill 条目声明了 ${skillItem.dir},但压缩包内缺少 ${relPath}`,
          },
        };
      }
      let skillMd: Buffer;
      try {
        skillMd = await readZipEntryBufferWithLimit(
          skillEntry,
          GHOST_SKILL_MD_MAX_BYTES,
          `skill ${relPath}`,
        );
      } catch {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `${relPath} 过大(上限 ${GHOST_SKILL_MD_MAX_BYTES} 字节)`,
          },
        };
      }
      const consistencyError = checkSkillMdConsistency(skillMd.toString('utf8'), skillItem);
      if (consistencyError) {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `skill 条目 ${skillItem.dir}:${consistencyError}`,
          },
        };
      }
    }

    const validatedManualEntries = new Set<string>();
    for (const manualItem of v.manifest.manual?.items ?? []) {
      const unitPrefix = `${prefix}${manualItem.dir}/`;
      const entryPath = `${unitPrefix}${GHOST_MANUAL_ENTRY_FILE}`;
      const entry = zip.file(entryPath);
      if (!entry || entry.dir || isZipSymbolicLink(entry)) {
        return {
          rejection: {
            code: 'file-invalid',
            reason: `manual 条目声明了 ${manualItem.dir},但压缩包内缺少普通文件 ${manualItem.dir}/${GHOST_MANUAL_ENTRY_FILE}`,
          },
        };
      }
      const unitEntries = allEntries.filter(
        (candidate) => {
          const normalizedName = candidate.name.replace(/\\/g, '/');
          return normalizedName.startsWith(unitPrefix) && normalizedName !== unitPrefix;
        },
      );
      for (const manualEntry of unitEntries) {
        const normalizedEntryName = manualEntry.name.replace(/\\/g, '/');
        const relativePath = normalizedEntryName.slice(unitPrefix.length).replace(/\/$/, '');
        if (relativePath.length === 0) continue;
        if (
          manualEntry.name.includes('\\') ||
          isZipSymbolicLink(manualEntry) ||
          ghostManualLogicalPathForEntry(
            manualItem.name,
            relativePath,
            manualEntry.dir ? 'directory' : 'file',
          ) === null
        ) {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `manual 条目无法形成合法 ghost_manual 路径:${manualItem.dir}/${relativePath}`,
            },
          };
        }
        if (manualEntry.dir) continue;
        if (validatedManualEntries.has(manualEntry.name)) continue;
        let manualBytes: Buffer;
        try {
          manualBytes = await readZipEntryBufferWithLimit(
            manualEntry,
            GHOST_MANUAL_MD_MAX_BYTES,
            `manual ${manualItem.dir}/${relativePath}`,
          );
        } catch {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `${manualItem.dir}/${relativePath} 过大(上限 ${GHOST_MANUAL_MD_MAX_BYTES} 字节)`,
            },
          };
        }
        const decoded = decodeGhostManualMarkdown(manualBytes);
        if (!decoded.ok) {
          return {
            rejection: {
              code: 'file-invalid',
              reason: `manual 文件不合格(${manualItem.dir}/${relativePath}):${decoded.reason}`,
            },
          };
        }
        validatedManualEntries.add(manualEntry.name);
      }
    }

    const parsed: ParsedGhostPackage = {
      ...(unavailableUiResources ? { unavailableUiResources: true as const } : {}),
      manifest: localizedManifest,
      approvedManifest: v.manifest,
      canonicalManifest: v.manifest,
      localeResources,
      unsupportedLegacySlots: v.unsupportedLegacySlots,
      trust: signature.trust,
      packageSha256,
      rawManifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
      releasedLegacyDigestFormat: ghostManifestToLegacyV2DigestFormat(
        v.manifest,
        manifestRaw,
      ),
      ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
      allEntries,
      prefix,
    };
    if (buf.byteLength <= MAX_BASIC_CINDY_FILE_BYTES) {
      this.parsedPackageCache = {
        manifestSource,
        packageSha256,
        locale,
        trustRegistry: trustRegistryKey,
        expiresAt: Date.now() + 60_000,
        parsed,
      };
    }
    return cloneParsedGhostPackage(parsed);
  }

  async install(
    lizFilePath: string,
    opts?: {
      taskCapabilityApproved?: true;
      targetCapabilityApproved?: true;
      uiCapabilityApproved?: boolean;
      notify?: boolean;
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      approvedControlPoints?: readonly string[];
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      approvedHarnesses?: readonly string[];
      approvedByokModelRelay?: readonly string[];
      deferredDownloadHosts?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedComposerPet?: string;
      approvedMessageActions?: string;
      approvedFileOpenerExtensions?: readonly string[];
      approvedSelfUpdate?: string;
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      initiallyEnabled?: boolean;
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      registrySource?: PluginInstanceSource;
      pluginId?: string | null;
      namespace?: string | null;
      reclaimLegacyBareInstance?: boolean;
      marketRouteChange?: MarketRouteChange;
      assertMutationCurrent?: () => void;
      beforePackagePlacement?: () => void;
    },
  ) {
    return this.runExclusiveMutation(() => this.installUnlocked(lizFilePath, opts));
  }

  private async installUnlocked(
    lizFilePath: string,
    opts?: {
      taskCapabilityApproved?: true;
      targetCapabilityApproved?: true;
      uiCapabilityApproved?: boolean;
      notify?: boolean;
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      approvedControlPoints?: readonly string[];
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      approvedHarnesses?: readonly string[];
      approvedByokModelRelay?: readonly string[];
      deferredDownloadHosts?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedComposerPet?: string;
      approvedMessageActions?: string;
      approvedFileOpenerExtensions?: readonly string[];
      approvedSelfUpdate?: string;
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      initiallyEnabled?: boolean;
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      registrySource?: PluginInstanceSource;
      pluginId?: string | null;
      namespace?: string | null;
      reclaimLegacyBareInstance?: boolean;
      marketRouteChange?: MarketRouteChange;
      assertMutationCurrent?: () => void;
      beforePackagePlacement?: () => void;
    },
  ): Promise<{ ghost: InstalledGhost } | { rejection: InstallRejection }> {
    const initiallyEnabled = opts?.initiallyEnabled ?? true;
    const parsed = await this.parse(lizFilePath, opts?.manifestSource);
    if ('rejection' in parsed) return parsed;
    if (
      opts?.expectedPackageSha256 !== undefined &&
      parsed.packageSha256 !== opts.expectedPackageSha256
    ) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: '插件文件在检查后发生了变化，请重新选择',
        },
      };
    }
    const {
      manifest,
      approvedManifest,
      localeResources,
      packageSha256,
      iconDataUrl,
      allEntries,
      prefix,
    } = parsed;
    const clearBuiltinTombstoneOnCommit =
      this.options.isTrustedBundledId?.(manifest.id) === true &&
      this.options.clearBuiltinTombstone !== undefined;
    const trust = opts?.trustOverride === 'cindy-official'
      ? CINDY_OFFICIAL_GHOST_TRUST
      : parsed.trust;

    const root = this.contentRootDir();
    const identity = createPluginLogicalIdentity(opts?.namespace ?? null, manifest.id);
    const registrySource = opts?.registrySource ??
      (opts?.installOrigin === 'agent-forge' ? 'agent-forge' : 'manual');
    const preflight = this.scanInstalled();
    const placement = this.planInstancePlacement(
      preflight.registry,
      manifest.id, identity.namespace, registrySource, opts?.pluginId, opts?.reclaimLegacyBareInstance === true,
    );
    if (placement.kind === 'blocked') {
      const pendingUninstall = this.startupUninstallRejection(placement.relId);
      return { rejection: pendingUninstall ?? { code: 'already-installed', reason: placement.reason } };
    }
    const instanceKey = placement.instanceKey;
    const relId = placement.relId;
    const recoveryResult = await this.withInstallApprovalLock(relId, async () => {
      opts?.assertMutationCurrent?.();
      const pending = this.receiptStore.readPendingMutationSync(relId);
      if (pending.state === 'valid' && pending.mutation.kind === 'uninstall') {
        if (this.isRealDirChildRel(relId)) return 'startup-pending';
        if (!await this.recoverUninstallBeforeInstall(relId, pending.mutation)) return 'cleanup-pending';
      } else if (pending.state !== 'missing') {
        return 'io';
      }
      return 'proceed';
    });
    if (recoveryResult === 'startup-pending') return { rejection: STARTUP_UNINSTALL_CLEANUP_PENDING };
    if (recoveryResult === 'cleanup-pending') {
      return { rejection: { code: 'uninstall-cleanup-pending', reason: '上次插件卸载未完成，请稍后重试安装' } };
    }
    if (recoveryResult === 'io') {
      return { rejection: { code: 'io', reason: '意识正在恢复，请稍后重试' } };
    }
    if (findInstalledGhostByIdentity(preflight.ghosts, identity)) {
      return { rejection: { code: 'already-installed', reason: `意识 ${manifest.id} 已装入` } };
    }
    const physicalRel = this.resolvePhysicalRelId(relId) ?? relId;
    if (physicalRel !== relId && this.isRealDirChildRel(physicalRel)) {
      return { rejection: { code: 'already-installed', reason: `意识 ${manifest.id} 已装入` } };
    }
    const finalDir = this.contentPath(relId);
    if (await pathExists(finalDir)) {
      return { rejection: { code: 'already-installed', reason: `意识 ${manifest.id} 已装入` } };
    }
    const pendingInstall = await this.resolvePendingNamespaceInstall(manifest.id, identity.namespace);
    if (pendingInstall.kind === 'already-installed') {
      return { rejection: { code: 'already-installed', reason: `意识 ${manifest.id} 已装入` } };
    }
    if (pendingInstall.kind === 'wait') {
      return { rejection: { code: 'namespace-migration-pending', reason: pendingInstall.reason } };
    }
    await fs.promises.mkdir(path.dirname(finalDir), { recursive: true });
    this.contentPath(relId);

    if (manifest.command !== undefined) {
      const holder = findConflictingGhostCommand(this.list(), manifest.command, {
        incomingNamespace: identity.namespace,
      });
      if (holder) {
        return {
          rejection: {
            code: 'command-conflict',
            reason: `指令 /${manifest.command} 已被已装意识「${holder.manifest.name}」(${holder.manifest.id})占用`,
          },
        };
      }
    }

    const stagingDir = path.join(
      root,
      `.cindy-installing-${pluginStoragePart(identity)}-${crypto.randomBytes(4).toString('hex')}`,
    );
    const receiptRevision = crypto.randomUUID();
    let receipt: GhostInstallReceipt | undefined;
    try {
      await this.extractToStaging(allEntries, prefix, stagingDir, {
        disabled: !initiallyEnabled,
        maxUncompressedBytes: manifest.node
          ? MAX_NODE_UNCOMPRESSED_BYTES
          : MAX_BASIC_UNCOMPRESSED_BYTES,
        trust,
      });
      opts?.assertMutationCurrent?.();
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'install',
        packageSha256,
        receiptRevision,
        ...(clearBuiltinTombstoneOnCommit ? { clearBuiltinTombstone: true } : {}),
        ...(opts?.marketRouteChange ? { marketRouteChange: opts.marketRouteChange } : {}),
      });
      this.untrustedApprovals.add(this.isolationKey(relId));
      try {
        await this.renameManagedDir(
          stagingDir,
          finalDir,
          'install placement',
          manifest.id,
          opts?.beforePackagePlacement,
        );
      } catch (error) {
        const finalDirAbsent = await fs.promises
          .lstat(finalDir)
          .then(() => false)
          .catch((statError) => (statError as NodeJS.ErrnoException).code === 'ENOENT');
        if (finalDirAbsent) {
          try {
            await this.receiptStore.clearPendingMutation(relId);
            this.untrustedApprovals.delete(this.isolationKey(relId));
          } catch (clearError) {
            this.options.log?.warn('ghost install journal cleanup failed after placement error', {
              id: manifest.id,
              error: clearError instanceof Error ? clearError.message : String(clearError),
            });
          }
        }
        throw error;
      }
      try {
        receipt = createGhostInstallReceipt({
          manifest: approvedManifest,
          ...(parsed.unavailableUiResources ? { unavailableUiResources: true as const } : {}),
          localeResources,
          enabled: initiallyEnabled,
          ...(opts?.uiCapabilityApproved === true && pluginHasToolUi(manifest) ? { uiCapabilityApproved: true as const } : {}),
          ...(opts?.taskCapabilityApproved === true && approvedManifest.agent?.tasks === true ? {taskCapabilityApproved:true as const} : {}),
          ...(opts?.targetCapabilityApproved === true && approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true ? {targetCapabilityApproved:true as const} : {}),
          ...(opts?.delegationCapabilityApproved === true && approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true && approvedManifest.agent.delegation === true ? {delegationCapabilityApproved:true as const} : {}),
          ...(opts?.approvedControlPoints?.length ? { approvedControlPoints: opts.approvedControlPoints } : {}),
          ...(opts?.approvedAutoTools?.length ? { approvedAutoTools: opts.approvedAutoTools } : {}),
          approvedCindyModelActions: opts?.approvedCindyModelActions,
          approvedHarnesses: opts?.approvedHarnesses,
          approvedByokModelRelay: opts?.approvedByokModelRelay,
          deferredDownloadHosts: opts?.deferredDownloadHosts,
          approvedRuntimeDefaultOn: opts?.approvedRuntimeDefaultOn,
          approvedComposerPet: opts?.approvedComposerPet,
          approvedMessageActions: opts?.approvedMessageActions,
          approvedFileOpenerExtensions: opts?.approvedFileOpenerExtensions,
          approvedSelfUpdate: opts?.approvedSelfUpdate,
          ...(opts?.observeCapabilityApproved === true && approvedManifest.agent?.observe === true ? {observeCapabilityApproved:true as const} : {}),
          ...(opts?.companionsCapabilityApproved === true && approvedManifest.agent?.companions === true ? { companionsCapabilityApproved: true as const } : {}),
          ...(opts?.checksCapabilityApproved === true && approvedManifest.agent?.checks === true ? { checksCapabilityApproved: true as const } : {}),
          trust,
          skillContentSha256: await this.hashSkillContentFromPackage(
            approvedManifest,
            allEntries,
            prefix,
          ),
          packageSha256,
          revision: receiptRevision,
          ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
          ...(opts?.installOrigin ? { installOrigin: opts.installOrigin } : {}),
          ...this.persistedNamespaceFields(opts ?? {}, null),
        });
        await this.receiptStore.write(receipt, { skillSourceDir: finalDir, relId, assertCurrent: opts?.assertMutationCurrent });
        let tombstoneClearPending = false;
        if (clearBuiltinTombstoneOnCommit) {
          try {
            this.options.clearBuiltinTombstone?.(manifest.id);
          } catch (error) {
            tombstoneClearPending = true;
            (this.options.log?.error ?? this.options.log?.warn)?.call(
              this.options.log,
              'builtin tombstone clear deferred to install recovery',
              {
                id: manifest.id,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
        }
        if (!tombstoneClearPending) {
          try {
            if (opts?.marketRouteChange) this.settleMarketReplacement(relId, opts.marketRouteChange, receipt, opts.assertMutationCurrent);
            await this.receiptStore.clearPendingMutation(relId);
            this.untrustedApprovals.delete(this.isolationKey(relId));
          } catch {
          }
        } else {
          this.untrustedApprovals.delete(this.isolationKey(relId));
        }
      } catch (error) {
        try {
          await fs.promises.rm(finalDir, { recursive: true, force: true });
          await this.receiptStore.clearPendingMutation(relId);
          this.untrustedApprovals.delete(this.isolationKey(relId));
        } catch (rollbackError) {
          (this.options.log?.error ?? this.options.log?.warn)?.call(
            this.options.log,
            'ghost install approval failed and rollback remains pending',
            {
              id: manifest.id,
              error:
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            },
          );
        }
        throw error;
      }
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof InstallExtractError) {
        return { rejection: { code: 'file-invalid', reason: err.message } };
      }
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }
    if (!receipt) {
      return { rejection: { code: 'io', reason: '安装批准状态未能生成' } };
    }

    this.publishInstalledInstance({
      instanceKey,
      contentRelId: relId,
      ghostId: manifest.id,
      namespace: identity.namespace,
      namespaceState: 'confirmed',
      pluginId: opts?.pluginId ?? null,
      source: registrySource,
      receiptRevision: receipt.revision,
      packageSha256: receipt.packageSha256 ?? null,
      active: true,
    });
    const ghost: InstalledGhost = {
      manifest,
      ...this.readNavIcon(finalDir, manifest),
      dir: finalDir,
      instanceKey,
      enabled: initiallyEnabled,
      approval: { state: 'approved', revision: receipt.revision },
      trust,
      ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
      ...this.persistedNamespaceFields(opts ?? {}, null),
    };
    this.options.log?.info('ghost installed', { id: manifest.id, version: manifest.version });
    const projected = this.projectCommittedMutationResult(ghost);
    if (opts?.notify !== false) this.options.onChanged?.(projected.list);
    return { ghost: projected.ghost };
  }

  async update(
    lizFilePath: string,
    opts: {
      taskCapabilityApproved?: true;
      targetCapabilityApproved?: true;
      uiCapabilityApproved?: boolean;
      notify?: boolean;
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      approvedControlPoints?: readonly string[];
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      approvedHarnesses?: readonly string[];
      approvedByokModelRelay?: readonly string[];
      deferredDownloadHosts?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedComposerPet?: string;
      approvedMessageActions?: string;
      approvedFileOpenerExtensions?: readonly string[];
      approvedSelfUpdate?: string;
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      expectedInstalledApproval: string;
      expectedInstalledInstanceId?: string;
      seededMarketRecovery?: { pluginId: string; sourceDir: string };
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      namespace?: string | null;
      sourceStateArchiveId?: string;
      expectedLegacyForgePackageSha256?: string;
      marketRouteChange?: MarketRouteChange;
      withCredentialMutation?: <T>(operation: () => Promise<T>) => Promise<T>;
      simulatorPreviousRelId?: string;
      simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
      assertMutationCurrent?: () => void;
      beforePackageCommit?: () => GhostPackageCommitPreparation | void;
      onPackagePlaced?: () => void;
    },
  ) {
    return this.runExclusiveMutation(() => opts.withCredentialMutation
      ? opts.withCredentialMutation(() => this.updateUnlocked(lizFilePath, opts))
      : this.updateUnlocked(lizFilePath, opts));
  }

  private async updateUnlocked(
    lizFilePath: string,
    opts: {
      taskCapabilityApproved?: true;
      targetCapabilityApproved?: true;
      uiCapabilityApproved?: boolean;
      notify?: boolean;
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      approvedControlPoints?: readonly string[];
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      approvedHarnesses?: readonly string[];
      approvedByokModelRelay?: readonly string[];
      deferredDownloadHosts?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedComposerPet?: string;
      approvedMessageActions?: string;
      approvedFileOpenerExtensions?: readonly string[];
      approvedSelfUpdate?: string;
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      expectedInstalledApproval: string;
      expectedInstalledInstanceId?: string;
      seededMarketRecovery?: { pluginId: string; sourceDir: string };
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      namespace?: string | null;
      sourceStateArchiveId?: string;
      expectedLegacyForgePackageSha256?: string;
      marketRouteChange?: MarketRouteChange;
      simulatorPreviousRelId?: string;
      simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
      assertMutationCurrent?: () => void;
      beforePackageCommit?: () => GhostPackageCommitPreparation | void;
      onPackagePlaced?: () => void;
    },
  ): Promise<{ ghost: InstalledGhost } | { rejection: InstallRejection }> {
    const parsed = await this.parse(lizFilePath, opts?.manifestSource);
    if ('rejection' in parsed) return parsed;
    if (
      opts?.expectedPackageSha256 !== undefined &&
      parsed.packageSha256 !== opts.expectedPackageSha256
    ) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: '插件文件在检查后发生了变化，请重新选择',
        },
      };
    }
    const {
      manifest,
      approvedManifest,
      localeResources,
      packageSha256,
      iconDataUrl,
      allEntries,
      prefix,
    } = parsed;
    const trust = opts?.trustOverride === 'cindy-official'
      ? CINDY_OFFICIAL_GHOST_TRUST
      : parsed.trust;

    const root = this.contentRootDir();
    const identity = createPluginLogicalIdentity(opts.namespace ?? null, manifest.id);
    const selectedInstance = opts.expectedInstalledInstanceId === undefined ? undefined
      : this.syncInstanceRegistry().instances[opts.expectedInstalledInstanceId];
    if (opts.expectedInstalledInstanceId !== undefined &&
        (this.instanceRegistryService.isBlocked() || !selectedInstance?.active ||
          selectedInstance.instanceKey !== opts.expectedInstalledInstanceId ||
          selectedInstance.ghostId !== manifest.id ||
          !isValidPluginInstallRelId(selectedInstance.contentRelId) ||
          (selectedInstance.namespaceState === 'pending'
            ? opts.namespace !== undefined
            : selectedInstance.namespace !== opts.namespace))) {
      return { rejection: { code: 'state-changed', reason: '插件安装状态在检查后发生了变化，请重试' } };
    }
    const relId = selectedInstance?.contentRelId ??
      this.resolvePhysicalRelId(pluginNewInstallRelId(identity), true) ?? pluginNewInstallRelId(identity);
    const previousRelId = opts.simulatorPreviousRelId;
    const sourceRelId = previousRelId ?? relId;
    if (previousRelId !== undefined &&
        (!validSimulatorMigration(previousRelId, manifest.id, opts.namespace) ||
          opts.sourceStateArchiveId !== undefined || this.recoveryEntryKind(this.contentPath(relId)) !== 'missing' ||
          findInstanceByContentRelId(this.syncInstanceRegistry(), relId) !== undefined ||
          this.receiptStore.readForRecovery(relId).state !== 'missing')) {
      return { rejection: { code: 'state-changed', reason: 'Simulator migration target changed' } };
    }
    if (this.hasPendingMutationJournal(relId)) {
      this.untrustedApprovals.add(this.isolationKey(relId));
      return { rejection: this.startupUninstallRejection(relId) ?? { code: 'io', reason: '意识正在恢复，请稍后重试' } };
    }
    const fromPart = selectedInstance?.instanceKey ?? this.storageKeyForContent(relId);
    const archiveId = opts.sourceStateArchiveId;
    if (opts.expectedLegacyForgePackageSha256 !== undefined) {
      const target = this.pendingLegacyForgeUpdateTarget(manifest.id);
      if (!target || target.packageSha256 !== opts.expectedLegacyForgePackageSha256 ||
          ghostInstallApprovalToken(target.ghost.approval) !== opts.expectedInstalledApproval ||
          hasDeliveryNamespace(opts) || opts.installOrigin !== 'agent-forge' || archiveId !== undefined ||
          this.contentPath(relId) !== target.ghost.dir) {
        return { rejection: { code: 'state-changed', reason: '旧 Forge 插件实例或来源已变化，请重新检查' } };
      }
    }
    if (archiveId !== undefined &&
        (!isValidGhostSourceStateArchiveId(archiveId) || archiveId === fromPart ||
          !this.archiveHandlers && !this.options.onArchiveSourceState)) {
      return { rejection: { code: 'io', reason: 'source state archive identity or callback unavailable' } };
    }
    const finalDir = this.contentPath(relId);
    const sourceDir = this.contentPath(sourceRelId);
    if (!this.isRealDirChildRel(sourceRelId) || this.hasPendingMutationJournal(sourceRelId)) {
      return {
        rejection: selectedInstance
          ? { code: 'state-changed', reason: '插件安装状态在检查后发生了变化，请重试' }
          : { code: 'not-installed', reason: `意识 ${manifest.id} 未装入,无从更新` },
      };
    }
    const approvalResult = this.readApproval(sourceRelId);
    if (selectedInstance && approvalResult.state === 'approved' &&
        hasDeliveryNamespace(approvalResult.receipt) && approvalResult.receipt.namespace !== opts.namespace) {
      const recovery = opts.seededMarketRecovery;
      const mayRecover = recovery && opts.manifestSource === 'stored-release' &&
        selectedInstance.namespaceState === 'unconfirmed' && selectedInstance.source === 'market' &&
        selectedInstance.pluginId === recovery.pluginId && selectedInstance.contentRelId === manifest.id &&
        typeof opts.namespace === 'string' && opts.namespace !== LOCAL_PLUGIN_NAMESPACE &&
        approvalResult.receipt.namespace === null &&
        this.options.isTrustedBundledId?.(manifest.id) === true &&
        this.options.isTrustedBundledSource?.(manifest.id, recovery.sourceDir) === true;
      if (!mayRecover || !approvalResult.receipt.packageSha256 ||
          await hashApprovedDirectory(recovery.sourceDir) !== approvalResult.receipt.packageSha256 ||
          await hashApprovedDirectory(sourceDir) !== approvalResult.receipt.packageSha256 ||
          approvalTokenFor(this.readApproval(sourceRelId)) !== opts.expectedInstalledApproval) {
        return { rejection: { code: 'state-changed', reason: '插件安装状态在检查后发生了变化，请重试' } };
      }
    }
    if (previousRelId && (approvalResult.state !== 'approved' || approvalResult.receipt.namespace != null)) {
      return { rejection: { code: 'state-changed', reason: 'Simulator migration needs an approved root installation' } };
    }
    if (previousRelId && opts.simulatorMarketRelease && approvalResult.state === 'approved' &&
        approvalResult.receipt.packageSha256 &&
        approvalResult.receipt.packageSha256 !== opts.simulatorMarketRelease.previousPackageSha256) {
      return { rejection: { code: 'state-changed', reason: 'Simulator migration package provenance changed' } };
    }
    const actualApproval = approvalTokenFor(approvalResult);
    if (actualApproval !== opts.expectedInstalledApproval) {
      return {
        rejection: {
          code: 'state-changed',
          reason: '插件安装状态在检查后发生了变化，请重试',
        },
      };
    }
    const installOrigin = opts.installOrigin;
    const retainedSimulatorRelId = previousRelId ??
      (approvalResult.state === 'approved' ? approvalResult.receipt.simulatorPreviousRelId : undefined);
    const enabled =
      approvalResult.state === 'approved'
        ?
          this.effectiveEnabled(sourceDir, approvalResult.receipt.enabled)
        : approvalResult.state === 'legacy-unapproved'
          ? !this.isDisabledMarkerPresentSync(sourceDir)
          : false;

    if (manifest.command !== undefined) {
      const holder = findConflictingGhostCommand(this.list(), manifest.command, {
        incomingNamespace: identity.namespace,
        exemptPhysicalRelId: sourceRelId,
      });
      if (holder) {
        return {
          rejection: {
            code: 'command-conflict',
            reason: `指令 /${manifest.command} 已被已装意识「${holder.manifest.name}」(${holder.manifest.id})占用`,
          },
        };
      }
    }

    const rand = crypto.randomBytes(4).toString('hex');
    const workName = pluginInstallStoragePart(relId);
    const stagingDir = path.join(root, `.cindy-installing-${workName}-${rand}`);
    const backupDir = path.join(root, `.cindy-updating-${workName}-${rand}`);
    try {
      await this.extractToStaging(allEntries, prefix, stagingDir, {
        disabled: !enabled,
        maxUncompressedBytes: manifest.node
          ? MAX_NODE_UNCOMPRESSED_BYTES
          : MAX_BASIC_UNCOMPRESSED_BYTES,
        trust,
      });
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof InstallExtractError) {
        return { rejection: { code: 'file-invalid', reason: err.message } };
      }
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }

    const receiptRevision = crypto.randomUUID();
    try {
      opts?.assertMutationCurrent?.();
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        receiptRevision,
        phase: 'prepared',
        ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
        ...(archiveId !== undefined ? { sourceStateArchiveId: archiveId } : {}),
        ...(opts.marketRouteChange ? { marketRouteChange: opts.marketRouteChange } : {}),
        ...(approvalResult.state === 'approved' && approvalResult.receipt.packageSha256
          ? { oldPackageSha256: approvalResult.receipt.packageSha256 }
          : {}),
      });
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }
    this.untrustedApprovals.add(this.isolationKey(relId));
    this.untrustedApprovals.add(this.isolationKey(sourceRelId));
    const clearUpdateQuarantineAfterRollback = async (): Promise<void> => {
      try {
        if (previousRelId) await this.receiptStore.remove(relId);
        await this.receiptStore.clearPendingMutation(relId);
        this.untrustedApprovals.delete(this.isolationKey(relId));
        this.untrustedApprovals.delete(this.isolationKey(sourceRelId));
      } catch {
      }
    };
    const publishTogether = Boolean(opts.marketRouteChange && opts.assertMutationCurrent);
    try {
      if (!publishTogether) await this.renameManagedDir(sourceDir, backupDir, 'update backup', manifest.id, opts.assertMutationCurrent);
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await clearUpdateQuarantineAfterRollback();
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }
    if (!publishTogether) await this.receiptStore
      .writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        receiptRevision,
        phase: 'backed-up',
        ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
        ...(archiveId !== undefined ? { sourceStateArchiveId: archiveId } : {}),
        ...(opts.marketRouteChange ? { marketRouteChange: opts.marketRouteChange } : {}),
        ...(approvalResult.state === 'approved' && approvalResult.receipt.packageSha256
          ? { oldPackageSha256: approvalResult.receipt.packageSha256 }
          : {}),
      })
      .catch((error) => {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'ghost update phase journal write failed; continuing with recoverable marker',
          {
            id: manifest.id,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      });
    try {
      if (!publishTogether) await this.renameManagedDir(stagingDir, finalDir, 'update placement', manifest.id, opts.assertMutationCurrent);
    } catch (err) {
      let rolledBack = true;
      await this.renameManagedDir(backupDir, sourceDir, 'update rollback', manifest.id).catch((rollbackErr) => {
        rolledBack = false;
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'ghost update rollback failed; install dir left inconsistent',
          {
            id: manifest.id,
            backupDir,
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          },
        );
      });
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (rolledBack) {
        await clearUpdateQuarantineAfterRollback();
      }
      return {
        rejection: {
          code: 'io',
          reason: err instanceof Error ? err.message : String(err),
          ...(rolledBack ? {} : { rollbackFailed: true }),
        },
      };
    }
    let packageCommitPreparation: GhostPackageCommitPreparation | undefined;
    let archiveAttempted = false;
    let archiveCompleted = false;
    let receipt: GhostInstallReceipt;
    try {
      if (archiveId !== undefined) {
        archiveAttempted = true;
        await this.moveSourceState(fromPart, archiveId, opts.assertMutationCurrent);
        archiveCompleted = true;
      }
      packageCommitPreparation = opts.beforePackageCommit?.() ?? undefined;
      receipt = createGhostInstallReceipt({
        ...(retainedSimulatorRelId ? { simulatorPreviousRelId: retainedSimulatorRelId } : {}),
        ...(previousRelId && opts.simulatorMarketRelease ? { simulatorMarketRelease: opts.simulatorMarketRelease } : {}),
        manifest: approvedManifest,
        ...(parsed.unavailableUiResources ? { unavailableUiResources: true as const } : {}),
        localeResources,
        enabled,
        ...((opts.uiCapabilityApproved === true || (opts.uiCapabilityApproved !== false && archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.uiCapabilityApproved === true)) && pluginHasToolUi(manifest) ? { uiCapabilityApproved: true as const } : {}),
        ...((opts.taskCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.taskCapabilityApproved === true)) &&
          approvedManifest.agent?.tasks === true ? { taskCapabilityApproved: true as const } : {}),
        ...((opts.targetCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.targetCapabilityApproved === true)) &&
          approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true ? { targetCapabilityApproved: true as const } : {}),
        ...((opts.delegationCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.delegationCapabilityApproved === true)) &&
          approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true && approvedManifest.agent.delegation === true ? { delegationCapabilityApproved: true as const } : {}),
        approvedControlPoints: [
          ...(opts.approvedControlPoints ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedControlPoints ?? [] : []),
        ],
        approvedAutoTools: [
          ...(opts.approvedAutoTools ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedAutoTools ?? [] : []),
        ],
        approvedCindyModelActions: [
          ...(opts.approvedCindyModelActions ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedCindyModelActions ?? [] : []),
        ],
        approvedComposerPet: opts.approvedComposerPet ?? (archiveId === undefined && approvalResult.state === 'approved'
          ? approvalResult.receipt.approvedComposerPet : undefined),
        approvedMessageActions: opts.approvedMessageActions ?? (archiveId === undefined && approvalResult.state === 'approved'
          ? approvalResult.receipt.approvedMessageActions : undefined),
        approvedSelfUpdate: opts.approvedSelfUpdate ?? (archiveId === undefined && approvalResult.state === 'approved'
          ? approvalResult.receipt.approvedSelfUpdate : undefined),
        approvedFileOpenerExtensions: [
          ...(opts.approvedFileOpenerExtensions ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved'
            ? approvalResult.receipt.approvedFileOpenerExtensions ?? [] : []),
        ],
        deferredDownloadHosts: opts.deferredDownloadHosts,
        approvedByokModelRelay: [
          ...(opts.approvedByokModelRelay ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedByokModelRelay ?? [] : []),
        ],
        approvedHarnesses: [
          ...(opts.approvedHarnesses ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedHarnesses ?? [] : []),
        ],
        approvedRuntimeDefaultOn: opts.approvedRuntimeDefaultOn === true ||
          (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.approvedRuntimeDefaultOn === true),
        ...((opts.observeCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.observeCapabilityApproved === true)) &&
          approvedManifest.agent?.observe === true ? { observeCapabilityApproved: true as const } : {}),
        ...((opts.companionsCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.companionsCapabilityApproved === true)) &&
          approvedManifest.agent?.companions === true ? { companionsCapabilityApproved: true as const } : {}),
        ...((opts.checksCapabilityApproved === true || (archiveId === undefined && approvalResult.state === 'approved' && approvalResult.receipt.checksCapabilityApproved === true)) &&
          approvedManifest.agent?.checks === true ? { checksCapabilityApproved: true as const } : {}),
        trust,
        skillContentSha256: await this.hashSkillContentFromPackage(
          approvedManifest,
          allEntries,
          prefix,
        ),
        packageSha256,
        revision: receiptRevision,
        ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
        ...(installOrigin ? { installOrigin } : {}),
        ...(approvalResult.state === 'approved' &&
          legacyFirstPartyEligibilityAfterUpdate(approvalResult.receipt, archiveId !== undefined)
          ? { legacyFirstPartyEligible: true } : {}),
        ...this.persistedNamespaceFields(opts, approvalResult.state === 'approved' ? approvalResult.receipt : null),
      });
      await this.receiptStore.write(receipt, {
        skillSourceDir: publishTogether ? stagingDir : finalDir, relId, assertCurrent: opts.assertMutationCurrent,
        publishWithPackage: publishTogether ? publishReceipt => {
          if (approvalTokenFor(this.receiptStore.read(sourceRelId)) !== opts.expectedInstalledApproval)
            throw new Error('Plugin approval changed before publication');
          fs.renameSync(sourceDir, backupDir);
          try {
            fs.renameSync(stagingDir, finalDir);
            try { publishReceipt(); }
            catch (error) { fs.renameSync(finalDir, stagingDir); throw error; }
          } catch (error) { fs.renameSync(backupDir, sourceDir); throw error; }
        } : undefined,
      });
    } catch (err) {
      let archiveRestored = !archiveAttempted;
      if (archiveCompleted && archiveId !== undefined) {
        try {
          await this.moveSourceState(archiveId, fromPart, opts.assertMutationCurrent);
          const pending = this.receiptStore.readPendingMutationSync(relId);
          if (pending.state !== 'valid' || pending.mutation.kind !== 'update') {
            throw new Error('source archive rollback journal unavailable');
          }
          await this.receiptStore.writePendingMutation(relId, { ...pending.mutation, phase: 'prepared' });
          archiveRestored = true;
        } catch (rollbackError) {
          this.options.log?.warn('ghost source archive rollback failed', {
            id: manifest.id, error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          });
        }
      }
      let sideEffectRolledBack = archiveRestored && !(
        err instanceof Error &&
        'rollbackFailed' in err &&
        err.rollbackFailed === true
      );
      if (packageCommitPreparation && archiveRestored) {
        try {
          packageCommitPreparation.rollback();
        } catch (rollbackErr) {
          sideEffectRolledBack = false;
          (this.options.log?.error ?? this.options.log?.warn)?.call(
            this.options.log,
            'ghost update side-effect rollback failed',
            {
              id: manifest.id,
              error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            },
          );
        }
      }
      let directoryRolledBack = false;
      if (publishTogether) {
        directoryRolledBack = this.recoveryEntryKind(backupDir) === 'missing';
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      } else if (sideEffectRolledBack) {
        directoryRolledBack = true;
        await fs.promises.rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
        await this.renameManagedDir(backupDir, sourceDir, 'update receipt rollback', manifest.id).catch((rollbackErr) => {
          directoryRolledBack = false;
          (this.options.log?.error ?? this.options.log?.warn)?.call(
            this.options.log,
            'ghost update rollback failed after receipt write failure',
            {
              id: manifest.id,
              backupDir,
              error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            },
          );
        });
      } else {
        (this.options.log?.error ?? this.options.log?.warn)?.call(
          this.options.log,
          'ghost update left package swap for startup recovery after side-effect rollback failure',
          { id: manifest.id, backupDir },
        );
      }
      const rolledBack = sideEffectRolledBack && directoryRolledBack;
      if (rolledBack) {
        await clearUpdateQuarantineAfterRollback();
      }
      return {
        rejection: {
          code: 'io',
          reason: err instanceof Error ? err.message : String(err),
          ...(rolledBack ? {} : { rollbackFailed: true }),
        },
      };
    }
    try {
      if (opts.marketRouteChange) this.settleMarketReplacement(relId, opts.marketRouteChange, receipt, opts.assertMutationCurrent);
      if (archiveId !== undefined && (this.archiveHandlers || this.options.onCommittedSourceArchive)) {
        await this.settleSourceArchive(archiveId, opts.assertMutationCurrent);
      }
      if (previousRelId) await this.receiptStore.remove(previousRelId);
      await this.receiptStore.clearPendingMutation(relId);
      this.untrustedApprovals.delete(this.isolationKey(relId));
      this.untrustedApprovals.delete(this.isolationKey(sourceRelId));
    } catch {
    }
    try {
      packageCommitPreparation?.commit();
    } catch (err) {
      this.options.log?.warn('ghost update side-effect commit notification failed', {
        id: manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {});

    const ghost: InstalledGhost = {
      manifest,
      ...this.readNavIcon(finalDir, manifest),
      dir: finalDir,
      enabled,
      approval: { state: 'approved', revision: receipt.revision },
      trust,
      ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
      ...this.persistedNamespaceFields(opts, approvalResult.state === 'approved' ? approvalResult.receipt : null),
    };
    opts?.onPackagePlaced?.();
    this.options.log?.info('ghost updated', { id: manifest.id, version: manifest.version });
    const projected = this.projectCommittedMutationResult(ghost);
    if (opts?.notify !== false) this.options.onChanged?.(projected.list);
    return { ghost: projected.ghost };
  }

  private bundledInstallRelId(id: string, installedRelId?: string): string {
    const rootRelId = pluginNewInstallRelId(createPluginLogicalIdentity(null, id));
    if (!isValidGhostId(id) || (installedRelId !== undefined && installedRelId !== id && installedRelId !== rootRelId)) {
      throw new Error('builtin target must be the matching legacy or root installation');
    }
    return installedRelId ?? (this.isRealDirChildRel(id) ? id
      : this.isRealDirChildRel(rootRelId) ? rootRelId : id);
  }

  private async publishTrustedBundledSeedUnlocked(
    id: string,
    sourceDirInput: string,
    options: {
      disabled: boolean;
      assertCurrent?: () => void;
      installedRelId?: string;
      trust?: typeof CINDY_OFFICIAL_GHOST_TRUST;
    },
  ): Promise<void> {
    if (
      !isValidGhostId(id) ||
      this.options.isTrustedBundledId?.(id) !== true ||
      this.options.isTrustedBundledSource?.(id, sourceDirInput) !== true
    ) {
      throw new Error('builtin seed publish source is not trusted');
    }
    const sourceDir = path.resolve(sourceDirInput);
    if (classifyGhostDirEntrySync(sourceDir) !== 'directory') {
      throw new Error('builtin seed publish source is not a real directory');
    }
    const packageSha256 = await hashApprovedDirectory(sourceDir);
    const root = this.contentRootDir();
    const relId = this.bundledInstallRelId(id, options.installedRelId);
    const storagePart = pluginInstallStoragePart(relId);
    const finalDir = this.contentPath(relId);
    const rand = crypto.randomBytes(4).toString('hex');
    const stagingDir = path.join(root, `.cindy-installing-${storagePart}-${rand}`);
    const backupDir = path.join(root, `.cindy-updating-${storagePart}-${rand}`);
    let finalKind: GhostDirEntryKind | 'missing';
    try {
      finalKind = classifyGhostDirEntrySync(finalDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      finalKind = 'missing';
    }
    if (finalKind !== 'missing' && finalKind !== 'directory') {
      throw new Error('builtin installed path is not a real directory');
    }

    try {
      await copyBundledSeedDirectory(sourceDir, stagingDir);
      if (options.disabled) {
        await fs.promises.writeFile(path.join(stagingDir, DISABLED_MARKER_FILE), '');
      }
      if (options.trust) {
        await fs.promises.writeFile(
          path.join(stagingDir, TRUST_METADATA_FILE),
          `${JSON.stringify(options.trust, null, 2)}\n`,
        );
      }
      if (finalKind === 'missing') {
        options.assertCurrent?.();
        await this.receiptStore.writePendingMutation(relId, { kind: 'install', packageSha256 });
        this.untrustedApprovals.add(this.isolationKey(relId));
        await this.renameManagedDir(stagingDir, finalDir, 'seed install placement', id, options.assertCurrent);
        return;
      }

      options.assertCurrent?.();
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        phase: 'prepared',
      });
      this.untrustedApprovals.add(this.isolationKey(relId));
      await this.renameManagedDir(finalDir, backupDir, 'seed update backup', id, options.assertCurrent);
      options.assertCurrent?.();
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        phase: 'backed-up',
      });
      await this.renameManagedDir(stagingDir, finalDir, 'seed update placement', id, options.assertCurrent);
      options.assertCurrent?.();
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        phase: 'published',
      });
    } catch (error) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      const backupKind = await classifyGhostDirEntry(backupDir).catch((entryError) => {
        if ((entryError as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw entryError;
      });
      const publishedKind = await classifyGhostDirEntry(finalDir).catch((entryError) => {
        if ((entryError as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw entryError;
      });
      if (backupKind === 'directory' && publishedKind === null) {
        try {
          await this.renameManagedDir(backupDir, finalDir, 'seed update rollback', id);
          await this.receiptStore.clearPendingMutation(relId);
          this.untrustedApprovals.delete(this.isolationKey(relId));
        } catch {
        }
      } else if (backupKind === null && publishedKind === null) {
        try {
          await this.receiptStore.clearPendingMutation(relId);
          this.untrustedApprovals.delete(this.isolationKey(relId));
        } catch {
        }
      }
      throw error;
    }
  }

  async approveTrustedBundledInstall(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string; beforeChange?: () => Promise<void>; assertCurrent?: () => void },
  ): Promise<boolean> {
    return this.runExclusiveMutation((mutation) =>
      mutation.approveTrustedBundledInstall(manifest, markerEnabled, options),
    );
  }

  private async approveTrustedBundledInstallUnlocked(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string; beforeChange?: () => Promise<void>; assertCurrent?: () => void },
  ): Promise<boolean> {
    if (this.options.isTrustedBundledId?.(manifest.id) !== true) {
      throw new Error(
        `approveTrustedBundledInstall 只服务随包种子插件:${manifest.id} 不在种子清单里`,
      );
    }
    const relId = this.bundledInstallRelId(manifest.id, options?.installedRelId);
    const dir = this.contentPath(relId);
    if (!options || typeof options.sourceDir !== 'string' || options.sourceDir.trim() === '') {
      throw new Error('approveTrustedBundledInstall requires a verified bundled source directory');
    }
    const sourceDir = path.resolve(options.sourceDir);
    if (sourceDir === path.resolve(dir)) {
      throw new Error('approveTrustedBundledInstall refuses the mutable installed directory');
    }
    if (this.options.isTrustedBundledSource?.(manifest.id, sourceDir) !== true) {
      throw new Error('approveTrustedBundledInstall source is outside the trusted seed roster');
    }
    if (classifyGhostDirEntrySync(sourceDir) !== 'directory') {
      throw new Error('approveTrustedBundledInstall source is not a real directory');
    }
    const sourceManifestPath = resolveGhostContentPathSync(sourceDir, GHOST_MANIFEST_FILE, {
      expect: 'file',
      label: 'bundled manifest',
    });
    const sourceManifestRaw = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8')) as unknown;
    const sourceManifest = validateGhostManifest(sourceManifestRaw);
    const expectedManifest = validateNormalizedGhostManifest(manifest);
    if (
      !sourceManifest.ok ||
      !expectedManifest.ok ||
      !isDeepStrictEqual(sourceManifest.manifest, expectedManifest.manifest)
    ) {
      throw new Error('approveTrustedBundledInstall source manifest does not match approval');
    }
    const approvedManifest = expectedManifest.manifest;
    const transportError = ghostDeclaredNetworkTransportRejection(approvedManifest);
    if (transportError) throw Object.assign(new Error(transportError), { code: 'NETWORK_INSECURE_ORIGIN' });
    const localeResources = this.readApprovedLocaleResources(sourceDir, approvedManifest);
    const iconDataUrl = await compactIconDataUrlForRemote(
      this.readInstalledIconDataUrl(sourceDir, approvedManifest) ?? undefined,
    );
    const packageSha256 = await hashApprovedDirectory(sourceDir);
    const skillContentSha256 = await hashApprovedSkillContent(approvedManifest, sourceDir);
    const pendingPublish = this.receiptStore.readPendingMutationSync(relId);
    if (pendingPublish.state === 'invalid' || pendingPublish.state === 'unreadable') {
      throw new Error(`builtin seed publish journal is ${pendingPublish.state}`);
    }
    if (pendingPublish.state === 'valid' && pendingPublish.mutation.kind === 'uninstall') {
      throw new Error('builtin seed publish journal conflicts with uninstall');
    }
    if (
      pendingPublish.state === 'valid' &&
      (pendingPublish.mutation.kind === 'install' || pendingPublish.mutation.kind === 'update') &&
      pendingPublish.mutation.packageSha256 !== packageSha256
    ) {
      throw new Error('builtin seed publish journal does not match immutable source');
    }
    const trust = CINDY_OFFICIAL_GHOST_TRUST;
    const current = this.readApproval(relId);
    const persisted =
      current.state === 'approved' ? current : this.receiptStore.read(relId);
    const priorEnabled = persisted.state === 'approved' ? persisted.receipt.enabled : undefined;
    const enabled = priorEnabled === undefined ? markerEnabled : markerEnabled && priorEnabled;
    if (enabled !== markerEnabled) {
      try {
        this.writeDisabledMarkerSync(dir);
      } catch (err) {
        this.options.log?.warn('ghost disabled mirror rewrite failed', {
          id: approvedManifest.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (
      current.state === 'approved' &&
      isDeepStrictEqual(current.receipt.manifest, approvedManifest) &&
      isDeepStrictEqual(current.receipt.localeResources, localeResources) &&
      isDeepStrictEqual(current.receipt.trust, trust) &&
      isDeepStrictEqual(current.receipt.skillContentSha256, skillContentSha256) &&
      current.receipt.packageSha256 === packageSha256 &&
      current.receipt.iconDataUrl === iconDataUrl
    ) {
      const snapshotHealthy =
        (approvedManifest.skill?.items.length ?? 0) === 0 ||
        (await this.receiptStore.skillSnapshotMatchesReceipt(
          current.receipt,
          this.receiptStore.skillSnapshotRoot(relId, current.receipt.revision),
        ));
      if (!snapshotHealthy || current.receipt.enabled !== enabled) {
        await options.beforeChange?.();
        await this.receiptStore.write(
          { ...current.receipt, enabled },
          { skillSourceDir: sourceDir, relId, assertCurrent: options.assertCurrent },
        );
        await this.finishTrustedBundledPublish(relId, pendingPublish);
        this.untrustedApprovals.delete(this.isolationKey(relId));
        return true;
      }
      await this.finishTrustedBundledPublish(relId, pendingPublish);
      this.untrustedApprovals.delete(this.isolationKey(relId));
      return false;
    }
    await options.beforeChange?.();
    await this.receiptStore.write(
      createGhostInstallReceipt({
        manifest: approvedManifest,
        localeResources,
        enabled,
        trust,
        skillContentSha256,
        packageSha256,
        ...(current.state === 'approved' && current.receipt.uiCapabilityApproved === true && pluginHasToolUi(approvedManifest) ? { uiCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.taskCapabilityApproved === true &&
          approvedManifest.agent?.tasks === true ? { taskCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.targetCapabilityApproved === true &&
          approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true ? { targetCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.delegationCapabilityApproved === true &&
          approvedManifest.agent?.tasks === true && approvedManifest.agent.targets === true && approvedManifest.agent.delegation === true ? { delegationCapabilityApproved: true as const } : {}),
        approvedControlPoints: approvedManifest.subscribe?.hooks?.filter(point => !isGhostRuntimeControlPoint(point)) ?? [],
        approvedAutoTools: declaredAutoApproveTools(approvedManifest),
        approvedCindyModelActions: current.state === 'approved' ? current.receipt.approvedCindyModelActions : undefined,
        approvedHarnesses: declaredGhostHarnesses(approvedManifest).map((harness) => harness.id),
        approvedComposerPet: current.state === 'approved' ? current.receipt.approvedComposerPet : undefined,
        approvedMessageActions: current.state === 'approved' ? current.receipt.approvedMessageActions : undefined,
        approvedFileOpenerExtensions: approvedManifest.fileOpener?.extensions,
        approvedSelfUpdate: current.state === 'approved' ? current.receipt.approvedSelfUpdate : undefined,
        ...(current.state === 'approved' && current.receipt.observeCapabilityApproved === true &&
          approvedManifest.agent?.observe === true ? { observeCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.companionsCapabilityApproved === true &&
          approvedManifest.agent?.companions === true ? { companionsCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.checksCapabilityApproved === true &&
          approvedManifest.agent?.checks === true ? { checksCapabilityApproved: true as const } : {}),
        ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
        namespace: null,
      }),
      { skillSourceDir: sourceDir, relId, assertCurrent: options.assertCurrent },
    );
    await this.finishTrustedBundledPublish(relId, pendingPublish);
    this.untrustedApprovals.delete(this.isolationKey(relId));
    return true;
  }

  private async finishTrustedBundledPublish(
    id: string,
    pending: ReturnType<GhostInstallReceiptStore['readPendingMutationSync']>,
  ): Promise<void> {
    if (pending.state === 'missing') return;
    if (pending.state !== 'valid' || pending.mutation.kind === 'uninstall') {
      throw new Error('builtin seed publish journal cannot be committed');
    }
    await this.receiptStore.clearPendingMutation(id);
    if (pending.mutation.kind === 'update') {
      await fs.promises
        .rm(path.join(this.contentRootDir(), pending.mutation.backupDirName), {
          recursive: true,
          force: true,
        })
        .catch(() => undefined);
    }
  }

  async removeInstallApproval(id: string): Promise<boolean> {
    return this.runExclusiveMutation((mutation) => mutation.removeInstallApproval(id));
  }

  private async removeInstallApprovalUnlocked(
    id: string,
    expectedApproval?: string,
    fingerprint?: string,
    expectedSameRunLegacyFingerprint?: string,
  ): Promise<boolean> {
    try {
      await this.receiptStore.remove(id, expectedApproval, fingerprint, expectedSameRunLegacyFingerprint);
      this.untrustedApprovals.delete(this.isolationKey(id));
      return true;
    } catch (err) {
      this.untrustedApprovals.add(this.isolationKey(id));
      const log = this.options.log;
      (log?.error ?? log?.warn)?.call(
        log,
        'ghost approval could not be removed; kept untrusted in-process',
        { id, error: err instanceof Error ? err.message : String(err) },
      );
      return false;
    }
  }

  private readApprovedLocaleResources(
    dir: string,
    manifest: GhostManifest,
  ): Record<string, GhostManifestLocaleResource> {
    const resources: Record<string, GhostManifestLocaleResource> = {};
    const realDir = fs.realpathSync(dir);
    for (const localePath of Object.values(manifest.locales ?? {})) {
      if (!localePath) continue;
      const absPath = resolveGhostContentPathSync(dir, localePath, {
        expect: 'file',
        label: 'bundled locale',
      });
      const bytes = readBoundedFileNoFollowSync(absPath, GHOST_LOCALE_MAX_BYTES, {
        containWithin: realDir,
      });
      if (bytes === null) throw new Error(`bundled locale missing or oversized: ${localePath}`);
      const raw = JSON.parse(bytes.toString('utf8')) as unknown;
      const validated = validateGhostManifestLocaleResource(raw, manifest);
      if (!validated.ok) throw new Error(`bundled locale invalid: ${localePath}`);
      resources[localePath] = validated.resource;
    }
    return resources;
  }

  private async extractToStaging(
    allEntries: JSZip.JSZipObject[],
    prefix: string,
    stagingDir: string,
    opts: {
      disabled: boolean;
      maxUncompressedBytes: number;
      trust: GhostTrustInfo;
    },
  ): Promise<void> {
    await fs.promises.mkdir(stagingDir, { recursive: true });
    let totalBytes = 0;
    for (const entry of allEntries) {
      const relName = entry.name.slice(prefix.length);
      if (relName.length === 0) continue;
      const dest = safeJoin(stagingDir, relName);
      if (!dest) throw new InstallExtractError(`压缩包内有非法路径:${entry.name}`);
      if (entry.dir) {
        await fs.promises.mkdir(dest, { recursive: true });
        continue;
      }
      const data = await entry.async('nodebuffer');
      totalBytes += data.byteLength;
      if (totalBytes > opts.maxUncompressedBytes) {
        throw new InstallExtractError(`解压后总大小超过上限(${opts.maxUncompressedBytes} 字节)`);
      }
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, data);
      const mode = installedFileModeFromZip(entry.unixPermissions);
      if (mode !== null) await fs.promises.chmod(dest, mode);
    }
    if (opts.disabled) {
      await fs.promises.writeFile(path.join(stagingDir, DISABLED_MARKER_FILE), '');
    }
    await fs.promises.writeFile(
      path.join(stagingDir, TRUST_METADATA_FILE),
      `${JSON.stringify(
        {
          ...opts.trust,
        },
        null,
        2,
      )}\n`,
    );
  }

  async uninstall(id: string, options: GhostUninstallOptions = {}) {
    return this.runExclusiveMutation(() => this.uninstallUnlocked(id, options));
  }


  private forgetPendingNamespaceMigration(relId: string): void {
    this.instanceRegistryService.release(relId);
  }

  private prepareInterruptedUninstall(relId: string, marker: GhostPendingUninstall): string | undefined {
    if (marker.builtinTombstone) {
      if (!this.options.recordBuiltinTombstone) throw new Error('builtin uninstall recovery has no tombstone writer');
      this.options.recordBuiltinTombstone(parsePluginInstallRelId(relId)!.ghostId);
    }
    return marker.privateStateStoragePart ??
      (this.options.onUninstallSourceState ? this.storageKeyForContent(relId) : undefined);
  }

  private completeInterruptedUninstall(relId: string): void {
    this.forgetPendingNamespaceMigration(relId);
    this.receiptStore.clearPendingMutationSync(relId);
    this.contendedUninstalls.delete(this.isolationKey(relId));
    this.untrustedApprovals.delete(this.isolationKey(relId));
  }

  startupUninstallRejection(relId: string): InstallRejection | undefined {
    if (!isValidPluginInstallRelId(relId)) return;
    const pending = this.receiptStore.readPendingMutationSync(relId);
    if (pending.state === 'valid' && pending.mutation.kind === 'uninstall' && this.isRealDirChildRel(relId)) {
      return STARTUP_UNINSTALL_CLEANUP_PENDING;
    }
  }

  private async recoverUninstallBeforeInstall(relId: string, marker: GhostPendingUninstall): Promise<boolean> {
    const owner = this.approvalNamespaceKey();
    const journal = JSON.stringify({ state: 'valid', mutation: marker });
    const finalDir = path.join(this.contentRootDir(), ...relId.split('/'));
    const assertPackageAbsent = () => {
      if (this.recoveryEntryKind(finalDir) !== 'missing') {
        throw new Error('uninstall recovery target is still present');
      }
    };
    const assertCurrent = () => {
      if (this.currentOwnerContextKey() !== owner ||
          JSON.stringify(this.receiptStore.readPendingMutationSync(relId)) !== journal) {
        throw new Error('uninstall recovery transaction superseded');
      }
      assertPackageAbsent();
    };
    try {
      assertCurrent();
      const current = this.receiptStore.readForRecovery(relId, undefined, true);
      if (!matchesUninstallApproval(current, marker.approval, marker.approvalFingerprint)) return false;
      this.untrustedApprovals.add(this.isolationKey(relId));
      const fromPart = this.prepareInterruptedUninstall(relId, marker);
      assertCurrent();
      if (current.state !== 'missing') await this.receiptStore.remove(relId, marker.approval, marker.approvalFingerprint);
      assertCurrent();
      if (this.receiptStore.readForRecovery(relId).state !== 'missing') return false;
      if (fromPart !== undefined && !await this.cleanupUninstallSourceState(relId, fromPart, assertPackageAbsent)) {
        return false;
      }
      assertCurrent();
      if (this.receiptStore.readForRecovery(relId).state !== 'missing') return false;
      if (marker.trashId) {
        const trashDir = uninstallTrashPath(finalDir, marker.trashId);
        if (this.recoveryEntryKind(trashDir) === 'directory') fs.rmSync(trashDir, { recursive: true, force: true });
      }
      this.completeInterruptedUninstall(relId);
      return true;
    } catch (error) {
      this.options.log?.warn('ghost uninstall recovery before reinstall did not finish; journal retained', {
        id: relId, code: ghostUninstallStorageErrorCode(error),
      });
      return false;
    }
  }

  private async cleanupUninstallSourceState(
    relId: string,
    fromPart: string,
    assertRecoveryTarget?: () => void,
  ): Promise<boolean> {
    const owner = this.currentOwnerContextKey();
    const pending = this.receiptStore.readPendingMutationSync(relId);
    const approval = this.receiptStore.readForRecovery(relId);
    if (pending.state !== 'valid' || pending.mutation.kind !== 'uninstall') throw new Error('uninstall journal changed');
    const cleanup = this.options.onUninstallSourceState;
    if (!cleanup) throw new Error('Plugin uninstall cleanup is unavailable');
    const journal = JSON.stringify(pending);
    const approvalSnapshot = JSON.stringify(approval);
    const assertCurrent = () => {
      if (this.currentOwnerContextKey() !== owner ||
          JSON.stringify(this.receiptStore.readPendingMutationSync(relId)) !== journal ||
          JSON.stringify(this.receiptStore.readForRecovery(relId)) !== approvalSnapshot) {
        throw new Error('uninstall recovery transaction superseded');
      }
      assertRecoveryTarget?.();
    };
    assertCurrent();
    const result = await cleanup(fromPart, { cleanupPrivateState: pending.mutation.privateStateStoragePart !== undefined, assertCurrent });
    assertCurrent();
    return result !== false;
  }

  private async uninstallUnlocked(
    id: string,
    options: GhostUninstallOptions = {},
  ): Promise<UninstallResult> {
    const identity = parsePluginInstallRelId(id);
    if (!identity) {
      return { rejection: { code: 'invalid-id', reason: '非法意识 id' } };
    }
    const confirmed = options.confirmedPackage;
    const relId = confirmed ? id : this.resolvePhysicalRelId(id) ?? pluginInstallRelId(identity);
    const owner = this.currentOwnerContextKey();
    return this.withInstallApprovalLock(relId, async () => {
      if (this.currentOwnerContextKey() !== owner) {
        return { rejection: { code: 'approval-required', reason: 'The confirmed plugin installation changed' } };
      }
      return this.uninstallWithApprovalLock(relId, identity, options);
    });
  }

  private async uninstallWithApprovalLock(
    relId: string, identity: PluginLogicalIdentity, options: GhostUninstallOptions,
  ): Promise<UninstallResult> {
    const confirmed = options.confirmedPackage;
    const dir = this.contentPath(relId);
    const pending = this.receiptStore.readPendingMutationSync(relId);
    const existingUninstall = pending.state === 'valid' && pending.mutation.kind === 'uninstall'
      ? pending.mutation : null;
    if (pending.state !== 'missing' && (!existingUninstall || confirmed || existingUninstall.trashId)) {
      this.untrustedApprovals.add(this.isolationKey(relId));
      return { rejection: { code: 'io', reason: '意识正在恢复，请稍后重试' } };
    }
    if (!this.isRealDirChildRel(relId)) {
      return { rejection: { code: 'not-installed', reason: `意识 ${identity.ghostId} 未装入` } };
    }
    const builtinTombstone = existingUninstall ? existingUninstall.builtinTombstone === true :
      options.recordBuiltinTombstone !== false && identity.namespace === null &&
      this.options.isTrustedBundledId?.(identity.ghostId) === true;
    const cleanupPrivateState = options.cleanupPrivateState === true || existingUninstall?.privateStateStoragePart !== undefined;
    if (cleanupPrivateState && !this.options.onUninstallSourceState) {
      return { rejection: { code: 'io', reason: 'Plugin uninstall cleanup is unavailable' } };
    }
    const fromPart = existingUninstall?.privateStateStoragePart ??
      (this.options.onUninstallSourceState ? this.storageKeyForContent(relId) : '');
    options.assertCurrent?.();
    const previouslyQuarantined = this.untrustedApprovals.has(this.isolationKey(relId));
    const changed = { rejection: { code: 'approval-required' as const, reason: 'The confirmed plugin installation changed' } };
    const observed = this.receiptStore.readForRecovery(relId, undefined, true);
    if (observed.state === 'unreadable' || (existingUninstall && existingUninstall.approval === undefined)) return changed;
    const approval = existingUninstall?.approval ?? confirmed?.approval ??
      (observed.state === 'missing' ? 'legacy-unapproved' : approvalTokenFor(observed));
    const fingerprint = existingUninstall ? existingUninstall.approvalFingerprint : confirmed ? confirmed.fingerprint :
      observed.state === 'invalid' ? observed.fingerprint : undefined;
    if (approval === 'invalid' && fingerprint === undefined) return changed;
    const sameRunLegacyFingerprint = !existingUninstall && observed.state === 'invalid'
      ? observed.legacyFingerprint : undefined;
    const allowMissingReceipt = Boolean(existingUninstall) || approval === 'legacy-unapproved';
    const currentMatches = () => {
      const current = this.receiptStore.readForRecovery(relId, undefined, true);
      if (!matchesUninstallApproval(current, approval, fingerprint, allowMissingReceipt)) return false;
      if (sameRunLegacyFingerprint !== undefined && current.state === 'invalid' &&
          current.legacyFingerprint !== sameRunLegacyFingerprint) return false;
      return true;
    };
    if (!matchesUninstallApproval(observed, approval, fingerprint, allowMissingReceipt)) return changed;
    const trashId = confirmed && crypto.randomUUID();
    const trashDir = trashId && uninstallTrashPath(dir, trashId);
    if (!existingUninstall || (cleanupPrivateState && existingUninstall.privateStateStoragePart === undefined)) {
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'uninstall', approval,
        ...(fingerprint !== undefined ? { approvalFingerprint: fingerprint } : {}),
        ...(builtinTombstone ? { builtinTombstone: true } : {}),
        ...(cleanupPrivateState ? { privateStateStoragePart: fromPart } : {}),
        ...(trashId ? { trashId } : {}),
      });
    }
    const abandonClaim = async () => {
      if (!existingUninstall) await this.receiptStore.clearPendingMutation(relId).catch(() => undefined);
    };
    try {
      confirmed?.assertCurrent();
    } catch {
      await abandonClaim();
      return changed;
    }
    if (!this.isRealDirChildRel(relId) || !currentMatches()) {
      await abandonClaim();
      return changed;
    }
    if (trashDir) {
      try {
        fs.renameSync(dir, trashDir);
      } catch (error) {
        if (!existingUninstall) await this.receiptStore.clearPendingMutation(relId).catch(() => undefined);
        return { rejection: { code: 'io', reason: error instanceof Error ? error.message : String(error) } };
      }
    }
    this.untrustedApprovals.add(this.isolationKey(relId));
    if (builtinTombstone) {
      try {
        if (!this.options.recordBuiltinTombstone) {
          throw new Error('builtin uninstall has no tombstone writer');
        }
        this.options.recordBuiltinTombstone(identity.ghostId);
      } catch (err) {
        if (trashDir) {
          this.options.log?.warn('detached plugin uninstall left journal for builtin tombstone', { id: relId });
          return { ok: true };
        }
        if (!existingUninstall) {
          const journalCleared = await this.receiptStore
            .clearPendingMutation(relId)
            .then(() => true)
            .catch(() => false);
          if (journalCleared && !previouslyQuarantined) this.untrustedApprovals.delete(this.isolationKey(relId));
        }
        return {
          rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    const approvalRemoved = existingUninstall && observed.state === 'missing'
      ? true : await this.removeInstallApprovalUnlocked(relId, approval, fingerprint, sameRunLegacyFingerprint);
    if (!approvalRemoved && (approval === 'invalid' || !currentMatches())) {
      if (!trashDir) return { rejection: { code: 'io', reason: 'Plugin approval cleanup did not finish' } };
      if (options.notify !== false) this.notifyRosterChanged();
      return { ok: true };
    }
    if (this.options.onUninstallSourceState) this.untrustedApprovals.add(this.isolationKey(relId));
    const replacementPresent = () => Boolean(trashDir) && this.recoveryEntryKind(dir) !== 'missing';
    let cleanupComplete = true;
    try {
      if (this.options.onUninstallSourceState) cleanupComplete = await this.cleanupUninstallSourceState(relId, fromPart, () => {
        if (replacementPresent()) throw new Error('plugin installation replaced during uninstall cleanup');
      });
    } catch (err) {
      if (!trashDir) return { rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) } };
      cleanupComplete = false;
    }
    try {
      await fs.promises.rm(trashDir || dir, { recursive: true, force: true });
    } catch (err) {
      if (!trashDir) return { rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) } };
      this.options.log?.warn('detached plugin uninstall left journal for package cleanup', { id: relId });
      return { ok: true };
    }
    if (replacementPresent()) {
      try {
        const pending = this.receiptStore.readPendingMutationSync(relId);
        if (pending.state === 'valid' && pending.mutation.kind === 'uninstall' && pending.mutation.trashId === trashId) {
          this.receiptStore.clearPendingMutationSync(relId);
        }
        this.untrustedApprovals.delete(this.isolationKey(relId));
      } catch (error) {
        this.options.log?.warn('detached plugin uninstall journal cleanup failed', { id: relId, code: ghostUninstallStorageErrorCode(error) });
      }
    } else if (!cleanupComplete) {
      this.options.log?.warn('ghost uninstall left journal for private state cleanup', { id: relId });
    } else if (approvalRemoved) {
      try {
        this.forgetPendingNamespaceMigration(relId);
        await this.receiptStore.clearPendingMutation(relId);
        this.untrustedApprovals.delete(this.isolationKey(relId));
      } catch (error) {
        this.untrustedApprovals.add(this.isolationKey(relId));
        this.options.log?.warn('ghost uninstall left journal for namespace cleanup', {
          id: relId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      this.options.log?.warn('ghost uninstall left journal for approval cleanup', { id: relId });
    }
    this.options.log?.info('ghost uninstalled', { id: relId });
    if (options.notify !== false) this.notifyRosterChanged();
    return { ok: true };
  }
}

class InstallExtractError extends Error {}

function approvalTokenFor(result: GhostInstallReceiptReadResult): string {
  return result.state === 'approved'
    ? ghostInstallApprovalToken({
        state: 'approved',
        revision: result.receipt.revision,
      })
    : ghostInstallApprovalToken({ state: result.state });
}

async function readZipEntryBufferWithLimit(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  await consumeZipEntry(entry, (chunk, stream) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      stream.destroy();
      throw new InstallExtractError(`${label} 超过上限(${maxBytes} 字节)`);
    }
    chunks.push(chunk);
  });
  return Buffer.concat(chunks, total);
}

async function assertZipUncompressedLimit(
  entries: JSZip.JSZipObject[],
  maxBytes: number,
): Promise<void> {
  let total = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    await consumeZipEntry(entry, (chunk, stream) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        throw new InstallExtractError(`解压后总大小超过上限(${maxBytes} 字节)`);
      }
    });
  }
}

async function consumeZipEntry(
  entry: JSZip.JSZipObject,
  onChunk: (chunk: Buffer, stream: NodeJS.ReadableStream & { destroy(): void }) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const stream = entry.nodeStream() as NodeJS.ReadableStream & { destroy(): void };
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    stream.on('data', (value) => {
      if (settled) return;
      try {
        onChunk(Buffer.isBuffer(value) ? value : Buffer.from(value), stream);
      } catch (err) {
        fail(err);
      }
    });
    stream.on('error', fail);
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
  });
}

function buildIconDataUrl(iconPath: string, data: Buffer): string | null {
  const mime = ghostIconMimeType(iconPath);
  if (!mime) return null;
  return `data:${mime};base64,${data.toString('base64')}`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

function isTransientBackfillError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code !== 'ENOENT';
}

async function copyBundledSeedDirectory(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    const kind = await classifyGhostDirEntry(source);
    if (kind !== 'directory' && kind !== 'file') {
      throw new Error(`builtin seed rejects non-regular entry: ${entry.name}`);
    }
    if (entry.name.startsWith('.')) continue;
    if (kind === 'directory') await copyBundledSeedDirectory(source, target);
    else await fs.promises.copyFile(source, target);
  }
}

async function hashApprovedDirectory(root: string): Promise<string> {
  const tree = await collectGhostContentFiles(root, {
    dotEntries: 'skip',
    nonRegular: 'throw',
    label: 'bundled Plugin',
  });
  return hashGhostContentFiles(root, tree.files, tree.rootIdentity);
}

function detectSingleTopFolderPrefix(names: string[]): string {
  let top: string | null = null;
  for (const name of names) {
    const normalized = name.replace(/\\/g, '/');
    const slash = normalized.indexOf('/');
    if (slash <= 0) return '';
    const first = normalized.slice(0, slash);
    if (top === null) top = first;
    else if (top !== first) return '';
  }
  return top === null ? '' : `${top}/`;
}

function hasNonCanonicalZipPath(name: string): boolean {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return true;
  const segments = normalized.split('/');
  return segments.some(
    (seg, i) => seg === '.' || seg === '..' || (seg === '' && i !== segments.length - 1),
  );
}

function safeJoin(dest: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(dest, normalized);
  const rel = path.relative(path.resolve(dest), resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}
