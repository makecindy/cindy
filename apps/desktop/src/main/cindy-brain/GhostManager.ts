import { getPluginToolUi, pluginHasToolUi } from '@cindy/plugin-protocol';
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
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { buildCompactIconDataUrl, compactIconDataUrlForRemote } from './ghostIconCompaction.js';
import { checkSkillMdConsistency } from './skillSlot.js';
import {
  adoptContentInstall,
  createPluginInstanceRegistryStore,
  findBlockingInstance,
  findInstanceByContentRelId,
  findReusableInstance,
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
import {
  assertManagedPluginParentSync,
  type ApprovedPluginSkillSnapshot,
  approvedCindyModelActionsField,
  approvedHarnessesField,
  runtimeDefaultOnField,
  approvedFileOpenerExtensionsField,
  createGhostInstallReceipt,
  effectiveInstallOrigin,
  legacyFirstPartyEligibilityAfterUpdate,
  GhostInstallReceiptStore,
  hashApprovedSkillContent,
  isValidGhostSourceStateArchiveId,
  readLegacyInstallTrust,
  type GhostInstallReceipt,
  type GhostInstallReceiptReadResult,
  type GhostPendingMutation,
} from './ghostInstallReceipt.js';
import { parseInstalledGhostManifest } from '../installedGhostManifest.js';
import { validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';
import { pluginDeclaresCapability, type PluginTaskCapability } from './taskCapability.js';
import {
  decodeGhostManualMarkdown,
  ghostManualLogicalPathForEntry,
} from './ghostManualValidation.js';
import { installedFileModeFromZip, isZipSymbolicLinkMode } from './ghostZipPermissions.js';

/** receipt 里批准过、manifest 仍声明为 `approval: "auto"` 的工具。 */
function approvedAutoToolsProjection(receipt: Pick<GhostInstallReceipt, 'approvedAutoTools' | 'manifest'>) {
  const approved = new Set(receipt.approvedAutoTools ?? []);
  const tools = declaredAutoApproveTools(receipt.manifest).filter((tool) => approved.has(tool));
  return tools.length > 0 ? { approvedAutoTools: tools } : {};
}

/** receipt 里批准过、manifest 仍声明、当前 Host 也认识的控制节点。 */
function approvedControlPointsProjection(receipt: Pick<GhostInstallReceipt, 'approvedControlPoints' | 'manifest'>) {
  const approved = new Set(receipt.approvedControlPoints ?? []);
  const points = declaredGhostControlPoints(receipt.manifest).filter((point) => !isGhostRuntimeControlPoint(point) && approved.has(point));
  return points.length > 0 ? { approvedControlPoints: points } : {};
}

/** 普通沙箱插件维持小包上限；随包 Node/CLI 允许更大的预打包产物。 */
export const MAX_BASIC_CINDY_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_NODE_CINDY_FILE_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES;
/** 身份卡本身只应是小 JSON；先限流读取，避免在识别包类型前被单文件撑爆内存。 */
const MAX_GHOST_MANIFEST_BYTES = GHOST_MANIFEST_MAX_BYTES;

async function readRegularFileStableWithLimit(
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  // 顶层 .cindy 路径允许是用户选择的 symlink；确认前后由整包 sha256 对账，
  // 单次读取则始终绑定同一个已打开句柄，避免 stat/read 的二次解析窗口。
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
/** 解压后总大小/条目数上限；Node 包允许携带已打包 CLI，但仍有硬闸。 */
export const MAX_BASIC_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_NODE_UNCOMPRESSED_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES;
export const MAX_BASIC_ZIP_ENTRIES = 256;
export const MAX_NODE_ZIP_ENTRIES = PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES;
/** 停用标记文件名(安装目录内;存在即停用)。 */
const DISABLED_MARKER_FILE = '.disabled';
/** 安装时由主机写入的信任快照与权限 receipt；作者包不能提供。 */
export const TRUST_METADATA_FILE = '.cindy-trust.json';

function isZipSymbolicLink(entry: JSZip.JSZipObject): boolean {
  return isZipSymbolicLinkMode(entry.unixPermissions);
}

function relIdFromUpdatingBackupName(name: string): string | null {
  const match = /^\.cindy-updating-(.+)-[0-9a-f]{8}$/.exec(name);
  if (!match) return null;
  return pluginInstanceInstallRelId(match[1]);
}

/** 只有宿主安装/播种路径可以写入的 Cindy 官方身份。 */
export const CINDY_OFFICIAL_GHOST_TRUST: GhostTrustInfo = Object.freeze({
  level: 'cindy-official',
  publisherSigned: true,
  publisherVerified: true,
  reviewed: true,
  publisherName: 'Cindy Plugin Market',
});

export type GhostHostTrustOverride = 'cindy-official';

/**
 * 判断一个已投影的 trust 是否确实来自完整官方 receipt。
 *
 * 这是 gh-cli 凭证路径的共同安全谓词：不能只看 level，否则残缺或被篡改
 * 的 `.cindy-trust.json` 可能被误当成官方插件。其它 trust level 仍保留其
 * 原有兼容字段语义；只有官方 level 要求这组不可缺省的完整字段。
 */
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

/** Shared gh-cli eligibility for plugin networking and host connection recovery. */
export function canUseGithubHostCredentials(
  ghost: Pick<InstalledGhost, 'manifest' | 'namespaceState' | 'approval'>,
): boolean {
  return ghost.approval?.state === 'approved' &&
    ghost.namespaceState !== 'pending' &&
    ghost.namespaceState !== 'unconfirmed' &&
    ghost.manifest.network?.secrets?.some(secret => secret.source === 'gh-cli') === true;
}

/** Shared glab-cli eligibility for plugin connection networking and /connections listing. */
export function canUseGitlabHostCredentials(
  ghost: Pick<InstalledGhost, 'manifest' | 'namespaceState' | 'approval'>,
): boolean {
  return ghost.approval?.state === 'approved' &&
    ghost.namespaceState !== 'pending' &&
    ghost.namespaceState !== 'unconfirmed' &&
    ghost.manifest.network?.connections?.some(conn => conn.source === 'glab-cli') === true;
}

/** 完整校验官方 Host receipt；只看 level 会把损坏 receipt 误当成已回填。 */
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

/** 注入式日志接口 —— manager 不直接依赖 main/logger,单测零 electron。 */
export interface GhostManagerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  /** 可选:仅用于"本该收敛却失败"的状态(如撤销批准失败后转进程内隔离)。 */
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface ApprovedGhostInstallEvidence {
  simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
  /** Immutable package hash when the approval came from a modern install/update. */
  packageSha256: string | null;
  /** Unlocalized manifest frozen in the Host approval receipt. */
  approvedManifest: GhostManifest;
  /** True only when the completed one-time migration explicitly recorded this id. */
  legacyMigrated: boolean;
}

/**
 * Single-pass live authorization facts for MCP App / Host UI views.
 * Directly satisfies InstalledGhost's authorization fields plus packageSha256
 * without market-ledger, migration-ledger, bundled-seed or locale projections.
 */
export interface InstalledGhostAppAuth {
  dir: string;
  manifest: GhostManifest;
  enabled: boolean;
  approval: { state: 'approved'; revision: string };
  packageSha256: string | null;
  uiCapabilityApproved?: true;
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

/** Keep canonical metadata intact; only the runtime/consent projection loses invalid UI. */
function withoutToolUi(manifest: GhostManifest): GhostManifest {
  return { ...manifest, mcpApps: { ...(manifest.mcpApps as Record<string, unknown>), ui: undefined } };
}

function cloneParsedGhostPackage(parsed: ParsedGhostPackage): ParsedGhostPackage {
  const { allEntries, ...metadata } = parsed;
  // ZIP objects stay private to the manager. Callers must never mutate the
  // validated metadata retained for another inspect/install of these bytes.
  return { ...structuredClone(metadata), allEntries };
}

/**
 * 单实例身份与批准核验所需的最小实时事实（与 `findInstalledInstance` 同源，
 * 但不做市场账本 / 安装来源 / 本地化 UI 等完整投影）。
 */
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
  /** Read-only source projections. Does not affect running, installation, or publishing ACL. */
  sourcesForInstance?: (record: PluginInstanceRecord, receipt: PluginInstanceReceiptFact | null | undefined) =>
    Pick<InstalledGhost, 'publishingSource' | 'installationSource' | 'defaultSidebarPlacement'>;
  /** One listing's source facts, discarded after the scan; never runtime authorization. */
  prepareListingSources?: () => {
    project: NonNullable<GhostManagerOptions['sourcesForInstance']>;
    isCurrent: () => boolean;
  };
  /** 意识仓库根目录(生产:userData/cindy-brain;测试:os.tmpdir 下临时目录)。 */
  getRootDir: () => string;
  /** Host 批准状态根；必须位于插件安装根之外。 */
  getStateDir?: () => string;
  /**
   * 当前 owner 的稳定代际键。生产接线使用 activeOwnerScopeKey，使同一账号被重新
   * commit 时也能使排队中的旧 mutation 失效；测试可只依赖动态 content/state root。
   */
  getOwnerContextKey?: () => string;
  /** 受管根重检窗口用的时钟；测试注入固定时间，避免断言依赖真实耗时。 */
  now?: () => number;
  /** 装/卸成功后通知(index.ts 用它广播 ghosts:changed 到所有窗口)。 */
  onChanged?: (ghosts: InstalledGhost[]) => void;
  /** 当前宿主语言；插件未提供时由 shared 契约固定回退英文。 */
  getLocale?: () => string;
  /**
   * `approveTrustedBundledInstall` 的 builtin-only 边界:id 是否对应一颗随包种子。
   * 该入口不经用户安装动作就固化验证记录，因此 id 与 source 都必须由
   * 生产接线明确放行。
   */
  isTrustedBundledId?: (id: string) => boolean;
  /** 单次列表扫描的随包种子判断器（避免一次扫描内对 N 个插件重复扫种子目录）。 */
  prepareTrustedBundledIds?: () => (id: string) => boolean;
  /** Historical seed ownership only restricts namespace inference; it never grants approval. */
  wasBuiltinSeeded?: (id: string) => boolean;
  /**
   * tokenBroker 装入闸。缺省拒绝（测试夹具须显式注入）。生产接线问
   * first-party 判据：名称前缀不构成资格。
   */
  isTokenBrokerAuthorized?: (manifest: GhostManifest) => boolean;
  /** Classify a pending pre-namespace install using market/org facts. */
  classifyPendingNamespace?: (
    ghostId: string,
    marketSyncCompleted?: boolean,
  ) => NamespaceClassification;
  /**
   * Facts that may move an unconfirmed instance back to confirmed.
   * Undefined or null means the facts are not ready. This is not a census.
   */
  readUnconfirmedConfirmationEvidence?: (
    record: PluginInstanceRecord,
  ) => InstanceConfirmationEvidence | null | undefined;
  captureLegacyFirstPartyEligibility?: (ghostId: string, approvedPackageSha256: string) => boolean;
  /** True when runtime/OAuth/install work should delay a first-time namespace stamp. */
  isNamespaceMigrationBusy?: (ghostId: string) => boolean;
  /**
   * Market plugin id for this exact instance. A same-name install in another
   * namespace must not be returned.
   */
  marketIdentityForInstance?: (instance: {
    ghostId: string;
    contentRelId: string;
    namespace: string | null;
    packageSha256: string | null;
  }) => { pluginId: string } | null;
  /** Capture ledger facts only for one uninterrupted synchronous registry scan. */
  marketIdentityForScan?: () => NonNullable<GhostManagerOptions['marketIdentityForInstance']>;
  /**
   * Market evidence that a bare-id library left by an organization install
   * removed before the registry existed belongs to this organization plugin.
   */
  canReclaimLegacyBareInstance?: (input: { ghostId: string; namespace: string; pluginId: string }) => boolean;
  canResumePendingResidentOffline?: (ghostId: string) => boolean;
  onResumePendingResidentOffline?: (ghost: InstalledGhost) => void;
  preparePendingResidentForMigration?: (ghostId: string) => Promise<boolean>;
  onPendingResidentMigrationDeferred?: (ghostId: string) => void;
  onPendingResidentMigrationSettled?: (ghostId: string, committed: boolean) => void;
  /** Best-effort side effect after the receipt and registry census commit. */
  onNamespaceCommitted?: (ghostId: string, namespace: string | null) => void;
  beforeNamespaceCommit?: (ghostId: string, namespace: string | null) => void;
  onArchiveSourceState?: (fromPart: string, archivePart: string) => Promise<void>;
  /**
   * Idempotent post-commit cleanup for a committed source-change archive (e.g.
   * clearing stale task-page activity relocated to `archivePart`). Runs before
   * clearing the durable pending-mutation journal and is retried on startup
   * recovery only for confirmed committed archives (never on rollback).
   */
  onCommittedSourceArchive?: (archivePart: string) => Promise<void>;
  /** Clean owner state while the journal isolates the source. Return false to defer
   * non-credential state cleanup without retaining the package. */
  onUninstallSourceState?: (fromPart: string, context: GhostUninstallStateContext) => Promise<boolean | void>;
  /** sourceDir 是否就是该 id 的随包只读种子目录，而非任意本机可变目录。 */
  isTrustedBundledSource?: (id: string, sourceDir: string) => boolean;
  /** Persist the user's builtin-uninstall intent before approval/content removal. */
  recordBuiltinTombstone?: (id: string) => void;
  /** Complete a user-initiated builtin restore before the install journal commits. */
  clearBuiltinTombstone?: (id: string) => void;
  /** Cindy 维护的发布者/审核公钥表；缺省为空，签名仍验完整性但不抬身份等级。 */
  trustRegistry?: GhostTrustRegistry;
  log?: GhostManagerLogger;
  /** Test-only stable snapshot mutation seam; production defaults to the worker. */
  mutateSnapshot?: ConstructorParameters<typeof GhostInstallReceiptStore>[1];
  /**
   * 安装/更新事务里目录整体 rename 的瞬时错误重试策略(#5026)。Windows 上刚解包的目录
   * 在短窗口内会被杀软扫描或目录监视持有句柄,staging→final 的 rename 吃 EPERM/EBUSY/
   * EACCES;缺省仅 win32 启用有界退避重试(其它平台的 EPERM 通常是永久性权限问题)。
   * 只重试 rename 本身,不改事务顺序、安装布局、receipt 与 journal 格式。测试可覆盖。
   */
  renameRetry?: { enabled?: boolean; delaysMs?: readonly number[] };
}

/** Windows 目录句柄竞争的典型瞬时错误码;其它错误码原样上抛,不重试。 */
const TRANSIENT_RENAME_ERROR_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
/**
 * 有界退避:累计约 9.75s。#5026 的对照实验是「等 5s 失败、等 10s 成功」,且失败与包体量
 * 强相关(100MB+ 稳定失败,安全软件扫描窗口随解包体量变长),预算需覆盖到 10s 量级。
 * 等待发生在安装 loading 态、互斥锁内,仍保持有界、只认瞬时码;测试可通过 `renameRetry` 覆盖。
 */
export const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 3000, 3000];
/**
 * 受管根的物理身份(realpath)缓存窗口。每次取用都要 lstat + realpath,而实例核对、路径
 * 拼接、批准 receipt 读取几乎每个动作都会走到这里;一次用户操作足够多次复用,1s 又足以
 * 让目录被搬走/重定向后自行恢复。
 */
const MANAGED_ROOT_RECHECK_MS = 1000;

/** 重试耗尽后附在 io 拒绝原因上的用户提示,否则用户看到的仍是裸 `EPERM`。 */
export const RENAME_RETRY_EXHAUSTED_HINT = '文件可能被安全软件或其它程序占用,请稍后重试';

const STARTUP_UNINSTALL_CLEANUP_PENDING = {
  code: 'uninstall-startup-cleanup-pending',
  reason: '上次卸载尚未完成。Cindy 会在下次启动时继续清理，清理完成后可重新安装',
} as const;

/** install / update 的失败分类 —— IPC 层据此映射错误码。 */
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
      /**
       * 更新失败后连旧版本目录都没能滚回原位(Windows 文件锁/AV 等):此时安装目录
       * 可能是新字节或缺失,调用方**不得**按"旧版本还在"重启运行时。
       */
      rollbackFailed?: boolean;
    };

/**
 * Reversible side effect prepared after the new package directory is in place.
 * Durable writes happen before this object is returned; `commit` only publishes
 * best-effort notifications after the receipt has committed.
 */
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
  /** Runs in the mutation lane just before creating the uninstall journal. */
  assertCurrent?: () => void;
  /** Explicit uninstall discards private plugin data. Seed reconciliation retains it. */
  cleanupPrivateState?: true;
  /**
   * User-initiated removal records a builtin tombstone by default. Host
   * reconciliation may explicitly skip it when removing a currently ineligible
   * seed; that is lifecycle cleanup, not a durable user uninstall decision.
   */
  recordBuiltinTombstone?: boolean;
}

export interface GhostUninstallStateContext {
  readonly cleanupPrivateState: boolean;
  /** Recheck the owner and uninstall target after a wait, before removing state. */
  assertCurrent(): void;
}

type GhostPendingUninstall = Extract<GhostPendingMutation, { kind: 'uninstall' }>;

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
    // Icon data is presentation-only. A broken optional icon must not make an
    // otherwise valid legacy approval ineligible for zero-operation migration.
    return undefined;
  }
}

/**
 * Read the complete legacy approval fact once. Recovery freezes only its digest,
 * then both the pre-rename gate and receipt backfill re-read this same projection.
 */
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
  // Installed legacy manifests may carry the pre-manual top-level metadata
  // field. Keep the compatibility rule identical across discovery and the
  // approval projection freeze; all other manifest validation stays strict.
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
  // The v1 recovery checkpoint already includes the original data URL.
  // Keep that identity stable and compact only when serving remote displays.
  const iconDataUrl = readLegacyIconDataUrlForApproval(dir, realDir, validated.manifest);
  if (iconDataUrl !== undefined) projection.iconDataUrl = iconDataUrl;
  assertStableLegacyApprovalDirectory(dir, dirStats, realDir);
  return { projection, sha256: hashLegacyGhostApprovalProjection(projection) };
}

/**
 * `runExclusiveMutation` 回调内唯一可用的嵌套 mutation capability。
 * capability 在回调结束后立即失效，避免调用者绕过串行 lane 或复用旧 owner 上下文。
 */
export interface GhostExclusiveMutation {
  writeDisabledMarker(id: string): void;
  publishTrustedBundledSeed(
    id: string,
    sourceDir: string,
    options: {
      disabled: boolean;
      installedRelId?: string;
      trust?: typeof CINDY_OFFICIAL_GHOST_TRUST;
    },
  ): Promise<void>;
  approveTrustedBundledInstall(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string },
  ): Promise<boolean>;
  removeInstallApproval(id: string): Promise<boolean>;
  uninstall(id: string, options?: GhostUninstallOptions): Promise<UninstallResult>;
}

/**
 * 区分“包本身坏了”和“包使用了更新版 Cindy 才认识的契约”。
 *
 * 这里只识别未来 schemaVersion。v3 未知顶层字段由 manifest 校验器保留但
 * 不解释；v2 未知 slot 则单独保留供兼容诊断，两者都不拒绝整份插件。
 */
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

/**
 * 插件仓库的 main 端管理者:一个插件一个内容目录(rootDir/<id>/)，Host
 * receipt 才是 manifest / trust / enabled / revision 的授权事实。
 *
 * 设计要点:
 * - **目录只证明在装**:list() 实扫内容目录，但可运行的安装验证状态来自
 *   安装根之外的 receipt；旧安装优先自动迁移，无法恢复时保持不可运行并引导重新安装；
 * - **装载先落 staging 再切正式**(对齐 skillhub/installService 的做法):
 *   解压全程发生在 `.cindy-installing-*` 临时目录,校验全过才 rename 到
 *   rootDir/<id>,任何一步失败都不会留下半截安装;
 * - **防 zip 三件套**:条目数 / 解压总量上限防 zip bomb,路径归一化 +
 *   越界检查防 zip-slip(压缩包里的 ../ 路径跳不出 staging);
 * - **卸载防御**:id 先过格式校验(shared/ghost 同一份规则),再确认
 *   目标是 rootDir 的直接子目录,杜绝借 id 删任意路径。
 */
/**
 * The bare key is free when no record holds it. A user-confirmed reattach may
 * also replace an inactive record that never belonged to an organization.
 */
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

export class GhostManager {
  private readonly notificationIndex = new GhostNotificationIndex({
    roots: () => this.managedRootDirs(),
    scan: () => this.listAsync(),
  });
  private readonly receiptStore: GhostInstallReceiptStore;
  private readonly retirements = new FeatureRetirementStore(() => this.receiptStore.rootDir());
  private ownerContextKey: string;
  private mutationTail: Promise<void> = Promise.resolve();
  /** 已完成的互斥变更（安装、更新、卸载、启停、批准等）次数；变更结束、放行下一个之前前进。 */
  private completedMutations = 0;
  /** One small archive, for the inspect → consent → install path only. */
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
  /**
   * 本进程内被判定"批准状态不可信"的插件 id。
   *
   * 用途只有一个:撤销陈旧批准**失败**时的兜底。撤销失败的成因(状态根不可写)与
   * 写批准失败的成因是同一个,所以不能再指望往状态根写任何东西来表达"已失效" ——
   * 内存标记是此时唯一还能用的机制。下次启动重新对账,成功即自愈;仍然失败就仍然
   * 隔离,始终 fail closed。
   */
  private readonly untrustedApprovals = new Set<string>();
  /** Owner namespaces whose mutation journal could not be authoritatively scanned. */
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

  /**
   * 进程内隔离集合的键:以**当前 owner 的状态根**为命名空间。集合是 manager 级
   * 单例、owner 切换不重建 —— 裸用 id 会让 A 账号的隔离污染 B 账号的同 id 插件
   * (B 无辜被投影成 invalid);而切换边界时清空集合又是反方向的 fail open
   * (切回 A 时隔离丢失,盘上陈旧 receipt 复活)。按状态根命名空间两头都对:
   * B 的键不命中,切回 A 键重新命中、隔离持续到自愈。
   */
  private isolationKey(id: string): string {
    return `${this.receiptStore.rootDir()}\u0000${id}`;
  }

  /**
   * 事务目录 rename(staging→final / final→backup / backup→final)。瞬时错误按
   * `options.renameRetry` 有界重试;重试耗尽或非瞬时错误照常抛出,由各调用点的
   * 既有回滚/journal 逻辑处理。不做任何 rm/复制,失败时源目录保持原样。
   *
   * `beforeAttempt` 在**每次**尚未提交的 rename 尝试之前同步执行(含首次):新装发布的
   * 取消/有效性检查必须覆盖退避等待窗口,否则「等待重试期间取消」仍会在下一次尝试
   * 把包发布出去并写成功 receipt。它抛出即视为非瞬时错误、立即上抛,不再重试;一旦
   * rename 成功就不再调用,已提交的发布不会被误报成取消失败。回滚路径不传此钩子。
   */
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
          // 重试耗尽:保留 errno code 供调用点分类,只在 message 上附用户提示。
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

  /**
   * 返回 realpath:state/content root 可以位于 symlinked 祖先之下(重定位的
   * Home/AppData),而 bounded 读取的 containWithin 必须是 realpath 产物,
   * 否则合法文件会被判在根外而把已批准插件当成 invalid。
   *
   * 解析成本是每次一个 lstat + realpath,而每次内容/状态路径取用都会经过这里,所以按
   * 「逻辑根 + owner key」缓存物理身份:逻辑输入不变就复用,跨过重检窗口或被换成软链/
   * 无法解析时才重新判定。过期的物理根只会 fail closed(目标不存在而读取失败),不会把
   * 根外的路径判成根内。
   */
  private resolvePhysicalRoots(force = false): { contentRoot: string; stateRoot: string } {
    const key = this.managedRootInputKey();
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
      path.resolve(this.options.getRootDir()),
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

  /**
   * 命中也要确认缓存的物理根仍是普通目录：根在窗口内被换成本机软链/junction 时，
   * 子目录判定会静默穿透祖先链接。写入事务另用 force 重解析，不受窗口保护。
   */
  private isStillRealDir(root: string): boolean {
    try {
      return classifyGhostDirEntrySync(root) === 'directory';
    } catch {
      return false;
    }
  }

  private managedRootInputKey(): string {
    const rootDir = path.resolve(this.options.getRootDir());
    const stateDir = this.options.getStateDir ? path.resolve(this.options.getStateDir()) : '';
    return `${this.options.getOwnerContextKey?.() ?? ''}\u0000${rootDir}\u0000${stateDir}`;
  }

  private physicalRoots: {
    key: string;
    checkedAt: number;
    contentRoot: string;
    stateRoot: string;
  } | null = null;

  /**
   * 仅限单次同步读操作内部复用本次刚校验通过的物理根，并绑定当时的 ownerContextKey；
   * 操作退出立即释放（绝不跨调用缓存），若重入期间发生 owner 切换则自动失效。
   * 每次进入读入口仍经 ensureCurrentOwnerContextSync -> resolvePhysicalRoots 新鲜核验受管根。
   */
  private activeReadRoots: { ownerContextKey: string; contentRoot: string; stateRoot: string } | null = null;
  /** Set only inside readOnlyRoster().readFacts: authorization readers use this projection. */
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

  private listContentEntries(): Array<{ relId: string; dir: string }> {
    this.unavailableContentRoots.clear();
    const root = this.contentRootDir();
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

  /** Load the instance registry. A corrupt file is not rewritten and not used to invent keys. */
  private syncInstanceRegistry(): PluginInstanceRegistry {
    return this.instanceRegistryService.sync();
  }

  private instanceRecordForAddress(id: string): PluginInstanceRecord | null {
    const view = this.readOnlyRegistryView;
    if (view) return view.blocked ? null : this.instanceRegistryService.recordIn(view.registry, id);
    return this.instanceRegistryService.recordForAddress(id);
  }

  /** isInstanceRegistryBlocked() as the registry readers see it (inside readOnlyRoster().readFacts too). */
  private registryBlockedForReaders(): boolean {
    return this.readOnlyRegistryView?.blocked ?? this.instanceRegistryService.isBlocked();
  }

  /** Physical provenance only; an unconfirmed namespace never grants capabilities. */
  readInstanceForContent(relId: string): Readonly<PluginInstanceRecord> | null {
    this.ensureCurrentOwnerContextSync();
    const record = this.instanceRecordForAddress(relId);
    if (this.instanceRegistryService.isBlocked()) throw new Error('Plugin instance registry is unavailable');
    return record?.contentRelId === relId ? { ...record } : null;
  }

  /** Author management must not turn an unreadable installation scan into "not installed". */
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
      // list() may skip an unreadable legacy manifest. Do not interpret that
      // omitted entry as proof that the user's corresponding plugin is absent.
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
      // The same organization plugin takes the bare key back, so its leftover
      // library opens again: by market evidence, or because the user said so.
      if (namespace !== null && source === 'market' && pluginId &&
          canTakeBareKey(registry, ghostId, userConfirmedBareReclaim) &&
          (userConfirmedBareReclaim ||
            this.options.canReclaimLegacyBareInstance?.({ ghostId, namespace, pluginId }) === true)) {
        return { kind: 'ok', instanceKey: ghostId, relId: ghostId };
      }
    }
    return { kind: 'ok', instanceKey, relId };
  }

  /**
   * Whether the library left under the bare id may move to an installed
   * instance in this namespace. `in-use` means an install still runs under the
   * bare id (for example the local copy), so its library is not left behind.
   * A record of another organization never gives the bare id away. The caller
   * asks the user.
   */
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

  /**
   * Whether an organization market install could take the bare key if the
   * user confirms. No evidence is checked here; the caller asks the user.
   */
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

  /**
   * Pending is only the upgrade census. A missing ledger means this process
   * has not recorded the census yet, so bare directories present now are it.
   * Once the ledger exists, a directory is pending only while its entry is.
   */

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
      // Receipt is already committed. A registry write failure must not turn
      // that success into a migration error; the next list() adopts the row.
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

  /** True after a corrupt registry was quarantined. Market placement must wait. */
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


  /** After the update's source ledger commits, restore only this instance using positive evidence. */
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
        // An orphan cannot gain census-only Forge-prefix or manual adoption
        // privileges. A market-derived candidate still needs independent positive
        // evidence (same approved package, namespace and current organization).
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
      // Evidence may stay absent until the owner/market changes. Preserve the
      // pending install and let independent maintenance retry, rather than
      // triggering the startup coordinator's full-batch retry loop.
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
        // A roster/tombstone id is not root provenance. Pre-namespace bundled
        // receipts use the approved directory hash, while market/manual packages
        // use the archive hash. Verify the old seed's actual approved bytes so a
        // newer bundle can still migrate it without adopting a same-name market
        // install when its ledger is absent (also after seed withdrawal).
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

  /**
   * Managed roots themselves must be real directories (or not exist yet), but their ancestors may
   * be links: relocated Home/AppData is a supported OS layout. Return a physical identity by
   * resolving the nearest existing ancestor so lexical aliases cannot bypass the disjointness gate.
   */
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

  /**
   * The manager is retained by IPC closures, while owner-scoped roots are resolved
   * dynamically by the host. Re-run synchronous recovery whenever that namespace
   * changes before any list/mutation can consume the new owner's files.
   */
  private ensureCurrentOwnerContextSync(): { contentRoot: string; stateRoot: string } {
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

  /**
   * A journal scan failure cannot identify which installed id may be between
   * content publication and receipt commit. Quarantine every real installed id
   * for this owner until a later manager instance can complete recovery.
   */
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

  /**
   * 启动一次性:恢复装入/更新的"目录已 rename、receipt 还没写"崩溃现场。构造期同步跑
   * (目录极小,与 resolveGhostRepoRoot 的启动期迁移同一先例)。
   *
   * **事务标记(状态根内)是权威判据**:装入/更新在 rename 动盘前落标记、写完 receipt
   * 清标记,标记带本次 `packageSha256`。恢复时同步读 receipt,`receipt.packageSha256 ===
   * marker.packageSha256` 即"已提交":
   * - install 未提交 → finalDir 是不完整安装,删掉(否则迁移会把它当 legacy 收编,而
   *   崩溃窗口内 manifest 可能已被同权限进程改写 = 检查 A 却固化 B);已提交 → 保留;
   * - update 未提交 → 回滚到 backup(旧字节+旧 receipt 自洽);已提交 → 回收陈旧 backup。
   *   这修掉了"final 在位就删 backup"把"新字节+旧 receipt"固化成"按旧批准跑新代码"的洞。
   *
   * 无标记的孤儿 `.cindy-updating-*`(journal 之前的崩溃残留)沿用原启发式兜底:final
   * 缺位且唯一 backup → 搬回(§5 插件不得凭空消失);final 在位 → 陈旧 backup 回收。
   * `.cindy-installing-*` staging 残留一律回收(从未发布)。
   */
  private recoverInterruptedMutationsSync(): void {
    const root = this.contentRootDir();

    // 1) 标记驱动恢复(权威)。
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
      // The journal namespace is authoritative again. Known pending ids still
      // receive per-id isolation below if their individual recovery fails.
      this.recoveryBlockedApprovalNamespaces.delete(this.approvalNamespaceKey());
    }
    for (const id of pendingScan.ids) {
      const markerResult = this.receiptStore.readPendingMutationSync(id);
      const finalDir = path.join(root, ...id.split('/'));
      if (markerResult.state === 'missing') continue;
      // A pending transaction means the receipt cannot authorize finalDir until
      // recovery proves commit/rollback and clears the marker.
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
      try {
        if (marker.kind === 'uninstall') {
          // 卸载崩在半途:把批准与内容目录都删净(幂等,顺序无关)。撤批准已在卸载时
          // 先行,这里兜住"receipt 或目录仍残留"的任意组合 —— 收尾后该 id 干净消失。
          const fromPart = this.prepareInterruptedUninstall(id, marker);
          this.receiptStore.removeSync(id);
          if (fromPart !== undefined) {
            const recoveryKey = this.isolationKey(id);
            if (!this.pendingMutationRecoveries.has(recoveryKey)) {
              const recoveryOwner = this.currentOwnerContextKey();
              this.pendingMutationRecoveries.add(recoveryKey);
              const recovery = this.runExclusiveMutation(async () => {
                if (this.currentOwnerContextKey() !== recoveryOwner ||
                    JSON.stringify(this.receiptStore.readPendingMutationSync(id)) !== JSON.stringify(markerResult)) {
                  throw new Error('uninstall recovery transaction superseded');
                }
                const cleanupComplete = await this.cleanupUninstallSourceState(id, fromPart);
                if (this.recoveryEntryKind(finalDir) === 'directory') fs.rmSync(finalDir, { recursive: true, force: true });
                if (!cleanupComplete) {
                  this.options.log?.warn('ghost uninstall left journal for private state cleanup', { id });
                  return;
                }
                this.completeInterruptedUninstall(id);
              }).catch(error => this.options.log?.warn('ghost uninstall state cleanup failed; journal retained', {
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
          if (this.recoveryEntryKind(finalDir) === 'directory') {
            fs.rmSync(finalDir, { recursive: true, force: true });
          }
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
          if (marker.kind === 'install') {
            // 未提交装入(无已批准 receipt)= 不完整安装,删 finalDir;有已批准 receipt = 完整
            // 安装,保留(绝不删有有效批准的插件)。只删真目录,junction/链接跳过(避免穿透)。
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
                // A new receipt without its directory, or an unrelated receipt, must not be overwritten.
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
              if (!this.options.onArchiveSourceState) throw new Error('source archive recovery callback unavailable');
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
                this.pendingMutationRecoveries.add(recoveryKey);
                const recovery = this.runExclusiveMutation(async () => {
                  let expectedMarker = marker;
                  const assertRecoveryCurrent = () => {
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
                  await this.options.onArchiveSourceState!(
                    committed ? fromPart : archivePart, committed ? archivePart : fromPart,
                  );
                  assertRecoveryCurrent();
                  if (committed) {
                    if (this.options.onCommittedSourceArchive) {
                      await this.options.onCommittedSourceArchive(archivePart);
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
                fs.rmSync(backupPath, { recursive: true, force: true }); // 陈旧旧字节
              } else if (backupKind !== 'missing') {
                throw new Error('managed update backup is not a real directory');
              }
            } else {
              // 回滚:finalDir 可能是未提交新字节,删;backup 若在则搬回(旧字节+旧 receipt)。
              if (
                marker.receiptRevision !== undefined &&
                approval.state === 'approved' &&
                approval.receipt.revision === marker.receiptRevision &&
                finalKind !== 'directory'
              ) {
                throw new Error('committed update receipt has no published directory');
              }
              // A prepared (or legacy phase-less) marker with no backup means the
              // process crashed before final -> backup. Preserve the old final and
              // receipt instead of deleting valid installed bytes.
              if (backupKind === 'missing' && finalKind === 'directory') {
                if (marker.phase === 'prepared') {
                  this.receiptStore.clearPendingMutationSync(id);
                  this.untrustedApprovals.delete(this.isolationKey(id));
                  continue;
                }
                // A legacy v1 marker has no phase information. Preserve the
                // marker and block heuristics rather than guessing whether the
                // final bytes are old or newly published.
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
                // Neither side is available; keep the journal and receipt for a
                // later retry rather than deleting authorization state.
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
        // 动盘失败:留着标记,下次启动幂等重试。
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

    // Any unreadable/invalid journal means the state-root view is not authoritative.
    // Do not run unjournaled backup/staging heuristics in that condition.
    if (recoveryHeuristicsBlocked) return;

    // 2) 无标记的孤儿 backup + staging 残留。
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return; // 根目录还不存在 = 没装过任何插件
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
      // 按解析后的 id 精确比对,不能用前缀 startsWith:合法 id 允许带 `-`,
      // `.cindy-updating-foo-<hex>` 是 `.cindy-updating-foo-bar-<hex>` 的前缀,
      // 若用前缀匹配,foo 与 foo-bar 同时留有 backup 时,foo 的唯一 backup 会被
      // 误统计成多个而判为"多备份,留待人工",崩溃后 foo 持续消失(评审 P1)。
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
        // staging 残留清不掉只占磁盘,不影响正确性;下次启动再试。
      }
    }
  }

  /** `<root>/<id>` 是否真目录(非链接/junction;判据同 ghostContentTree,避免穿透删除)。 */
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

  /** Receipts live under install rel id (helper or _ns/acme/helper), including in-place org dirs. */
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

  /** Recovery distinguishes a missing path from transiently unreadable state. */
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

  /**
   * 从 `.cindy` 包的内存投影算技能字节指纹(P0-8)。
   *
   * 固化基线必须取自**合法安装事务已校验、且不可再被本机进程改写**
   * 的来源。旧写法在
   * staging→final 发布之后才从 finalDir 首读 —— publish 与首次 hash 之间被换掉的
   * SKILL.md 正文/辅助文件会同时成为 receipt 指纹与快照,后续校验全自洽,篡改被
   * 洗成批准事实。包投影(JSZip 内存条目)在 inspect 时已被 packageSha256 钉住、
   * 与安装入口校验的是同一份字节;据它算指纹后,发布后的目录漂移会在快照落盘对账时
   * 如实 fail closed(拒装),而不是被钉进批准。
   */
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

  /** Forge 等 Host 能力必须排除的受管根（内容根 + 批准状态根）。 */
  managedRootDirs(): string[] {
    return [this.contentRootDir(), this.receiptStore.rootDir()];
  }

  approvalStateRoot(): string {
    return this.receiptStore.rootDir();
  }

  /** 只认显式 Forge 安装写入的来源；未知/手动来源一律按 manual。 */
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

  /**
   * Registry view used by privilege fallback. A missing row or a blocked
   * registry is unknown, so callers may still parse a path. unconfirmed is
   * explicit and must not be treated as unknown.
   */
  readNamespaceState(id: string): 'confirmed' | 'pending' | 'unconfirmed' | 'unknown' {
    this.ensureCurrentOwnerContextSync();
    if (this.registryBlockedForReaders()) return 'unknown';
    const record = this.instanceRecordForAddress(id);
    return record?.namespaceState ?? 'unknown';
  }

  /** Trusted receipt namespace. undefined means the delivery field is absent. */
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

  /**
   * 自动接管只能把一份成功读取且仍为 approved 的 receipt 当作来源证据。
   * 与授权链的宽松投影不同，这里任何缺失、损坏或 I/O 异常都必须上抛。
   */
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

  /**
   * Host-owned evidence for reconnecting an installation to retained source metadata.
   * A pending package mutation or an invalid approval fails closed. Legacy provenance
   * is accepted only from the completed one-time migration's explicit id list.
   */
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
      ...(approval.receipt.simulatorMarketRelease ? { simulatorMarketRelease: approval.receipt.simulatorMarketRelease } : {}),
      legacyMigrated: Boolean(
        migration
        && migration.state !== 'in-progress'
        && migration.migratedIds.includes(identity.ghostId)
      ),
    };
  }

  /**
   * Single-pass live authorization read for MCP App / Host UI views.
   * Verifies active registry binding, real install directory, absence of pending
   * mutation journal, live approval receipt (via readApproval isolation),
   * enabled/retirement state, UI resource availability, UI approval flag and
   * packageSha256 in one receipt read, without market-ledger, migration-ledger,
   * bundled-seed or locale projections.
   *
   * Tri-state result:
   * - `undefined`: instance registry is blocked or not yet loaded; caller may fall back to `find` + `evidence`.
   * - `null`: registry is authoritative and the instance failed live verification (fail-closed, do not fall back).
   * - `InstalledGhostAppAuth`: verified live authorization facts.
   */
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
        ...(receipt.uiCapabilityApproved === true && pluginHasToolUi(manifest)
          ? { uiCapabilityApproved: true as const }
          : {}),
      };
    });
  }

  /**
   * 启停投影:receipt 为主,安装目录 `.disabled` 镜像**只往停用方向覆盖**(读时合并)。
   *
   * 为什么在读侧合并而不是只信 receipt:停用必须永远能成功(规则 §3 收敛方向不对称)。
   * 状态根不可写时 `setEnabled(false)` 仍能写镜像;若 list() 只读 receipt,那次停用会在
   * 重启后静默复活 —— fail open。镜像只能把启停态往下拉,不能往上翻(重新启用只有
   * setEnabled(true) 成功写 receipt 一条路),与随包对账的合并规则同向。
   */
  private effectiveEnabled(dir: string, receiptEnabled: boolean): boolean {
    return receiptEnabled && !this.isDisabledMarkerPresentSync(dir);
  }

  /** Compatibility marker reads fail closed and never follow a link/non-regular entry. */
  private isDisabledMarkerPresentSync(dir: string): boolean {
    const marker = path.join(dir, DISABLED_MARKER_FILE);
    try {
      // A regular marker means disabled; any non-regular entry also fails closed.
      classifyGhostDirEntrySync(marker);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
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

  /**
   * 读批准状态的**唯一入口**:进程内隔离优先于磁盘上的 receipt。
   *
   * 所有消费方(list / setEnabled / update 的 token 比对)都必须走这里 —— 各自直接
   * 调 receiptStore.read() 会让隔离在某条路径上失效,那类"同一判定散落多处"的分叉
   * 正是本 PR 前几轮反复出问题的原因。
   */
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

  /**
   * 技能链接对账前重新核验批准快照。
   *
   * `list()` 是首帧同步 API,不能在里面流式重算目录摘要；因此由异步 reconciler
   * 对每个准备挂链的插件调用本入口。receipt revision 若已变化、快照缺失/不可读、
   * 含非普通条目或字节不符一律 false,让对账器撤掉已有链接并拒绝新建。
   */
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

  /**
   * Serialize content-directory and approval-receipt mutations as one Host transaction lane.
   * The owner generation and both roots are captured after queue wait and remain fixed for the
   * whole callback, so a concurrent session commit cannot redirect later awaits into another
   * owner's namespace.
   */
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
      // 写事务必须在队列让位后重新核验物理根：窗口内的根替换（例如把根换成指向
      // 根外的 junction）会让递归删除落到根外，不能沿用读路径的缓存结果。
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
          // A proven seed's first receipt must also finish its legacy census;
          // pending identity would still block its existing Host credentials.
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

  /**
   * 已装集合与批准状态的变更代次：每完成一次互斥变更就前进（只增，进程内）。读取方据此判断一个在途读取是否早于
   * 某次变更，不读盘、不扫描。
   */
  installationRevision(): number {
    return this.completedMutations;
  }

  /**
   * 一次性 legacy backfill 迁移(docs/dev-rules/plugin-security-and-authoring.md 第 5 节
   * 红线的落地)。#1080 把授权事实从可变安装目录搬到 Host receipt,升级前装的插件没有
   * receipt —— 若不迁移,它们会一律落到 `legacy-unapproved`、被列停用、要用户逐个
   * 重新安装(这正是 #1080 被回滚的原因)。这里从旧的三份事实源(`ghost.json` /
   * `.cindy-trust.json` / `.disabled`)重建等价 receipt,让存量插件升级后**无感可用**。
   *
   * 三条不变量:
   * - **全局一次性**:状态根有迁移 ledger 即视为已迁过,此后缺 receipt 一律 fail closed,
   *   不再迁。理由见 `GhostLegacyMigrationLedger` 头注释(否则删 receipt 就能骗一次
   *   "从可变安装目录重建授权")。
   * - **不扩权**:receipt 中的 manifest = 当前 `ghost.json` 声明，只重建旧安装已有的
   *   等价运行事实；此后 manifest 变化只能由新的合法安装／更新事务固化。
   * - **只写状态根、绝不动安装目录**:三份旧文件原样保留,因此回滚到旧客户端时它照旧
   *   从安装目录判定启停,不会错位(§5 兜底第 4 条 回滚余地)。
   *
   * 同名随包种子不替代旧安装事实：先恢复原批准，不推断 namespace 或包摘要。
   * provisioning 只有核实可信种子字节后，才可通过原入口补成种子批准。
   */
  async migrateLegacyApprovalsOnce(): Promise<{
    migrated: string[];
    skipped: string[];
    failed: string[];
    retryPending: string[];
  }> {
    return this.runExclusiveMutation(() => this.migrateLegacyApprovalsUnlocked());
  }

  /** True only while the durable migration ledger still carries retry work. */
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
    // 一次性门(状态机见 GhostLegacyMigrationLedger 头注释),判据缺一不可:
    // 1) 台账 completed(或存在但读不出)= 迁过,不再迁;in-progress = 上一轮中途
    //    崩溃,按钉死的 pendingIds 续跑 —— receipt 首写自动落台账的守卫(见
    //    receiptStore.write)只在"完全没有台账"时动笔,不会把 in-progress 焊死。
    // 2) 首轮必须先扫描完整安装根,不能因**任意一个**有效 receipt 提前关门。#1080
    //    曾经写出 receipt 却没有 migration ledger；那类历史 mixed 状态里 A 已批准、B
    //    仍是 legacy，提前 completed 会让 B 永久失效。新代码通过 receipt 提交前先写
    //    ledger 保证不再自然产生这种状态；能删 ledger 的状态根写者本就能伪造 receipt，
    //    不属于安装根可变这一条威胁模型新增的能力。
    // 之所以"安装根为空/未诞生时不落台账":为 owner 命名空间的 legacy 恢复流程留门
    // (它会在之后才把旧目录搬进来);这个留门被"装一个插件→删 receipt"利用的路由
    // 第 2 道判据 + receipt 首写自动落台账挡住。
    if (this.receiptStore.migrationDoorClosed()) {
      if (this.receiptStore.hasMigrationLedger() && !this.receiptStore.readMigrationLedger()) {
        // 台账存在但读不出:门保守关死(成因与保守方向见 migrationDoorClosed 注释),
        // 但这必须可观测 —— 它意味着状态根被外力改写过。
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
        // 安装根未诞生:全新用户,或 legacy 恢复流程还没把旧目录搬进来。没有可迁
        // 对象,也**不写台账** —— 门要给随后搬入的旧目录留着(见头注释)。
        // (in-progress 续跑轮走不到这里出 ENOENT 的话,门保持 in-progress,下轮再试。)
        return result;
      }
      // EACCES/EIO 等真实故障:本轮放弃且不改台账,下次启动重试。吞掉错误照写
      // 台账会把迁移永久封死在一次环境抖动上。
      throw err;
    }

    // 先收候选、后动笔:in-progress 台账必须在**首个 backfill 之前**原子落盘,
    // 否则第一份 receipt 的自动落账守卫就会把门写成 completed,中途崩溃即焊死。
    const candidates: string[] = [];
    const blockedByPendingJournal: string[] = [];
    const unreadableReceiptIds: string[] = [];
    const preMigrated: string[] = [];
    let sawApprovedNonBundledInstall = false;
    // 续跑只对白名单内、且本轮仍可观察到的对象建重试队列；已消失的目录视为
    // 已被卸载/清理，不应把全局迁移门永久卡在一个不存在的 id 上。
    const pendingForRetry = new Set<string>();
    for (const entry of entries) {
      const id = entry.name;
      if (id.startsWith('.') || !isValidGhostId(id)) continue;
      // 判据走 ghostContentTree(lstat 分类),不信 Dirent 类型位:根子项是 junction/
      // 链接时一律不进迁移,也与 §3「只有真目录才算安装」同向。
      if (classifyGhostDirEntrySync(path.join(root, ...id.split('/'))) !== 'directory') continue;
      // 续跑轮只认动笔前钉死的清单:清单外的 id(迁移窗口期间新装再删 receipt 的)
      // 骗不到续跑重铸,保持 fail closed。
      if (resumePending && !resumePending.has(id)) {
        result.skipped.push(id);
        continue;
      }
      const approval = this.receiptStore.readForRecovery(id);
      if (approval.state === 'approved') {
        sawApprovedNonBundledInstall = true;
        // 首轮:迁移前不该有,防御性跳过。续跑轮:上一轮崩溃前已写出的 receipt,
        // 计入 migrated 让最终台账如实反映"这些是迁移铸出的"。
        (resumePending ? preMigrated : result.skipped).push(id);
        pendingForRetry.delete(id);
        continue;
      }
      if (approval.state === 'unreadable') {
        // 暂时读不动批准事实不等于 legacy。尤其不能把它放进普通 pendingIds:
        // 若 receipt 随后消失，续跑会把可变安装目录误当成旧授权事实重新铸批准。
        // 记为确定性 fail-closed 审计项；原 receipt 恢复可读时仍自然生效，真的丢失
        // 则只能通过新的合法安装／更新事务恢复，不能自动 backfill。
        result.failed.push(id);
        pendingForRetry.delete(id);
        unreadableReceiptIds.push(id);
        this.options.log?.warn('legacy migration found an unreadable receipt; automatic backfill blocked', {
          id,
          reason: approval.reason,
        });
        continue;
      }
      // 有未清的事务标记 = 一次装入/更新崩在半途、启动恢复还没收干净(通常恢复已在
      // 构造期把它清掉,这里兜住"恢复删 finalDir 失败"的残留)。绝不迁移这种目录 ——
      // 它的字节来源不是已完成的旧安装，而是一次未完成事务的中间态。
      if (this.hasPendingMutationJournal(id)) {
        result.skipped.push(id);
        blockedByPendingJournal.push(id);
        continue;
      }
      // Per-id 迁移标记:新模型 receipt 落账时同步写入。无 receipt 但有标记 = 新模型
      // 安装后 receipt 被删,不是 legacy —— 绝不从可变安装目录重铸批准。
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
      // 历史 mixed 状态若只剩有效 receipt，补写 completed 收口；空目录
      // 仍不落台账，给 owner legacy 恢复流程留门。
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
        // 错误分类决定这个 id 的余生,不能一锅端:
        // - 带 errno 的环境错(EACCES/ENOSPC/EBUSY…,状态根写不动、文件被占等)是
        //   **瞬时**故障,不属于 §5 的"旧事实读不出/自相矛盾" —— 记 retryPending,
        //   台账停在 in-progress,下次启动自动续跑;写进 completed 的 failedIds 会把
        //   一次环境抖动永久封成"需要用户重新安装"。
        // - 无 errno 的校验错(manifest 不合法、技能目录含链接、locale 装入后损坏)
        //   与 ENOENT(声明的文件缺失 = 内容状态,不是抖动)是**确定性**内容无效,
        //   记 failed、fail closed,走每插件恢复 UI。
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

    // 收尾状态机(原子改写):
    // - 有瞬时失败 → 台账停在 in-progress,pendingIds = 仅剩的重试对象,下次启动
    //   自动续跑(§5 兜底第 1 条"能自动就别打扰用户");确定性 failed 不进 pendingIds,
    //   续跑白名单挡住"迁移窗口期间新装再删 receipt"的老路。
    // - 全部落定(只剩确定性 failed 或全成功)→ completed;续跑轮把上一轮已记的
    //   failedIds 一并带上,台账始终如实反映全量。
    const migratedIds = [...new Set([...result.migrated, ...preMigrated])].sort();
    const failedIds = [...new Set([...result.failed, ...(resumeLedger?.failedIds ?? [])])].sort();
    for (const id of blockedByPendingJournal) pendingForRetry.add(id);
    const retryIds = [...pendingForRetry].sort();
    // Preserve frozen recovery digests for pending ids that still need retry.
    // The generic retry path (migrateLegacyApprovalsOnce) reads these back
    // and passes expectedApprovalProjectionSha256 to backfillLegacyApproval.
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

  /**
   * legacy 恢复流程(owner 命名空间认领旧布局目录)专用的 backfill 旁路。
   *
   * 为什么允许绕过一次性 ledger 门:`ids` 来自恢复流程**刚从旧布局根搬进安装根**的
   * 目录 —— 这个来源本身就是旧世界的授权事实(与首轮迁移同一信任级),不是可变安装
   * 目录里凭空冒出来的目录。调用方只传本次恢复实际搬动/新增的 id;逐 id 仍然只在
   * 没有有效 receipt 时 backfill，不因同名种子跳过。结果并进 ledger,
   * 事后可分辨来源。
   */
  /**
   * 有未清事务标记 = 一次装入/更新崩在半途、启动恢复还没收干净。任何会**写 receipt**
   * 的入口(主迁移、legacy backfill、新的安装／更新事务)都必须让路:绝不对一次
   * 未完成事务的
   * 中间态字节铸出批准 —— 否则 journal 之后的恢复会回滚字节却留下这份 receipt/技能快照,
   * 形成永不自愈的错位授权(约束 B-2/B-5/I-1)。启动负责恢复；重装仅可续跑同一物理
   * 实例已删包的卸载日志，恢复完成后才能写新的批准。
   */
  private hasPendingMutationJournal(id: string): boolean {
    return this.receiptStore.readPendingMutationSync(id).state !== 'missing';
  }

  async backfillRecoveredLegacyGhosts(
    ids: readonly string[],
    options: {
      includePending?: boolean;
      expectedApprovalProjectionSha256ById: Readonly<Record<string, string>>;
    },
  ): Promise<{ migrated: string[]; failed: string[]; pending?: string[] }> {
    return this.runExclusiveMutation(async () => {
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
      // Persist the complete recovery work queue before the first backfill. If the
      // first receipt write or subsequent processing crashes, receiptStore.write()
      // cannot auto-close the migration door and the remaining ids are still durable.
      // Frozen digests are persisted alongside pending ids so that the generic
      // retry path in migrateLegacyApprovalsOnce can verify content hasn't changed.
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
            // Merge carried-over digests from the previous ledger with the current
            // call's frozen digests. A later recovery pass for a different id must
            // not drop older digests, or the generic retry path will backfill without
            // the pre-rename baseline.
            const merged: Record<string, string> = {
              ...prev?.recoveryApprovalProjectionSha256ById,
            };
            for (const id of queuedIds) {
              const current = options.expectedApprovalProjectionSha256ById[id];
              if (current !== undefined) merged[id] = current;
            }
            return merged;
          })(),
        });
        for (const id of queuedIds) pendingForRetry.add(id);
      }
      for (const id of workIds) {
        const approval = this.receiptStore.readForRecovery(id);
        if (approval.state === 'approved') {
          pendingForRetry.delete(id);
          continue;
        }
        if (approval.state === 'unreadable') {
          // This id demonstrably had a receipt, so it is not eligible for legacy
          // auto-approval. Keeping it in pendingIds would let a later receipt
          // deletion turn mutable installed bytes into a new authorization fact.
          out.failed.push(id);
          pendingForRetry.delete(id);
          this.options.log?.warn('recovered legacy receipt unreadable; automatic backfill blocked', {
            id,
            reason: approval.reason,
          });
          continue;
        }
        if (this.hasPendingMutationJournal(id)) {
          // 与主迁移循环 candidates 阶段同一道闸:恢复未收敛前绝不对中间态字节铸批准,
          // 留在重试队列,等启动恢复收敛 journal 后下一轮再处理。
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
              expectedApprovalProjectionSha256,
            })
          ) {
            out.migrated.push(id);
          }
          pendingForRetry.delete(id);
        } catch (err) {
          // 与主迁移循环同一分类:瞬时 IO 抖动不记 failed(否则写进 completed 台账就
          // 把一次环境抖动永久封成"需要用户重新安装"),只记日志、留待下次恢复触发重试;
          // 确定性内容无效才 fail closed。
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
          // 旁路 backfill 的瞬时失败也必须进入持久化 work queue；目录已经搬入安装根，
          // 下一轮不会再次出现在”刚恢复”清单里，不能只靠内存日志重试。
          // 同时钉死恢复冻结的批准投影摘要，确保重试时内容未变。
          state: pendingForRetry.size > 0 ? 'in-progress' : 'completed',
          ...(pendingForRetry.size > 0
            ? {
                pendingIds: [...pendingForRetry].sort(),
                recoveryApprovalProjectionSha256ById: (() => {
                  // Merge carried-over digests from the previous ledger with the
                  // current call's frozen digests. An id pending from a prior
                  // recovery pass won't appear in options but must retain its
                  // pre-rename baseline for the generic retry path.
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
        });
      }
      if (out.migrated.length > 0) this.options.onChanged?.(this.list());
      const pending = [...new Set(retryIds)].sort();
      return options.includePending && pending.length > 0 ? { ...out, pending } : out;
    });
  }

  /**
   * 从旧安装目录的三份事实源重建一份等价 receipt。返回是否真的写了 receipt。
   *
   * 分级 fail 策略(对齐 §5"读不出核心事实才 fail closed,展示元数据缺失则降级"):
   * - `ghost.json` 读不出/不合法 → 抛错 → 调用方计入 failed、保持 fail closed;
   * - `.disabled` 镜像 → 旧模型的启停事实(不存在=启用);
   * - `.cindy-trust.json` 缺失/损坏 → 保守 `unverified`(展示信号,能力由 slot 授予);
   * - locale 声明存在但文件损坏 → 抛错 → fail closed。装入流程本就逐个校验声明的
   *   locale、不合格拒装(见 `install` 里 `locale 文件不合格` 分支),所以旧安装天然不含
   *   坏 locale;迁移时读到坏 locale 只可能是**装入后被损坏**,属 §5 的"自相矛盾即
   *   fail closed",也与 receipt「localeResources 键集必须等于 manifest.locales」的
   *   不变量一致(跳过坏 locale 会写出被 validateReceipt 拒绝的 receipt);
   * - `packageSha256` **不回填**：旧安装目录无法反推出原始 `.cindy` 整包 SHA。省略后，
   *   组织市场 Broker 资格会 fail closed，直到一次经校验的市场更新写入新来源指纹；
   *   既有 organization-market OIDC 仍沿用 manifestDigest，不受影响。其它运行期字节判据
   *   `skillContentSha256` 仍逐字节计算，技能目录含链接等异常会在那里如实 fail closed。
   */
  private async backfillLegacyApproval(
    dir: string,
    id: string,
    options: { expectedApprovalProjectionSha256?: string } = {},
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
      { skillSourceDir: dir, relId: id },
    );
    this.options.log?.info('legacy ghost approval migrated', {
      id,
      enabled: projection.enabled,
      trustLevel: projection.trust.level,
      origin: 'legacy-migration',
    });
    return true;
  }

  /** Synchronous first-frame projection; share disk reads only within this call. */
  list(): InstalledGhost[] {
    return this.scanInstalled().ghosts;
  }

  /**
   * Synchronous roster read for a held profile: the same receipts, approval,
   * enable and retirement rules as `list()`, but the instance registry is
   * projected in memory only. No registry repair, census or retirement record
   * is written, so the two hold-readable mirror routes cannot rebuild
   * `plugin-instances.v2.json` while the desktop owns the profile.
   */
  listReadOnly(locale?: string): InstalledGhost[] {
    return this.scanInstalled(true, locale).ghosts;
  }

  /** Check the live facts of an approved target previously selected by listReadOnly. */
  isReadOnlyRosterTargetCurrent(target: InstalledGhost): boolean {
    return this.withResolvedReadRootsSync(() => {
      const relId = installedGhostPhysicalRelId(target);
      const identity = parsePluginInstallRelId(relId);
      if (!identity || identity.ghostId !== target.manifest.id || target.approval.state !== 'approved') return false;
      const dir = this.contentPath(relId);
      if (dir !== target.dir || classifyGhostDirEntrySync(dir) !== 'directory' || this.hasPendingMutationJournal(relId)) return false;
      const approval = this.readApproval(relId);
      if (approval.state !== 'approved' || approval.receipt.revision !== target.approval.revision
        || !this.effectiveEnabled(dir, approval.receipt.enabled) || findFeatureRetirement(approval.receipt.manifest)) return false;

      // The read-only roster can derive an identity for a missing registry,
      // or use the physical fallback for a corrupt registry. Recompute that
      // same projection from the target receipt and the live registry only.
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

  /**
   * listReadOnly(), plus a scope in which the authorization readers (approvedInstallEvidence,
   * readDeliveryNamespace, readNamespaceState, readEffectiveInstallOrigin, …) answer from the
   * same in-memory registry projection instead of reconciling the stored registry. A registry the
   * scan could not read stays blocked inside the scope, as it does for the repairing readers.
   * For display reads on a held profile; `readFacts` must run synchronously.
   */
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

  /**
   * Background discovery only. Fresh receipt IO runs off the main thread, with
   * at most four reads in flight. Projection yields between plugins; it shares
   * the sync list's approval/isolation rules, never a completed approval cache.
   * Do not call from inside runExclusiveMutation: discovery waits for that lane.
   */
  async listAsync(): Promise<InstalledGhost[]> {
    return (await this.scanInstalledAsync()).ghosts;
  }

  /** Skill discovery cannot reconcile the plugin registry or recover mutations. */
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
      } catch { /* A missing or unsafe plugin directory cannot authorize a read. */ }
    }
    const current = this.resolvePhysicalRoots(true);
    return this.ownerContextKeyForRoots(current.contentRoot, current.stateRoot) === owner
      && this.mutationTail === mutation ? result : [];
  }

  /** Topic discovery only; never use these candidates to authorize execution. */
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

  /** Only the caller's current market refresh retains this read-only view. */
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
      // Registry/census changes can happen without a content transaction. Use
      // their value, not parsed-object identity, so unchanged reloads still share.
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
      // Per-turn checks are cheap. Re-resolve filesystem identities at commit
      // and return, rather than synchronously stat-ing both roots per plugin.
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
      // This short commit has no await: an intervening Host install, disable or
      // removal invalidates the entire preparation before registry publication.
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
        // Empty scans and skipped entries must not depend on ledger readability.
        // Share one snapshot only after a projected instance actually needs it.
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

  /**
   * One directory scan. `readOnly` projects the instance registry in memory and
   * never publishes, writes or quarantines it (held profiles, see listReadOnly).
   */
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
      // Registry facts and the list projection consume the same validated bytes.
      // No cache survives this synchronous scan; isolation checks still run below.
      const registry = this.instanceRegistryService.sync({
        listContentEntries: () => entries,
        receiptFact: (relId) => this.receiptFact(relId, readReceipt(relId)),
        isPresenceUnknown: (relId) => this.isContentPresenceUnknown(relId),
      }, { readOnly, onReadOnlyBlocked: () => { registryBlocked = true; } });
      const isTrustedBundledId = this.options.prepareTrustedBundledIds?.() ?? this.options.isTrustedBundledId;
      const result = this.projectListedEntries(entries, readReceipt, undefined,
        this.createListingSources()?.project, isTrustedBundledId, readOnly ? registry : undefined, locale);
      result.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
      // registryBlocked is reported for read-only scans only (readOnlyRoster).
      return { ghosts: result, registry, registryBlocked };
    });
  }

  /**
   * One active instance by its registry key, projected exactly as list() does
   * but without rescanning every install. Undefined means the cached registry
   * cannot answer, so the caller must fall back to list().
   */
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
    // 与实例投影（instanceProjection）同一口径：注册表里这份内容目录对应的正是这个实例键、同一个 ghostId。迁移后的
    // 模拟器实例键沿用旧名而内容目录是新名，不能按目录名推实例键。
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

  /**
   * 单实例身份与批准复核所需的最小实时事实。只读内存注册表、实例目录类型（一次 lstat）、
   * 该实例的实时批准记录（经 readApproval，隔离/篡改/撤销与 list() 同一口径）及有效启停态，
   * 不做安装来源、市场账本、随包种子与本地化 UI 等完整实例投影。
   *
   * 三态返回（与 readInstalledInstanceAppAuth 同一口径）：
   * - `undefined`：实例注册表被阻塞或尚未加载，调用方可回退完整查询。
   * - `null`：注册表已就绪且该实例未通过实时校验（缺失/非活跃/目录失效/批准失效），调用方须直接 fail-closed，不回退。
   * - `InstalledGhostTargetFacts`：实时核验通过的最小目标事实。
   */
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

  /**
   * 契约 V2.10（远程归属复核）：一个已装实例当前的批准事实。只读实例注册表（内存）、实例目录类型（一次 stat）和该
   * 实例的批准记录，不做完整实例投影：不读安装来源、不读市场账本、不读其它实例。批准经 readApproval，与 list() 同
   * 一口径（隔离中的换装读作不可信）。注册表答不了、目录不在或批准不是 approved 时返回 undefined。
   */
  readInstalledInstanceApproval(
    instanceKey: string,
  ): { revision: string; manifest: GhostManifest } | undefined {
    return this.withResolvedReadRootsSync(() => {
      const approved = this.readApprovedInstanceRecord(instanceKey);
      return approved ? { revision: approved.receipt.revision, manifest: approved.receipt.manifest } : undefined;
    });
  }

  /**
   * Resolve the physical skill-projection `storagePart` (`instanceKey`) for the unique active,
   * approved, enabled, namespace-confirmed plugin matching `identity`.
   *
   * Reads the owner's plugin instance registry and verifies the matched instance's live approval
   * receipt; never infers logical namespace from a bare directory name. Returns `null` when the
   * registry is blocked, no unique confirmed match exists, or the live approval disagrees.
   */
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
    // Non-bare content directories (_ns/_root/<id> or _ns/<ns>/<id>) must agree with the
    // confirmed logical namespace; bare directories may carry an in-place confirmed org namespace.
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
            // Do not consume the observation on failed IO. The original receipt
            // remains intact and the next scan retries, while execution stays off.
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
          ...runtimeDefaultOnField(receipt.approvedRuntimeDefaultOn, receipt.manifest),
          ...approvedFileOpenerExtensionsField(receipt.approvedFileOpenerExtensions, receipt.manifest),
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

      // 老安装没有 Host 批准快照，或快照损坏：只读取清单用于设置页恢复，
      // 不把 live manifest / trust / enabled 当成运行授权。
      let raw: unknown;
      try {
        // 我们的逐段 no-follow 路径解析(拒符号链接段)+ main 的单句柄限量读(拒链接、
        // 拒无界字节):已安装目录可能被外部/同步盘改动,list() 每次市场快照都跑,两道叠加。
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
      // 历史 manifest / receipt 中可能保留已移除的资源搜索元数据；它不参与当前
      // 运行时入口，插件本体与已批准的其它能力仍按现有授权照常可用。
      const manifest = v.manifest;
      const retired = findFeatureRetirement(manifest);
      // icon 读失败只降级为无图标(warn),不影响意识本体可用。
      // receipt 模型:无有效批准的安装一律 enabled:false + approval:{state},不按
      // .disabled 镜像判运行(那是被 revert 的旧模型、#636 漏洞路径)。trust 只在
      // 已批准投影里由 receipt 给出,legacy 投影不借安装目录 hostMetadata 冒充可信。
      const iconDataUrl = this.readInstalledIconDataUrl(dir, v.manifest);
      const localizedManifest = this.readInstalledLocalizedManifest(dir, v.manifest);
      result.push({
        manifest: localizedManifest,
        dir,
        ...this.instanceProjection(relId, identity.ghostId, approvalResult, sources),
        enabled: false,
        approval: { state: approvalResult.state },
        ...(retired ? { retirement: { id: retired.id, eligible: false, unread: false } } : {}),
        // 未批准安装目录里的 trust 镜像是可变字节，不能作为可信展示事实。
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

  /**
   * Mutation callers may immediately use the returned object to spawn a
   * resident runtime.  Always return the same authorization projection that
   * list()/runtime lookup can currently observe instead of a hand-built
   * "approved" object that could bypass an active quarantine.
   */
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

  /** Invalid historical pages only narrow runtime UI; never invalidate the installed receipt. */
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
      // Missing historical pages never invalidate the plugin or its ordinary tools.
      return withoutToolUi(manifest);
    }
  }

  /** Invalid historical pages only narrow runtime UI; never invalidate the installed receipt. */
  private projectAvailableToolUi(receipt: GhostInstallReceipt, dir: string, locale?: string): GhostManifest {
    return this.applyAvailableToolUi(
      this.localizeApprovedManifest(receipt, locale),
      receipt.unavailableUiResources,
      dir,
    );
  }

  /** receipt 内的 base manifest + 已批准 locale 资源；不再读取可变安装目录。 */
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

  /**
   * 读取当前宿主语言对应的 locale 文件。已安装目录被用户手工改坏时不让
   * 整个插件消失：记录告警并回退原 manifest；正常安装路径已在 parse 阶段严验。
   */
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
        // 逐段 no-follow 解析(判据与批准侧、技能目录同源,链接一律拒)+ 单句柄限量读:
        // 我们的 resolveGhostContentPathSync 拒符号链接段,main 的 readBoundedFileNoFollowSync
        // 单句柄一次完成"限量 + no-follow + containWithin",消掉 lstat→readFileSync 的 TOCTOU。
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

  /** Called only after Host permission UI confirms this exact installed revision. */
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

  /** Explicit interactive-page confirmation, bound to the same owner and installed revision. */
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

  /**
   * 启用 / 停用一张意识。停用不删任何东西,只把批准 receipt 的 enabled 翻过来
   * (安装目录里的 `.disabled` 只作为旧版本兼容镜像同步维护)。幂等。
   *
   * 两个方向不对称:**启用需要有效安装验证状态**(无法自动恢复时先重新安装),
   * **停用必须永远能成功** —— 停用是安全的收敛方向,不能因为技能快照
   * 被外部删掉之类的环境问题把插件卡在"既不能用也不能关"。
   */
  async setEnabled(
    id: string,
    enabled: boolean,
    expectedInstalledApproval?: string,
    assertCurrent?: () => void,
    afterDisabled?: () => Promise<void>,
  ): Promise<{ ok: true } | { rejection: UninstallRejection }> {
    return this.runExclusiveMutation(async () => {
      assertCurrent?.();
      const result = await this.setEnabledUnlocked(id, enabled, expectedInstalledApproval, assertCurrent);
      if (!enabled && 'ok' in result) await afterDisabled?.();
      return result;
    });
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
    // pathExists(fs.access)跟随链接:`<root>/<id>` 被换成 junction 时,下面对
    // `<dir>/.disabled` 的写/删会穿透到安装根之外的目标。判据改用 ghostContentTree 的
    // lstat 分类(与 list()「只有真目录才算安装」同源):不存在(ENOENT→抛错)或非真目录
    // (链接/文件)一律按未装入拒,标记读写不越过安装根边界。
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
    // Re-check immediately before touching the compatibility mirror. This does not
    // replace OS-level handle protection, but prevents a stale initial classification
    // from authorizing a link/file target in the common race window.
    if (!this.isRealDirChildRel(relId)) {
      return { rejection: { code: 'not-installed', reason: `意识 ${identity.ghostId} 未装入` } };
    }
    const marker = path.join(dir, DISABLED_MARKER_FILE);
    // 回滚基准取"镜像先前是否在盘上",不是 receipt.enabled:两者可以背离(旧客户端
    // 只写镜像 → receipt=true + 镜像在,读时合并 = 停用)。按 receipt 回滚会在
    // "启用失败"后把镜像永久丢掉 —— 有效状态从停用静默翻成启用,还带不回来。
    const markerExisted = this.isDisabledMarkerPresentSync(dir);
    // 阶段 1:镜像。两阶段的错误必须分开 —— 镜像写失败时**什么都还没落盘**,
    // 把它报成"已停用"是谎报:重启后按 receipt.enabled=true 原样复活,而用户
    // 以为已经关掉了。停用方向的"必须永远能成功"指的是不被环境卡死在"既不能用
    // 也不能关",不是"任何失败都谎称成功"。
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
    // 阶段 2:receipt。走到这里镜像已确认落盘,catch 里才允许按"镜像已生效"降级。
    if (receiptResult.state === 'approved') {
      try {
        // 启用时验证／重建快照，仍按批准的内容指纹核对。停用只保留已有快照，
        // 不等待快照子进程；由技能对账撤掉落链，下次启用再验证／重建。
        await this.receiptStore.write(
          { ...receiptResult.receipt, enabled },
          { skillSourceDir: dir, requireSkillSnapshot: enabled, relId, assertCurrent },
        );
      } catch (err) {
        if (!enabled) {
          // 停用降级成功的前提是阶段 1 已确认镜像在盘上:list() 的读时合并会把
          // 启停态压成停用(重启后依然),旧客户端也按镜像判 —— 停用已经生效,
          // 如实返回 ok,receipt 留待下次成功写入收敛。
          this.options.log?.warn('ghost disable persisted via mirror only; receipt write failed', {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          this.options.onChanged?.(this.list());
          return { ok: true };
        }
        // 启用方向 fail closed:receipt 没写成就不算启用,镜像原样放回 ——
        // 有效启停态(读时合并)与旧客户端(只认镜像)都回到操作前。
        if (markerExisted) {
          await fs.promises.writeFile(marker, '').catch((rollbackErr) => {
            // 回滚也写不动的终态要可观测:receipt 仍是停用(读时合并 fail closed
            // 不受影响),但只认镜像的旧客户端会把它看成启用 —— 状态不一致,升级
            // error 级,不静默。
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
        // 快照途中准入被撤(账号交接排空或桌面 hold)时,失败只是准入的结果:
        // 镜像已放回,抛出当前具名准入错误,调用方按 hold 拒绝,不笼统报 io。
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

  /**
   * 按清单声明读安装目录里的 icon,转 data URL。未声明 / 文件缺失 / 超限 /
   * 读失败一律返回 null(仅 warn 降级,不拖垮 list)。
   */
  private readInstalledIconDataUrl(dir: string, manifest: GhostManifest): string | null {
    if (manifest.icon === undefined) return null;
    try {
      // 逐段 no-follow 解析(拒符号链接段,判据与技能目录 / locale 同源)+ 单句柄限量读:
      // stat 后再 readFileSync 是两次独立打开,并发方可在其间把 icon 换成指向宿主任意
      // 文件的链接,字节会被包成 dataURL 经 IPC 送进 Renderer。containWithin 堵中间目录链接。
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

  /**
   * 只验不装:读 .cindy → 解包 → 校验清单,返回清单(含 icon data URL),
   * 零副作用。设置页 / 拖入 / 双击三个装入入口都先 inspect，校验通过后
   * 才 install；能力知情面由安装后的插件详情统一展示。
   */
  async inspect(lizFilePath: string, manifestSource?: 'stored-release'): Promise<
    | {
        manifest: GhostManifest;
        /** 包内原始清单，仅供 Main 安全比较。 */
        canonicalManifest: GhostManifest;
        /** v2 声明但当前 Host 未映射的 slot；只用于兼容诊断。 */
        unsupportedLegacySlots: string[];
        trust: GhostTrustInfo;
        packageSha256: string;
        /** SHA-256 of the exact ghost.json entry bytes in this package. */
        rawManifestSha256: string;
        /** Exact normalized shape emitted by the released v0.1.61 v2 validator. */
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

  /** 装入的前半程(读文件 / 解包 / 校验清单),inspect 与 install 共用。 */
  private async parse(lizFilePath: string, manifestSource?: 'stored-release'): Promise<ParsedGhostPackage | { rejection: InstallRejection }> {
    // 1) 读源文件(带体积上限)。stat 后再 readFile 是两次独立打开,期间文件
    // 可被换成超大文件绕过上限——单句柄限量读。允许跟随链接:用户拖入的
    // .cindy 本身可以是链接,防篡改由 expectedPackageSha256 对账负责。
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

    // Always reread the complete, stable source before reuse: a pathname or mtime
    // is not evidence that the package approved before consent is still present.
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

    // 2) 解析 zip + 找 ghost.json(容忍"压缩时多包了一层文件夹"的常见做法)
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
    // 检查/签名/保留文件对账都按原始条目名,解压却按 canonical 路径落盘;
    // 若二者可指向不同文件,恶意包就能「检查一份清单、装入另一份」
    // (如根部放无害 ghost.json,再用 x/../ghost.json 在 staging 里盖掉它)。
    // 读清单之前一刀切拒绝非规范路径,让后续所有按名对账都可信。
    const nonCanonicalEntry = allEntries.find((entry) => hasNonCanonicalZipPath(entry.name));
    if (nonCanonicalEntry) {
      return {
        rejection: { code: 'file-invalid', reason: `压缩包内有非法路径:${nonCanonicalEntry.name}` },
      };
    }

    const prefix = detectSingleTopFolderPrefix(allEntries.map((e) => e.name));
    // ZIP 条目名在检查阶段区分大小写，但 Windows / 默认 macOS 解压落盘不区分。
    // 折叠后撞同一路径会让后写条目覆盖先写条目（包括 ghost.json），必须在
    // 读取清单前整体拒绝。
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
    // 这两个点文件只属于主机：包若能自带它们，就可伪造停用状态或覆盖
    // 签名信任快照。大小写也折叠检查，避免在 Windows/macOS 上撞同一文件。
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

    // 3) 校验清单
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
      // inspect 阶段先用流式解压把总量算清。这样恶意压缩包不能借
      // 签名/图标读取，在“检查上限之前”先撑出一个超大内存块。
      await assertZipUncompressedLimit(allEntries, maxUncompressedBytes);
    } catch (err) {
      return {
        rejection: {
          code: 'file-invalid',
          reason: err instanceof Error ? err.message : String(err),
        },
      };
    }

    // 5) 签名是包级完整性闸：无签名允许但标未验证；一旦带了签名却对不上
    // 任一文件/版本/公钥，直接拒装，不能静默降级成“无签名”。
    const signature = await verifyGhostZipSignatures(
      zip,
      prefix,
      v.manifest,
      trustRegistry,
    );
    if (!signature.ok) {
      return { rejection: { code: 'file-invalid', reason: `签名验证失败:${signature.reason}` } };
    }

    // 4) 清单声明了 icon → 包内必须真有,且不超限(装入前就把账算清,
    //    不留"装完没图标"的哑弹)。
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

    // 5) skill 能力:声明的每个技能目录必须真有 SKILL.md,且 frontmatter 与清单
    //    声明逐字一致——安装事务校验的必须就是 Agent 实际读到的,装入前把账算清。
    //    对未本地化的 v.manifest 校验即可:skill 字段不在本地化白名单
    //    (GhostManifestLocaleResource)内,localizedManifest 与之恒等。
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

    // 5.5) manual:声明目录内只允许普通 Markdown 文件；逐文件限量并严格
    // 校验 UTF-8/二进制内容。入口固定为 MANUAL.md，装入前一次性对账。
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
    // Large bundled CLI archives must not become a long-lived memory cache.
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
      /** The caller will publish after its accompanying state has committed. */
      notify?: boolean;
      /** Main-only provenance: immutable market release or shared installed snapshot, never local authoring. */
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      /** Control points whose permission row the user saw in this confirmation. */
      approvedControlPoints?: readonly string[];
      /** `approval: "auto"` tools whose permission row the user saw in this confirmation. */
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      /** Task engines whose permission row the user saw in this confirmation. */
      approvedHarnesses?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedFileOpenerExtensions?: readonly string[];
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      initiallyEnabled?: boolean;
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      /** Market installs record this so a later reinstall can find the same instance. */
      registrySource?: PluginInstanceSource;
      pluginId?: string | null;
      namespace?: string | null;
      /** The user agreed to reattach the library left under the bare id. */
      reclaimLegacyBareInstance?: boolean;
      /**
       * Synchronous live-authority / cancellation check run immediately before **every**
       * not-yet-committed placement attempt (first try and each transient-error retry).
       */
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
      /** The caller will publish after its accompanying state has committed. */
      notify?: boolean;
      /** Main-only provenance: immutable market release or shared installed snapshot, never local authoring. */
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      /** Control points whose permission row the user saw in this confirmation. */
      approvedControlPoints?: readonly string[];
      /** `approval: "auto"` tools whose permission row the user saw in this confirmation. */
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      /** Task engines whose permission row the user saw in this confirmation. */
      approvedHarnesses?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedFileOpenerExtensions?: readonly string[];
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      initiallyEnabled?: boolean;
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      /** Market installs record this so a later reinstall can find the same instance. */
      registrySource?: PluginInstanceSource;
      pluginId?: string | null;
      namespace?: string | null;
      /** The user agreed to reattach the library left under the bare id. */
      reclaimLegacyBareInstance?: boolean;
      beforePackagePlacement?: () => void;
    },
  ): Promise<{ ghost: InstalledGhost } | { rejection: InstallRejection }> {
    // 装入初始启用态由调用方决定；缺省 true 保持既有调用方语义不变。
    const initiallyEnabled = opts?.initiallyEnabled ?? true;
    // 1–3) 读文件 / 解包 / 校验清单(与 inspect 共用)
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

    // 4) 目标目录冲突检查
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
    const pending = this.receiptStore.readPendingMutationSync(relId);
    if (pending.state === 'valid' && pending.mutation.kind === 'uninstall') {
      if (this.isRealDirChildRel(relId)) return { rejection: STARTUP_UNINSTALL_CLEANUP_PENDING };
      if (!await this.recoverUninstallBeforeInstall(relId, pending.mutation)) {
        return { rejection: { code: 'uninstall-cleanup-pending', reason: '上次插件卸载未完成，请稍后重试安装' } };
      }
    } else if (pending.state !== 'missing') {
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

    // 4.5) 显式指令查重(2026-07-09 Lizi 定案):command 由意识作者自定,
    // 与本机已装意识撞名即拒——不静默改名(确定性),由用户抽离旧的或
    // 作者换名解决。大小写折叠比较,防 /Draw 与 /draw 并存互踩。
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

    // 5) 解压到 staging(zip-slip / zip bomb 防御),全过才切正式目录
    const stagingDir = path.join(
      root,
      `.cindy-installing-${pluginStoragePart(identity)}-${crypto.randomBytes(4).toString('hex')}`,
    );
    const receiptRevision = crypto.randomUUID();
    // receipt 在内容落到 finalDir 之后才创建:技能字节指纹必须从这次批准的内容
    // 目录现算,不能凭空构造。
    let receipt: GhostInstallReceipt | undefined;
    try {
      // 初始沉睡:标记在 staging 阶段就位,rename 后首个广播即沉睡态,
      // 不存在"先启用一帧再熄灯"的跳变(规则 7)。
      await this.extractToStaging(allEntries, prefix, stagingDir, {
        disabled: !initiallyEnabled,
        maxUncompressedBytes: manifest.node
          ? MAX_NODE_UNCOMPRESSED_BYTES
          : MAX_BASIC_UNCOMPRESSED_BYTES,
        trust,
      });
      // 事务标记必须在 rename 动盘**之前**落:否则 rename→写 receipt 之间崩溃会留下
      // "有 finalDir、无 receipt、无 ledger"的目录,与 legacy 安装无法区分,被迁移当
      // 存量批准掉(而崩溃窗口内同权限进程可改写 finalDir 的 manifest)。带 packageSha256
      // 让启动恢复能判定 receipt 是否已提交。
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'install',
        packageSha256,
        receiptRevision,
        ...(clearBuiltinTombstoneOnCommit ? { clearBuiltinTombstone: true } : {}),
      });
      this.untrustedApprovals.add(this.isolationKey(relId));
      try {
        // 取消/有效性检查(beforePackagePlacement)接在每次尚未提交的发布尝试之前:
        // 首次尝试前与每次瞬时错误退避之后都会重查。等待重试期间取消 → 这里抛出,
        // 下面按「没有发布任何字节」清理,不写成功 receipt,插件可重新安装。
        await this.renameManagedDir(
          stagingDir,
          finalDir,
          'install placement',
          manifest.id,
          opts?.beforePackagePlacement,
        );
      } catch (error) {
        // rename 没成功(或发布前检查拒绝)就没有发布任何字节(#5026):此时若留下 install
        // journal 与内存隔离标记,之后每次审批检查都会判 invalid、插件停在停用态,且用户
        // 手工放入目录也没有正常入口恢复。只有 lstat 明确 ENOENT 才能清;目录已出现
        // (rename 半途成功)或 lstat 本身报权限/IO 错误时都保留 journal 交给启动恢复——
        // journal 正是用来阻止无 receipt 的目录被迁移当作存量批准,不能凭"看不见"就清。
        const finalDirAbsent = await fs.promises
          .lstat(finalDir)
          .then(() => false)
          .catch((statError) => (statError as NodeJS.ErrnoException).code === 'ENOENT');
        if (finalDirAbsent) {
          try {
            await this.receiptStore.clearPendingMutation(relId);
            this.untrustedApprovals.delete(this.isolationKey(relId));
          } catch (clearError) {
            // Keep the in-process quarantine while the durable journal remains.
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
          approvedRuntimeDefaultOn: opts?.approvedRuntimeDefaultOn,
          approvedFileOpenerExtensions: opts?.approvedFileOpenerExtensions,
          ...(opts?.observeCapabilityApproved === true && approvedManifest.agent?.observe === true ? {observeCapabilityApproved:true as const} : {}),
          ...(opts?.companionsCapabilityApproved === true && approvedManifest.agent?.companions === true ? { companionsCapabilityApproved: true as const } : {}),
          ...(opts?.checksCapabilityApproved === true && approvedManifest.agent?.checks === true ? { checksCapabilityApproved: true as const } : {}),
          trust,
          // 指纹取自包投影而不是刚发布的 finalDir:发布后被换的字节应当在快照
          // 对账时被拒,而不是被首读钉成批准基线(P0-8)。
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
        await this.receiptStore.write(receipt, { skillSourceDir: finalDir, relId });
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
        // receipt 已就位 = 事务提交,清标记。清失败只多留一份标记,下轮恢复见
        // receipt.packageSha256 与标记相符即判已提交、幂等清理。
        if (!tombstoneClearPending) {
          try {
            await this.receiptStore.clearPendingMutation(relId);
            this.untrustedApprovals.delete(this.isolationKey(relId));
          } catch {
            // Keep quarantine while the durable journal remains.
          }
        } else {
          // The receipt and installed bytes are committed.  The remaining
          // journal only records a deferred builtin tombstone side effect and
          // must not keep an otherwise valid builtin disabled in-process.
          this.untrustedApprovals.delete(this.isolationKey(relId));
        }
      } catch (error) {
        try {
          await fs.promises.rm(finalDir, { recursive: true, force: true });
          await this.receiptStore.clearPendingMutation(relId);
          this.untrustedApprovals.delete(this.isolationKey(relId));
        } catch (rollbackError) {
          // Keep the install journal whenever rollback cannot prove the published
          // directory is gone. Migration treats that journal as a hard block, and
          // startup recovery can finish the cleanup without re-minting approval
          // from uncommitted mutable bytes.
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

  /**
   * 原位更新一个已装意识(装入的姊妹操作,同一 .cindy 契约):
   * - 目标必须已装且 id 一致(装没装以目录为准,与 list 同一事实源);
   * - 唤醒/沉睡状态延续当前值(更新 ≠ 重新授权运行,也不偷偷点亮);
   * - 换目录走「旧目录改名备份 → staging 转正 → 删备份」,任何一步失败
   *   都把旧版原样滚回,不存在"旧的删了新的没就位"的中间态;
   * - 布局位置天然保留(panelKind 由 id 决定,id 未变)。
   * 调用方(IPC 层)负责先熄灯沙箱,更新后由下一次派活/渲染拉起新代码。
   */
  async update(
    lizFilePath: string,
    opts: {
      taskCapabilityApproved?: true;
      targetCapabilityApproved?: true;
      uiCapabilityApproved?: boolean;
      /** The caller will publish after its accompanying state has committed. */
      notify?: boolean;
      /** Main-only provenance: immutable market release or shared installed snapshot, never local authoring. */
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      /** Control points whose permission row the user saw in this confirmation. */
      approvedControlPoints?: readonly string[];
      /** `approval: "auto"` tools whose permission row the user saw in this confirmation. */
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      /** Task engines whose permission row the user saw in this confirmation. */
      approvedHarnesses?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedFileOpenerExtensions?: readonly string[];
      observeCapabilityApproved?: true;
      companionsCapabilityApproved?: true;
      checksCapabilityApproved?: true;
      expectedInstalledApproval: string;
      /** Main-selected instance key; never a renderer-supplied path or a logical namespace address. */
      expectedInstalledInstanceId?: string;
      /** Host-only recovery of a retained market instance overwritten by this bundled source. */
      seededMarketRecovery?: { pluginId: string; sourceDir: string };
      expectedPackageSha256?: string;
      trustOverride?: GhostHostTrustOverride;
      installOrigin?: 'manual' | 'agent-forge';
      namespace?: string | null;
      sourceStateArchiveId?: string;
      /** Acquire the existing credential lock only after entering the mutation lane. */
      withCredentialMutation?: <T>(operation: () => Promise<T>) => Promise<T>;
      /** Host-only official market transition; package authors cannot request this. */
      simulatorPreviousRelId?: string;
      simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
      beforePackageCommit?: () => GhostPackageCommitPreparation | void;
      /** 目录换位完成后、任何通知或运行时收尾前触发。 */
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
      /** The caller will publish after its accompanying state has committed. */
      notify?: boolean;
      /** Main-only provenance: immutable market release or shared installed snapshot, never local authoring. */
      manifestSource?: 'stored-release';
      delegationCapabilityApproved?: true;
      /** Control points whose permission row the user saw in this confirmation. */
      approvedControlPoints?: readonly string[];
      /** `approval: "auto"` tools whose permission row the user saw in this confirmation. */
      approvedAutoTools?: readonly string[];
      approvedCindyModelActions?: readonly string[];
      /** Task engines whose permission row the user saw in this confirmation. */
      approvedHarnesses?: readonly string[];
      approvedRuntimeDefaultOn?: boolean;
      approvedFileOpenerExtensions?: readonly string[];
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
      simulatorPreviousRelId?: string;
      simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
      /** 新目录已换位、旧目录仍可回滚时执行；抛错会恢复旧版本。 */
      beforePackageCommit?: () => GhostPackageCommitPreparation | void;
      /** 目录换位完成后、任何通知或运行时收尾前触发。 */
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
    // Updating an existing instance must retain its physical directory and data
    // key, including legacy installs whose receipt was rewritten by an old client.
    // The retained namespace selects an address; it does not authorize new capabilities.
    const selectedInstance = opts.expectedInstalledInstanceId === undefined ? undefined
      : this.syncInstanceRegistry().instances[opts.expectedInstalledInstanceId];
    if (opts.expectedInstalledInstanceId !== undefined &&
        (this.instanceRegistryService.isBlocked() || !selectedInstance?.active ||
          selectedInstance.instanceKey !== opts.expectedInstalledInstanceId ||
          selectedInstance.ghostId !== manifest.id ||
          !isValidPluginInstallRelId(selectedInstance.contentRelId) ||
          // An unlabeled pending instance may only retain that unknown state;
          // an explicit root/org request cannot claim it by its directory key.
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
    if (archiveId !== undefined &&
        (!isValidGhostSourceStateArchiveId(archiveId) || archiveId === fromPart ||
          !this.options.onArchiveSourceState)) {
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
      // A retained namespace is an address, not an approval. Only the actual
      // root seed may be replaced through this recovery path; the incoming
      // market package still requires the normal consent and SHA checks.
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
    // 来源描述的是本次明确选择的装入通道，而不是 id 的永久资格。手动更新
    // 不继承旧 Forge 来源，否则新增 OIDC host 可绕过 Forge 的窄确认。
    const installOrigin = opts.installOrigin;
    const retainedSimulatorRelId = previousRelId ??
      (approvalResult.state === 'approved' ? approvalResult.receipt.simulatorPreviousRelId : undefined);
    // 延续当前唤醒/沉睡状态。旧安装尚无 receipt 时，重新安装仍采用原
    // `.disabled` 镜像；损坏 receipt 一律保持停用。
    const enabled =
      approvalResult.state === 'approved'
        ? // 读时合并后的有效值:receipt 可能因状态根短暂不可写而停在陈旧的 enabled=true,
          // 用户的停用镜像不能被一次更新静默冲掉。
          this.effectiveEnabled(sourceDir, approvalResult.receipt.enabled)
        : approvalResult.state === 'legacy-unapproved'
          ? !this.isDisabledMarkerPresentSync(sourceDir)
          : false;

    // 指令查重同 install,但豁免自己(新版本沿用/改名自己的指令都合法)。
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

    // 事务标记在两次 rename 动盘**之前**落:staging→final 之后、写 receipt 之前崩溃会
    // 留下"新字节 + 旧 receipt";恢复器旧逻辑(final 在位就删 backup)会把它固化成"按旧
    // 批准跑新代码"。标记带本次 packageSha256 + backup 目录名,让恢复能判定 receipt 是否
    // 已提交:未提交则回滚到 backup。
    const receiptRevision = crypto.randomUUID();
    try {
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        receiptRevision,
        phase: 'prepared',
        ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
        ...(archiveId !== undefined ? { sourceStateArchiveId: archiveId } : {}),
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
    // The durable update journal is the start of the live transaction, not just
    // a restart-recovery hint.  Quarantine the id before the first directory
    // exchange so concurrent list/spawn/host calls cannot project the old
    // receipt onto the new finalDir while the new receipt and skill snapshot
    // are still being committed.
    this.untrustedApprovals.add(this.isolationKey(relId));
    this.untrustedApprovals.add(this.isolationKey(sourceRelId));
    const clearUpdateQuarantineAfterRollback = async (): Promise<void> => {
      try {
        if (previousRelId) await this.receiptStore.remove(relId);
        await this.receiptStore.clearPendingMutation(relId);
        this.untrustedApprovals.delete(this.isolationKey(relId));
        this.untrustedApprovals.delete(this.isolationKey(sourceRelId));
      } catch {
        // Keep the in-process quarantine if the journal cannot be cleared;
        // restart recovery must see the marker before authorization resumes.
      }
    };
    // 换目录:旧版先挪去备份位,新版 rename 失败即滚回,保证任何时刻都有一份完整版本在位。
    try {
      await this.renameManagedDir(sourceDir, backupDir, 'update backup', manifest.id);
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await clearUpdateQuarantineAfterRollback();
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }
    // Advance the durable phase after the old directory is safely in backup. If
    // this write is interrupted, recovery can infer the same state from the
    // presence of the backup and will never treat a pre-rename final as new code.
    await this.receiptStore
      .writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        receiptRevision,
        phase: 'backed-up',
        ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
        ...(archiveId !== undefined ? { sourceStateArchiveId: archiveId } : {}),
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
      await this.renameManagedDir(stagingDir, finalDir, 'update placement', manifest.id);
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
      // 只有回滚成功时才能清标记。回滚失败必须保留 journal，让下次启动继续收敛；
      // 清掉它会让 orphan-backup 启发式把新字节与旧 receipt 固化在一起。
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
    // Durable side effects (currently OAuth client migration) join the package
    // transaction after the new manifest is in place but before its receipt is
    // committed. Later failures compensate both this side effect and the
    // directory swap; either rollback failure keeps journal + quarantine.
    let packageCommitPreparation: GhostPackageCommitPreparation | undefined;
    let archiveAttempted = false;
    let archiveCompleted = false;
    let receipt: GhostInstallReceipt;
    try {
      if (archiveId !== undefined) {
        archiveAttempted = true;
        await this.options.onArchiveSourceState!(fromPart, archiveId);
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
        // 已批准节点随同一实例延续(仍声明的才保留，receipt 构造时按新 manifest 过滤)；
        // 本次确认新显示的节点并入。换源归档(archiveId)不继承旧批准。
        approvedControlPoints: [
          ...(opts.approvedControlPoints ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedControlPoints ?? [] : []),
        ],
        // 免确认工具同口径：同实例延续已批准项，本次确认新显示的并入，换源不继承。
        approvedAutoTools: [
          ...(opts.approvedAutoTools ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedAutoTools ?? [] : []),
        ],
        approvedCindyModelActions: [
          ...(opts.approvedCindyModelActions ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved' ? approvalResult.receipt.approvedCindyModelActions ?? [] : []),
        ],
        // 执行引擎同口径：同实例延续已批准 id(按新 manifest 过滤)，本次确认新显示的并入，换源不继承。
        approvedFileOpenerExtensions: [
          ...(opts.approvedFileOpenerExtensions ?? []),
          ...(archiveId === undefined && approvalResult.state === 'approved'
            ? approvalResult.receipt.approvedFileOpenerExtensions ?? [] : []),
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
        // 同 install:指纹取自包投影,发布后的目录漂移在快照对账时 fail closed(P0-8)。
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
      await this.receiptStore.write(receipt, { skillSourceDir: finalDir, relId });
    } catch (err) {
      let archiveRestored = !archiveAttempted;
      if (archiveCompleted && archiveId !== undefined) {
        try {
          await this.options.onArchiveSourceState!(archiveId, fromPart);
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
      if (sideEffectRolledBack) {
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
        // Preserve the normal interrupted-update shape (new final + old backup)
        // when the side effect cannot be compensated. Startup first restores the
        // old package from this journal, then OAuth reconciliation can safely
        // restore only accounts tagged for that rolled-back client transition.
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
    // receipt 已就位 = 事务提交,先完成已提交归档的幂等清理再清标记并回收 backup;
    // 任一步失败均保留 journal 与 quarantine,重启或 DB 就绪后幂等重试。
    try {
      if (archiveId !== undefined && this.options.onCommittedSourceArchive) {
        await this.options.onCommittedSourceArchive(archiveId);
      }
      if (previousRelId) await this.receiptStore.remove(previousRelId);
      await this.receiptStore.clearPendingMutation(relId);
      this.untrustedApprovals.delete(this.isolationKey(relId));
      this.untrustedApprovals.delete(this.isolationKey(sourceRelId));
    } catch {
      // Keep quarantine while the durable journal remains; recovery retries it.
    }
    try {
      packageCommitPreparation?.commit();
    } catch (err) {
      // Receipt and package bytes are already committed. Notification failure
      // must not report a false update rollback to the caller.
      this.options.log?.warn('ghost update side-effect commit notification failed', {
        id: manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {});

    const ghost: InstalledGhost = {
      manifest,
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
    // The provisioner supplies its exact target. Keep legacy callers compatible.
    return installedRelId ?? (this.isRealDirChildRel(id) ? id
      : this.isRealDirChildRel(rootRelId) ? rootRelId : id);
  }

  /**
   * 随包种子已经由 provisioning 层逐字节对账后，为其建立 Host 安装验证状态。
   * 该入口不得用于市场包或任意本地目录；id 必须落在注入的
   * 随包种子清单里(`isTrustedBundledId`)。
   *
   * `markerEnabled` 是安装目录 `.disabled` 兼容镜像的读数,**只往停用方向合并,
   * 不往启用方向翻**:receipt 才是授权事实,镜像文件可被外部因素移除(AV 隔离
   * 恢复/同步冲突解析/手动清理),拿它覆写 receipt 会让用户显式停用的插件在下一轮
   * 对账被静默重新启用 —— 无用户操作、无审计,且带 skill 能力的插件会随之重新挂进全局
   * 技能链。反方向(镜像说停用、receipt 说启用)必须照办:停用是安全方向,而且
   * 旧客户端只会写镜像文件。重新启用只有用户显式 `setEnabled(true)` 一条路。
   */
  private async publishTrustedBundledSeedUnlocked(
    id: string,
    sourceDirInput: string,
    options: {
      disabled: boolean;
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
        await this.receiptStore.writePendingMutation(relId, { kind: 'install', packageSha256 });
        this.untrustedApprovals.add(this.isolationKey(relId));
        await this.renameManagedDir(stagingDir, finalDir, 'seed install placement', id);
        return;
      }

      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        phase: 'prepared',
      });
      this.untrustedApprovals.add(this.isolationKey(relId));
      await this.renameManagedDir(finalDir, backupDir, 'seed update backup', id);
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'update',
        packageSha256,
        backupDirName: path.basename(backupDir),
        phase: 'backed-up',
      });
      await this.renameManagedDir(stagingDir, finalDir, 'seed update placement', id);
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
          // Keep the journal for startup recovery when rollback cannot complete now.
        }
      } else if (backupKind === null && publishedKind === null) {
        try {
          await this.receiptStore.clearPendingMutation(relId);
          this.untrustedApprovals.delete(this.isolationKey(relId));
        } catch {
          // Keep the in-process quarantine while the journal remains.
        }
      }
      throw error;
    }
  }

  async approveTrustedBundledInstall(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string },
  ): Promise<boolean> {
    return this.runExclusiveMutation((mutation) =>
      mutation.approveTrustedBundledInstall(manifest, markerEnabled, options),
    );
  }

  private async approveTrustedBundledInstallUnlocked(
    manifest: GhostManifest,
    markerEnabled: boolean,
    options: { sourceDir: string; installedRelId?: string },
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
    // v2 作者清单仍带 slots，进入运行时后则会被投影成直接能力字段。批准链只比较、
    // 持久化规范化结果，避免同一份 v2 清单因作者格式和运行时格式不同而被误判为扩权。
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
    // priorEnabled 直接读盘上的 receipt 而不是 readApproval 的投影:进程内隔离态的
    // receipt 不可作授权事实,但"曾经停用"这个位只用于往下拉,是 fail closed 方向,
    // 采纳它只会更保守 —— 否则"隔离 + 镜像同时丢失"的组合会让自愈把插件带回启用。
    const persisted =
      current.state === 'approved' ? current : this.receiptStore.read(relId);
    const priorEnabled = persisted.state === 'approved' ? persisted.receipt.enabled : undefined;
    const enabled = priorEnabled === undefined ? markerEnabled : markerEnabled && priorEnabled;
    if (enabled !== markerEnabled) {
      // receipt 钉着停用而镜像丢了:把 `.disabled` 补写回去,守住"回滚到旧客户端时
      // 按镜像判启停"的降级承诺。写不进不影响批准事实,receipt 仍是权威。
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
      // Receipt equality is not enough for a no-op: the skill snapshot is a
      // separately materialized authorization projection and may have been
      // deleted or modified by an external cleanup/sync process. Re-enter the
      // normal receipt writer when the derived snapshot is unhealthy so the
      // immutable bundled seed can rebuild it without user action.
      const snapshotHealthy =
        (approvedManifest.skill?.items.length ?? 0) === 0 ||
        (await this.receiptStore.skillSnapshotMatchesReceipt(
          current.receipt,
          this.receiptStore.skillSnapshotRoot(relId, current.receipt.revision),
        ));
      if (!snapshotHealthy) {
        // Snapshot repair must persist the same one-way disabled merge as the
        // healthy-snapshot path. Otherwise deleting the compatibility marker
        // after this early return could silently re-enable the plugin.
        await this.receiptStore.write(
          {
            ...current.receipt,
            enabled,
          },
          { skillSourceDir: sourceDir, relId },
        );
        await this.finishTrustedBundledPublish(relId, pendingPublish);
        this.untrustedApprovals.delete(this.isolationKey(relId));
        return true;
      }
      if (current.receipt.enabled !== enabled) {
        await this.receiptStore.write(
          {
            ...current.receipt,
            enabled,
          },
          { skillSourceDir: sourceDir, relId },
        );
        await this.finishTrustedBundledPublish(relId, pendingPublish);
        this.untrustedApprovals.delete(this.isolationKey(relId));
        return true;
      }
      await this.finishTrustedBundledPublish(relId, pendingPublish);
      // Receipt already matches the immutable seed — no write needed,
      // but the process-internal untrusted approval quarantine from
      // publishTrustedBundledSeed must still be cleared.  The other
      // two branches (full write and enabled toggle) both clear it;
      // without it here, the no-op path leaves the plugin quarantined
      // until the next restart (P1, PRRT_kwDOTgdRUs6YcxiH).
      this.untrustedApprovals.delete(this.isolationKey(relId));
      return false;
    }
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
        // 随包种子由 Cindy 自己发布，声明的控制节点与免确认工具视为已随版本批准。
        approvedControlPoints: approvedManifest.subscribe?.hooks?.filter(point => !isGhostRuntimeControlPoint(point)) ?? [],
        approvedAutoTools: declaredAutoApproveTools(approvedManifest),
        approvedCindyModelActions: current.state === 'approved' ? current.receipt.approvedCindyModelActions : undefined,
        // 随包种子与控制节点同口径：Cindy 自己发布，声明的执行引擎随版本视为已批准。
        approvedHarnesses: declaredGhostHarnesses(approvedManifest).map((harness) => harness.id),
        // 「对本机所有任务默认生效」不由发行方代批：它让插件读取、改写每个任务的模型请求，
        // 必须由用户本人在安装／更新确认里同意。随包种子只带声明，不带同意。
        approvedFileOpenerExtensions: approvedManifest.fileOpener?.extensions,
        ...(current.state === 'approved' && current.receipt.observeCapabilityApproved === true &&
          approvedManifest.agent?.observe === true ? { observeCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.companionsCapabilityApproved === true &&
          approvedManifest.agent?.companions === true ? { companionsCapabilityApproved: true as const } : {}),
        ...(current.state === 'approved' && current.receipt.checksCapabilityApproved === true &&
          approvedManifest.agent?.checks === true ? { checksCapabilityApproved: true as const } : {}),
        ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
        namespace: null,
      }),
      { skillSourceDir: sourceDir, relId },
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

  /**
   * 撤销 Host 批准。**契约是"调用返回后该插件一定不再被授权运行"**：正常路径删掉
   * receipt 与技能快照；删不掉(状态根不可写等)时退回进程内隔离，不把失败原样抛给
   * 调用方去自己 fail closed —— 那正是上一版留下 fail-open 的地方。
   */
  async removeInstallApproval(id: string): Promise<boolean> {
    return this.runExclusiveMutation((mutation) => mutation.removeInstallApproval(id));
  }

  private async removeInstallApprovalUnlocked(id: string): Promise<boolean> {
    try {
      await this.receiptStore.remove(id);
      this.untrustedApprovals.delete(this.isolationKey(id));
      return true;
    } catch (err) {
      this.untrustedApprovals.add(this.isolationKey(id));
      // 这行是"插件已转进程内隔离"的唯一可观测信号,不能因为注入的 logger 没实现
      // error 就静默丢掉 —— 退化到 warn。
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
      // 逐段解析:只 lstat 最终段挡不住"中间段被换成链接"——那会把插件目录之外的
      // JSON 读成已批准的界面文案钉进 receipt。判据与技能目录同源。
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

  /** 解压 zip 条目到 staging 目录(install / update 共用;含 zip-slip / bomb 防御)。 */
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
      if (relName.length === 0) continue; // 顶层包裹文件夹本身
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
      // 签名与 mode 的关系是**有意如此**,别当成漏改:statement 只覆盖
      // (path, sha256, bytes),mode 不在其中,所以归档 mode 属未认证元数据。
      // 仍然采纳它,是因为在 `installedFileModeFromZip` 的钳位之后,能篡改包
      // 字节的攻击者只剩下「翻转 r / x 位」:内容改不了、文件增删不了(白名单
      // + 逐文件哈希)、特殊位剥掉、group/other 写位钳掉、owner 读写强制保留。
      // 去掉 +x 只是他本来就能造成的可用性破坏(改坏一字节即验签失败);加上
      // +x 作用在他无法选择内容的文件上,而执行流指向哪个文件由签名覆盖的
      // manifest 与插件自身代码决定 —— 拿不到代码执行。若日后有任何逻辑开始
      // 依赖 mode 做安全判断,这个前提就失效,届时须把归一化 mode 签进 statement。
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

  /**
   * 卸下一个意识(删除其目录;布局树里的位置记录由布局引擎保留)。
   *
   * Host 需要在内置意识卸载后先写 tombstone，再向 renderer 发布一份
   * 已安装 + 可恢复相互一致的快照。notify=false 只延后广播，不改变卸载语义。
   */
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
    this.untrustedApprovals.delete(this.isolationKey(relId));
  }

  /** File delivery can encounter the old package before choosing install or update. */
  startupUninstallRejection(relId: string): InstallRejection | undefined {
    if (!isValidPluginInstallRelId(relId)) return;
    const pending = this.receiptStore.readPendingMutationSync(relId);
    if (pending.state === 'valid' && pending.mutation.kind === 'uninstall' && this.isRealDirChildRel(relId)) {
      return STARTUP_UNINSTALL_CLEANUP_PENDING;
    }
  }

  /** Replay the previous uninstall in the install's existing mutation lane.
   * The incoming package still requires its own installation approval. */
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
      this.untrustedApprovals.add(this.isolationKey(relId));
      const fromPart = this.prepareInterruptedUninstall(relId, marker);
      assertCurrent();
      // Unlike constructor recovery, this path can wait for the snapshot worker.
      await this.receiptStore.remove(relId);
      assertCurrent();
      if (this.receiptStore.readForRecovery(relId).state !== 'missing') return false;
      if (fromPart !== undefined && !await this.cleanupUninstallSourceState(relId, fromPart, assertPackageAbsent)) {
        return false;
      }
      assertCurrent();
      if (this.receiptStore.readForRecovery(relId).state !== 'missing') return false;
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
    const relId = this.resolvePhysicalRelId(id) ?? pluginInstallRelId(identity);
    const dir = this.contentPath(relId);
    const pending = this.receiptStore.readPendingMutationSync(relId);
    const existingUninstall = pending.state === 'valid' && pending.mutation.kind === 'uninstall'
      ? pending.mutation : null;
    if (pending.state !== 'missing' && !existingUninstall) {
      this.untrustedApprovals.add(this.isolationKey(relId));
      return { rejection: { code: 'io', reason: '意识正在恢复，请稍后重试' } };
    }
    if (!this.isRealDirChildRel(relId)) {
      return { rejection: { code: 'not-installed', reason: `意识 ${identity.ghostId} 未装入` } };
    }
    // 顺序是安全要点:先撤批准(receipt + 快照 + 隔离),再删内容目录。反过来(旧写法)
    // 若崩在两步之间,会留下"孤立 approved receipt + 目录暂缺";之后同 id 路径被恢复/
    // 同权限进程新建目录时,list() 会拿这份陈旧 receipt 授权那个目录(manifest/slots/
    // trust 全来自 receipt),等于卸载过的插件被"借尸还魂"。事务标记让崩溃后的启动恢复
    // 把这次卸载收尾干净。
    const builtinTombstone = existingUninstall ? existingUninstall.builtinTombstone === true :
      options.recordBuiltinTombstone !== false && identity.namespace === null &&
      this.options.isTrustedBundledId?.(identity.ghostId) === true;
    const cleanupPrivateState = options.cleanupPrivateState === true || existingUninstall?.privateStateStoragePart !== undefined;
    if (cleanupPrivateState && !this.options.onUninstallSourceState) {
      return { rejection: { code: 'io', reason: 'Plugin uninstall cleanup is unavailable' } };
    }
    // A renamed installation may keep the old storage key. Record it before
    // removing the receipt so recovery needs neither the receipt nor the registry.
    const fromPart = existingUninstall?.privateStateStoragePart ??
      (this.options.onUninstallSourceState ? this.storageKeyForContent(relId) : '');
    options.assertCurrent?.();
    const previouslyQuarantined = this.untrustedApprovals.has(this.isolationKey(relId));
    if (!existingUninstall || (cleanupPrivateState && existingUninstall.privateStateStoragePart === undefined)) {
      await this.receiptStore.writePendingMutation(relId, {
        kind: 'uninstall',
        ...(builtinTombstone ? { builtinTombstone: true } : {}),
        ...(cleanupPrivateState ? { privateStateStoragePart: fromPart } : {}),
      });
    }
    this.untrustedApprovals.add(this.isolationKey(relId));
    if (builtinTombstone) {
      try {
        if (!this.options.recordBuiltinTombstone) {
          throw new Error('builtin uninstall has no tombstone writer');
        }
        this.options.recordBuiltinTombstone(identity.ghostId);
      } catch (err) {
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
    // 走同一个撤销入口:成功即清掉隔离记录,失败由该入口转进程内隔离并记日志。撤批准
    // 在删目录之前 —— 即便随后删目录失败/崩溃,也不会留下"目录在 + 旧 receipt 授权"。
    const approvalRemoved = await this.removeInstallApprovalUnlocked(relId);
    if (this.options.onUninstallSourceState) this.untrustedApprovals.add(this.isolationKey(relId));
    let cleanupComplete = true;
    try {
      if (this.options.onUninstallSourceState) cleanupComplete = await this.cleanupUninstallSourceState(relId, fromPart);
      await fs.promises.rm(dir, { recursive: true, force: true });
    } catch (err) {
      // 批准已撤、标记还在:插件此刻已 fail closed(list 无 receipt → legacy-unapproved),
      // 下次启动恢复据标记把残留目录删净。如实报 io,不假装卸载完成。
      return {
        rejection: { code: 'io', reason: err instanceof Error ? err.message : String(err) },
      };
    }
    // Keep the journal after package removal until approval and private state
    // cleanup both finish. Replay must settle the old instance before reinstall.
    if (!cleanupComplete) {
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
    if (options.notify !== false) this.options.onChanged?.(this.list());
    return { ok: true };
  }
}

/** staging 期的"内容不合格"错误(与环境 IO 错误区分,映射 file-invalid)。 */
class InstallExtractError extends Error {}

function approvalTokenFor(result: GhostInstallReceiptReadResult): string {
  return result.state === 'approved'
    ? ghostInstallApprovalToken({
        state: 'approved',
        revision: result.receipt.revision,
      })
    : ghostInstallApprovalToken({ state: result.state });
}

/** 流式读取 zip 单条目；超过上限立刻停流，不先分配整个恶意条目。 */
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

/** 流式核对整个包的真实解压总量；JSZip 同时会校验声明大小与真实输出一致。 */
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

/** 把 JSZip 的 Node 流收成 Promise，并保证回调抛错时终止继续解压。 */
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

/** icon 字节 → data URL(扩展名白名单已由清单校验保证,mime 不命中返回 null 兜底)。 */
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

/**
 * legacy backfill 的错误分类:**带 errno 且非 ENOENT** = 瞬时环境故障
 * (EACCES/EBUSY/EIO/ENOSPC…,状态根写不动、文件被占等),应下次启动自动重试,不能
 * 记进 completed 台账的 failedIds 永久封死(§5 瞬时故障自动重试)。无 errno 的校验错
 * (manifest 不合法、技能目录含链接、locale 装入后损坏)与 ENOENT(声明文件缺失 = 内容
 * 状态)是**确定性**内容无效,fail closed 走每插件恢复 UI。
 *
 * 前提:`backfillLegacyApproval` 及其调用链对 fs 错误原样传播、保留 errno —— 一旦某处
 * 把它包成不带 code 的 `new Error()`,瞬时故障就会被误判成确定性 failed(本函数的判据
 * 就落空了),这正是被修掉的 P1。
 */
function isTransientBackfillError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code !== 'ENOENT';
}

/** Copy a bundled seed without following links; dot entries are Host state and are skipped. */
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

/**
 * 安装目录内容指纹(`packageSha256`,审计用的漂移检测器,不作授权判据)。
 *
 * 遍历、类型判定与指纹格式全部取自 `ghostContentTree`,与技能指纹
 * `hashApprovedSkillContent`、随包种子指纹 `fingerprintDirContent` 同一份实现;
 * 这里的显式策略是"点开头条目不算内容、非普通条目一律拒"。跟随链接在这条路径上
 * 最多多写一次批准、不构成绕过,判据对齐是因为"同一判据散落多处且各处不一致"
 * 本身就是缺陷温床。
 */
async function hashApprovedDirectory(root: string): Promise<string> {
  const tree = await collectGhostContentFiles(root, {
    dotEntries: 'skip',
    nonRegular: 'throw',
    label: 'bundled Plugin',
  });
  return hashGhostContentFiles(root, tree.files, tree.rootIdentity);
}

/**
 * 检测所有条目是否都在同一个顶层文件夹下(用户右键压缩常见形态),
 * 是则返回该前缀(含尾部 /),否则返回空串。
 */
function detectSingleTopFolderPrefix(names: string[]): string {
  let top: string | null = null;
  for (const name of names) {
    const normalized = name.replace(/\\/g, '/');
    const slash = normalized.indexOf('/');
    if (slash <= 0) return ''; // 根部就有文件 → 没有统一包裹层
    const first = normalized.slice(0, slash);
    if (top === null) top = first;
    else if (top !== first) return '';
  }
  return top === null ? '' : `${top}/`;
}

/**
 * 非规范 zip 条目路径:绝对路径、盘符、`.`/`..` 段或空段(`a//b`)。
 * 这些名字解析(canonical)后可与原始名指向不同文件,必须整包拒绝。
 * 目录条目的尾部 `/` 是 zip 的合法形态,不算空段。
 */
function hasNonCanonicalZipPath(name: string): boolean {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return true;
  const segments = normalized.split('/');
  return segments.some(
    (seg, i) => seg === '.' || seg === '..' || (seg === '' && i !== segments.length - 1),
  );
}

/** 防 zip-slip:解压目标必须严格落在 dest 内部(不含 dest 本身),越界返回 null。 */
function safeJoin(dest: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(dest, normalized);
  const rel = path.relative(path.resolve(dest), resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}
