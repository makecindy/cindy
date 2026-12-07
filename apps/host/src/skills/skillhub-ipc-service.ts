import os from 'node:os';
import { createSkillhubInstall } from './skillhub-install.js';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { inspectSkillInstallRoot, installIdentity } from '../../../desktop/src/main/skillhub/installStage.js';
import { resolveImportInstallPath } from '../../../desktop/src/main/skillhub/importLocalSkill.pure.js';
import { createSkillhubUninstall } from './skillhub-uninstall.js';
import { assertNativeSkillTrashTarget } from '../../../desktop/src/main/skillhub/nativeTrash.js';
import fs from 'node:fs';
import path from 'node:path';
import { addAbortListener } from 'node:events';
import { stripWindowsLongPathPrefix } from '../../../desktop/src/shared/workingDir.js';
import type { ApprovedPluginSkillSnapshot } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { Maker } from '@cindy/maker-core';
import type { createHostServerApi } from '../server-api.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import type { SkillhubMarketFetcher, SkillhubMarketService } from '../../../desktop/src/main/skillhub/marketService.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { runWithManagedSkillsRequestScope } from '../../../desktop/src/main/maker-host/managedSkillsCore.js';
import { builtInSkillDescriptors } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isCindyLearnSkillEnabledForListing, setCindySkillEnabled } from '../../../desktop/src/main/skillhub/activationPreferences.js';
import { listAllowedSkillhubProjectRoots, listAllowedSkillhubProjectRootsSync } from '../../../desktop/src/main/skillhub/allowedProjectRoots.js';
import { tryAcquireSkillInstallLock } from '../../../desktop/src/main/skillhub/installLock.js';
import { inspectLocalSkillTarget, isPluginManagedSkillPath } from '../../../desktop/src/main/skillhub/localSkillTarget.js';
import { isExistingSkillPathGranted, readSkillRawFile, renameLocalSkill, scanAllSkills, writeSkillFile, type ProjectInput, type Skill } from '../../../desktop/src/main/skillhub/scanner.js';
import { isPathWithin } from '../../../desktop/src/main/skillhub/skillPathPolicy.js';
import { physicalIdentity, physicalIdentityFromDevIno, prepareSkillScanGrants, projectRootKey, validateRequestedProjects, type SkillScanGrantInput, type SkillScanGrants } from '../../../desktop/src/main/skillhub/skillScanGrants.js';
import { listUninstallCleanups } from '../../../desktop/src/main/skillhub/uninstallJournal.js';
import { reconcileMineRegistry, type ReconcileMineRegistryItem } from '../../../desktop/src/main/skillhub/reconcileMineRegistry.js';
import { skillhubCatalogKey } from '../../../desktop/src/shared/skillhubCatalog.js';
import { getLocalSkillUsageDiagnosisContext, getLocalSkillUsageSummary, refreshLocalSkillUsageAnalytics, requestLocalSkillUsageAnalyticsRefresh, type SkillUsageRefreshOptions } from '../../../desktop/src/main/skillhub/usageIndexer.js';

import type { NativeTrashRequest } from '../../../desktop/src/main/skillhub/nativeTrash.js';
export type NativeUninstallInput = NativeTrashRequest;

interface SkillhubPorts {
  installDownload?: Parameters<typeof createSkillhubInstall>[0]['download'];
  installProgress?: Parameters<typeof createSkillhubInstall>[0]['progress'];
  registerInstallRecovery?(recover: ReturnType<typeof createSkillhubInstall>['recover'], drain: () => Promise<void>): void;
  canUseInstallCloud?(): boolean;
  readCloudUserId?(): string | null;
  registerUninstallRecovery?(recovery: ReturnType<typeof createSkillhubUninstall>['recover']): void;
  onUninstallRecoveryError?(error: unknown): void;
  registerUninstallHandoff?(handoff: ReturnType<typeof createSkillhubUninstall>['handoff'], isDraining: ReturnType<typeof createSkillhubUninstall>['isDraining']): void;
  uninstallSchedule?: Parameters<typeof createSkillhubUninstall>[0]['schedule'];
  uninstallNow?: () => number;
  getProjectSkillMaker?(): Pick<Maker, 'listAgentSkills'> | undefined;
  getMaker(): Parameters<typeof scanAllSkills>[1];
  getManagedSkillRoots(): readonly string[];
  verifySkillSnapshot?(snapshot: ApprovedPluginSkillSnapshot): Promise<boolean>;
  isOwnerCurrent?(owner: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
  assertWritable(): void;
  profileHoldGeneration(): number;
  onUsageRefreshed(owner: HostIpcHandlerContext['owner']): void;
  onLocalStateChanged(owner: HostIpcHandlerContext['owner']): void;
  getBuiltInSkills?: () => ReturnType<typeof builtInSkillDescriptors>;
  getProjectRoots?: typeof listAllowedSkillhubProjectRoots;
  getProjectRootsSync?: typeof listAllowedSkillhubProjectRootsSync;
  usageDiscovery?: SkillUsageRefreshOptions;
}

export function createSkillhubMarketFetcher(
  request: ReturnType<typeof createHostServerApi>,
  endpoint: () => string | undefined,
): (ctx: HostIpcHandlerContext) => SkillhubMarketFetcher {
  return ctx => (route, options) => request(route, {
    ...options,
    signal: options?.signal ? AbortSignal.any([ctx.signal, options.signal]) : ctx.signal,
    // These reads can run while another process owns the profile. A 401 must
    // not turn a browse request into a credential or session mutation.
    skipAutoRefresh: true,
    skipSessionInvalidation: true,
    logLabel: '/api/skills-hub',
    beforeDispatch: options?.beforeDispatch,
    baseUrl: () => {
      const base = endpoint();
      if (!base) throw new ServerApiError('UNSUPPORTED_CAPABILITY', 0, 'Cindy Skill Hub is not configured for this environment');
      return base;
    },
  });
}

function isCurrentOwner(owner: HostIpcHandlerContext['owner']): boolean {
  const now = getActiveDataOwnerPushStamp();
  return now.dataOwnerId === owner.dataOwnerId && now.ownerGeneration === owner.ownerGeneration;
}

function guardInstallCompatibilityLink(alias: string, target: string) {
  const parent = path.dirname(alias);
  const discovery = path.dirname(parent);
  const read = () => fs.lstatSync(alias, { bigint: true, throwIfNoEntry: false });
  const link = read();
  if (!link?.isSymbolicLink() || !link.ino) return undefined;
  const parentIdentity = installIdentity(parent, true);
  const discoveryIdentity = installIdentity(discovery, true);
  const pointsToTarget = () => projectRootKey(path.resolve(parent,
    stripWindowsLongPathPrefix(fs.readlinkSync(alias)))) === projectRootKey(target);
  if (!parentIdentity || !discoveryIdentity || !pointsToTarget()) return undefined;
  return () => {
    const current = read();
    if (!current?.isSymbolicLink() || current.ino !== link.ino || current.dev !== link.dev
      || current.birthtimeNs !== link.birthtimeNs || installIdentity(parent, true) !== parentIdentity
      || installIdentity(discovery, true) !== discoveryIdentity || !pointsToTarget()) {
      throwIpcError('PRECONDITION_FAILED', 'Skill compatibility link changed');
    }
  };
}

/** Some volumes report dev/ino 0 for every file; two zeros cannot identify the same entity. */
function hasDistinguishableIdentity(dev: string, ino: string): boolean {
  return !((dev === '0' || dev === '') && (ino === '0' || ino === ''));
}

/** Catalog keys of the skills this scan granted, i.e. the ones a reconcile can refer to. */
function scannedCatalogKeys(grants: SkillScanGrants): Set<string> {
  const keys = new Set<string>();
  for (const record of grants.records) {
    const { skill } = record;
    keys.add(skillhubCatalogKey(skill.registrySkillName ?? skill.name, skill.registryEntry?.catalogScope));
  }
  return keys;
}

function ownerPathPolicy(ownerId: string | null) {
  if (!ownerId) throwIpcError('OWNER_CHANGED', 'Skill request belongs to an inactive account');
  const normalized = (source: string) => path.resolve(process.platform === 'win32' ? stripWindowsLongPathPrefix(source) : source);
  const ownerRoot = normalized(ownerScopedPath(getUserDataDir(), ownerId));
  const namespace = path.dirname(ownerRoot);
  function isMissingPath(error: unknown) {
    return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
  }
  function inode(source: string, follow: boolean) {
    try {
      const stat = follow ? fs.statSync(source, { bigint: true }) : fs.lstatSync(source, { bigint: true });
      return stat.dev.toString() + ':' + stat.ino.toString();
    } catch (error) {
      if (isMissingPath(error)) return null;
      throw error;
    }
  }
  const namespaceIdentity = inode(namespace, true);
  const ownerIdentity = inode(ownerRoot, false);
  const ownerKey = path.basename(ownerRoot);
  // A scan checks many paths with common parents. Reuse only within this check.
  const prefixIdentities = new Map<string, string | null>([[namespace, namespaceIdentity]]);
  function prefixIdentity(prefix: string) {
    const known = prefixIdentities.get(prefix);
    if (known !== undefined) return known;
    const identity = inode(prefix, true);
    prefixIdentities.set(prefix, identity);
    return identity;
  }

  function crossesForeignOwner(candidate: string) {
    if (!namespaceIdentity) {
      return isPathWithin(namespace, candidate) && !isPathWithin(ownerRoot, candidate);
    }
    let child: string | undefined;
    let prefix = candidate;
    for (;;) {
      if (prefixIdentity(prefix) === namespaceIdentity) {
        if (!child) return true;
        // Use the entry's own inode: a foreign owner slot may link back to us.
        const entry = inode(child, false);
        const belongsToOwner = ownerIdentity && entry ? entry === ownerIdentity : path.basename(child) === ownerKey;
        if (!belongsToOwner) return true;
      }
      const parent = path.dirname(prefix);
      if (parent === prefix) return false;
      child = prefix;
      prefix = parent;
    }
  }

  function foreign(source: string) {
    const lexical = normalized(source);
    if (crossesForeignOwner(lexical)) return true;
    let physical: string;
    try { physical = normalized(fs.realpathSync.native(source)); }
    catch (error) { return !isMissingPath(error); }
    return physical !== lexical && crossesForeignOwner(physical);
  }
  const foreignSkill = (skill: Skill) => [skill.absolutePath, skill.mdPath, ...(skill.discoveryPaths ?? [skill.discoveredPath])].some(foreign);
  return { foreign, foreignSkill };
}

export function createSkillhubIpcService(ports: SkillhubPorts) {
  const isOwnerCurrent = ports.isOwnerCurrent ?? isCurrentOwner;
  const isOwnerBoundaryPending = ports.isOwnerBoundaryPending ?? isAppSessionBoundaryPending;
  const getBuiltInSkills = ports.getBuiltInSkills ?? (() => builtInSkillDescriptors(getUserDataDir(), getAppDataDir()));
  const getProjectRoots = ports.getProjectRoots ?? listAllowedSkillhubProjectRoots;
  const getProjectRootsSync = ports.getProjectRootsSync ?? listAllowedSkillhubProjectRootsSync;
  type MarketSyncResult = Awaited<ReturnType<SkillhubMarketService['sync']>>;
  type MarketOwnership = { request: number; item?: Omit<ReconcileMineRegistryItem, 'absolutePath'> };
  // `settled` resolves when this scan finishes (or fails); its grants exist only after success.
  type Scan = { owner: HostIpcHandlerContext['owner']; projectSelection: string; grants?: SkillScanGrants; settled?: Promise<void>;
    pendingPublicationGrants?: SkillScanGrants;
    ownedMarketItems?: Map<string, MarketOwnership> };
  const scans = new Map<string, Scan>();
  let marketSequence = 0;
  type UsageDemand = { canWrite: () => boolean; waiters: Set<AbortSignal>; controller: AbortController; background: boolean };
  type UsageFlight = { demand: UsageDemand; promise: Promise<void>; drain?: Promise<void> };
  // Host has one live profile. Keep the write drain across DB client epochs.
  let usageFlight: UsageFlight | undefined;
  onAppSessionInvalidated(() => {
    scans.clear();
    usageFlight?.demand.controller.abort();
  });

  function assertOwner(owner: HostIpcHandlerContext['owner']) {
    if (!owner.dataOwnerId || !isOwnerCurrent(owner) || isOwnerBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Skill request belongs to an inactive account');
    }
  }

  function assertCurrent(ctx: HostIpcHandlerContext) {
    assertOwner(ctx.owner);
    ctx.signal.throwIfAborted();
  }

  const installation = createSkillhubInstall({
    checkOwner: assertOwner, assertWritable: ports.assertWritable, profileHoldGeneration: ports.profileHoldGeneration,
    readCloudUserId: () => ports.readCloudUserId?.() ?? null,
    canUseCloud: () => ports.canUseInstallCloud?.() ?? getAppCapabilities().canUseSkillHubCloud,
    download: ports.installDownload, progress: ports.installProgress,
    onInstalled: (owner, target) => refreshProject(owner, path.dirname(path.dirname(path.dirname(target)))),
    onError: error => ports.onUninstallRecoveryError?.(error),
    checkSource(ctx, source) {
      assertCurrent(ctx);
      if (!path.isAbsolute(source) || ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source)
        || isPluginManagedSkillPath(source, ports.getManagedSkillRoots())) {
        throwIpcError('PERMISSION_DENIED', 'Skill package is outside the current account');
      }
    },
    checkDestinationRoot(ctx, directory, root) {
      assertCurrent(ctx);
      const ownerPaths = ownerPathPolicy(ctx.owner.dataOwnerId);
      const managed = ports.getManagedSkillRoots();
      if (ownerPaths.foreign(directory) || ownerPaths.foreign(root)
        || isPluginManagedSkillPath(directory, managed) || isPluginManagedSkillPath(root, managed)) {
        throwIpcError('PERMISSION_DENIED', 'Selected Skill directory is outside the current account or is managed');
      }
    },
    async destination(ctx, name, requested, current, selected) {
      const resolved = resolveImportInstallPath(name, requested, os.homedir());
      if ('errorCode' in resolved) throwIpcError('INVALID_PARAMS', resolved.message);
      const source = resolved.finalDir;
      const sourceRoot = path.dirname(path.dirname(path.dirname(source)));
      const project = projectRootKey(sourceRoot);
      const home = projectRootKey(os.homedir());
      const projectKey = project === home ? null : project;
      if (!project || (!selected && projectKey && !getProjectRootsSync().some(root => projectRootKey(root) === projectKey))) {
        throwIpcError('PERMISSION_DENIED', 'Skill installation project is unavailable');
      }
      const root = selected?.root ?? fs.realpathSync.native(sourceRoot);
      const logical = path.join(root, path.relative(sourceRoot, source));
      const rootIdentity = selected?.identity ?? installIdentity(root, true);
      if (!rootIdentity) throwIpcError('PERMISSION_DENIED', 'Skill installation root is unavailable');
      const checkSelectedRoot = () => {
        if (!selected) return;
        selected.check();
        const actual = inspectSkillInstallRoot(sourceRoot);
        if (actual.root !== root || actual.identity !== rootIdentity) {
          throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory changed; select again');
        }
      };
      checkSelectedRoot();
      const linked = fs.lstatSync(logical, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink() === true;
      const otherDiscovery = path.basename(path.dirname(path.dirname(logical))).toLowerCase() === '.agents' ? '.claude' : '.agents';
      const opposite = path.join(root, otherDiscovery, 'skills', path.basename(logical));
      const target = linked ? opposite : logical;
      let verifyLink: (() => void) | undefined;
      if (linked) {
        verifyLink = guardInstallCompatibilityLink(logical, target);
        if (!verifyLink) throwIpcError('PRECONDITION_FAILED', 'Skill compatibility link is not local to this project');
      } else {
        try { verifyLink = guardInstallCompatibilityLink(opposite, target); } catch { /* No verified alternate key. */ }
      }
      const parent = path.dirname(target);
      let parentIdentity = installIdentity(parent, true);
      const discovery = path.dirname(parent);
      let discoveryIdentity = installIdentity(discovery, true);
      const original = installIdentity(target, true);
      if (linked && !original) throwIpcError('PRECONDITION_FAILED', 'Skill compatibility link target is unavailable');
      const checkRoot = () => {
        current.check();
        if (selected) checkSelectedRoot();
        else if (projectKey) assertProject(getProjectRootsSync(), projectKey);
        verifyLink?.();
        if (ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source)
          || fs.realpathSync.native(sourceRoot) !== root
          || isPluginManagedSkillPath(target, ports.getManagedSkillRoots())
          || installIdentity(root, true) !== rootIdentity || installIdentity(discovery, true) !== discoveryIdentity
          || installIdentity(parent, true) !== parentIdentity) {
          throwIpcError('PERMISSION_DENIED', 'Skill installation root changed or is managed');
        }
      };
      checkRoot();
      // A plain directory is user-owned even though it cannot appear in a Skill scan.
      const hasManifestEntry = (directory: string) => ['SKILL.md', 'skill.md'].some(file =>
        fs.lstatSync(path.join(directory, file), { bigint: true, throwIfNoEntry: false }) !== undefined);
      const needsSkillGrant = () => linked || hasManifestEntry(target)
        || activeSnapshot(ctx)?.grants?.records.some(({ skill }) =>
          [skill.absolutePath, ...(skill.discoveryPaths ?? [skill.discoveredPath])].some(source => isPathWithin(target, source)))
        // Skill discovery supports a namespace directory with one level of nested Skills.
        || fs.readdirSync(target, { withFileTypes: true }).some(entry => {
          const child = path.join(target, entry.name);
          const directory = entry.isDirectory() || (entry.isSymbolicLink()
            && fs.statSync(child, { bigint: true, throwIfNoEntry: false })?.isDirectory());
          return directory && hasManifestEntry(child);
        });
      const previous = original && needsSkillGrant() ? await requireSkill(ctx, target) : undefined;
      if (previous && (!previous.record.target || previous.record.target.linkOnly
        || previous.record.skill.builtIn || previous.record.skill.managedByPlugin || previous.record.pluginSnapshot)) {
        throwIpcError('PERMISSION_DENIED', 'Manage this Skill in its original installation');
      }
      const check = () => {
        checkRoot();
        if (previous) assertLatest(ctx, previous.revision);
      };
      check();
      return { target, guard: {
        ...current, original, check, registryAlternates: [source, logical, ...(!linked && verifyLink ? [opposite] : [])],
        beforeSwitch() {
          if (previous) assertPhysical(ctx, previous.record);
          else if (original && needsSkillGrant()) throwIpcError('PRECONDITION_FAILED', 'Skill destination changed; refresh and retry');
        },
        ensureParent() {
          check();
          if (!discoveryIdentity) {
            fs.mkdirSync(discovery, { mode: 0o700 });
            discoveryIdentity = installIdentity(discovery, true);
          }
          if (!parentIdentity) {
            check();
            fs.mkdirSync(parent, { mode: 0o700 });
            parentIdentity = installIdentity(parent, true);
          }
          check();
        },
      } };
    },
  });
  ports.registerInstallRecovery?.(installation.recover, installation.drain);
  onAppSessionInvalidated(installation.clearGrants);

  function documentId(ctx: HostIpcHandlerContext): string {
    if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'A trusted window document is required');
    return ctx.callerDocument;
  }

  function activeSnapshot(ctx: HostIpcHandlerContext) {
    assertCurrent(ctx);
    const id = documentId(ctx);
    const snapshot = scans.get(id);
    if (!snapshot || snapshot.owner.dataOwnerId !== ctx.owner.dataOwnerId
      || snapshot.owner.ownerGeneration !== ctx.owner.ownerGeneration) return undefined;
    scans.delete(id);
    scans.set(id, snapshot);
    return snapshot;
  }

  const pendingProjectRefresh = new Map<string, HostIpcHandlerContext['owner']>();
  async function refreshProject(owner: HostIpcHandlerContext['owner'], project: string) {
    const isCurrent = () => isOwnerCurrent(owner) && !isOwnerBoundaryPending();
    if (!isCurrent()) return;
    try { ports.assertWritable(); }
    catch {
      pendingProjectRefresh.set(project, owner);
      if (pendingProjectRefresh.size > 64) pendingProjectRefresh.delete(pendingProjectRefresh.keys().next().value!);
      return;
    }
    pendingProjectRefresh.delete(project);
    if (!getProjectRootsSync().some(root => projectRootKey(root) === projectRootKey(project))) return;
    try {
      const maker = ports.getProjectSkillMaker?.();
      if (isCurrent()) await maker?.listAgentSkills('codex', { workingDir: project, forceReload: true });
    } catch (error) {
      ports.onUninstallRecoveryError?.(error);
    }
  }

  const removal = createSkillhubUninstall({
    readCloudUserId: () => ports.readCloudUserId?.() ?? null,
    isOwnerCurrent, isOwnerBoundaryPending,
    assertWritable: ports.assertWritable, profileHoldGeneration: ports.profileHoldGeneration,
    onError: error => ports.onUninstallRecoveryError?.(error),
    now: ports.uninstallNow, schedule: ports.uninstallSchedule,
    refreshProject,
  });
  ports.registerUninstallRecovery?.(async (owner, instance) => {
    await removal.recover(owner, instance);
    for (const [project, original] of pendingProjectRefresh) {
      if (!isOwnerCurrent(original)) pendingProjectRefresh.delete(project);
      else await refreshProject(original, project);
    }
  });
  ports.registerUninstallHandoff?.(removal.handoff, removal.isDraining);

  async function uninstall(ctx: HostIpcHandlerContext, input: NativeUninstallInput) {
    removal.native(ctx);
    if (input.phase === 'claim') return removal.claim(ctx, input.token, input.identity, input.nonce);
    if (input.phase === 'begin') return removal.begin(ctx, input.token, input.identity, input.nonce);
    if (input.phase === 'settle') return removal.settle(ctx, input.token);
    const current = removal.scope(ctx.owner, ctx.signal);
    const { record, revision } = await requireSkill(ctx, input.absolutePath, input.skillId);
    const { skill, target } = record;
    if (skill.builtIn || skill.kind !== 'skill' || skill.managedByPlugin || record.pluginSnapshot || !target || target.linkOnly) {
      throwIpcError('PERMISSION_DENIED', 'This Skill cannot be moved to the system trash');
    }
    const check = () => {
      assertLatest(ctx, revision);
      if (skill.scope === 'project') assertProject(getProjectRootsSync(), projectRootKey(skill.projectRoot));
      if (isPluginManagedSkillPath(target.operationPath, ports.getManagedSkillRoots())) {
        throwIpcError('PERMISSION_DENIED', 'Manage this Skill in its plugin');
      }
      assertPhysical(ctx, record);
      assertNativeSkillTrashTarget(target.operationPath, input.identity);
    };
    return removal.prepare(ctx, current, target, check, skill.scope === 'project' ? skill.projectRoot : undefined);
  }

  function assertLatest(ctx: HostIpcHandlerContext, scan: Scan) {
    assertCurrent(ctx);
    if (scans.get(documentId(ctx)) !== scan) throwIpcError('PRECONDITION_FAILED', 'Refresh the Skill list and retry');
  }

  function assertProject(roots: readonly string[], key: string | null) {
    if (!key || !roots.some(root => projectRootKey(root) === key)) {
      throwIpcError('PERMISSION_DENIED', 'Project is no longer available');
    }
  }

  async function scan(ctx: HostIpcHandlerContext, params?: { projects?: ProjectInput[] }) {
    assertCurrent(ctx);
    const id = documentId(ctx);
    const previous = activeSnapshot(ctx);
    const projectSelection = JSON.stringify(params?.projects?.map(({ projectRoot, hash }) => [projectRoot, hash]) ?? []);
    let settle!: () => void;
    const revision: Scan = { owner: ctx.owner, projectSelection, settled: new Promise<void>(resolve => { settle = resolve; }),
      pendingPublicationGrants: previous?.projectSelection === projectSelection
        ? previous.grants ?? previous.pendingPublicationGrants : undefined };
    scans.delete(id);
    scans.set(id, revision);
    if (scans.size > 64) scans.delete(scans.keys().next().value!);
    try { return await scanInto(ctx, revision, params); }
    finally { revision.pendingPublicationGrants = undefined; settle(); }
  }

  async function scanInto(ctx: HostIpcHandlerContext, revision: Scan, params?: { projects?: ProjectInput[] }) {
    const builtInSkills = getBuiltInSkills();
    const managedSkillRoots = ports.getManagedSkillRoots();
    const { projects, sources } = await validateRequestedProjects(params?.projects, getProjectRoots);
    assertLatest(ctx, revision);
    const approvedPluginSnapshots: NonNullable<SkillScanGrantInput['approvedPluginSnapshots']>[number][] = [];
    const scanned = await runWithManagedSkillsRequestScope(() =>
      scanAllSkills({ projects }, ports.getMaker(), managedSkillRoots, builtInSkills),
      { passiveListing: true, onApprovedSnapshot: snapshot => approvedPluginSnapshots.push(snapshot) });
    const currentRoots = projects.length ? await getProjectRoots() : [];
    assertLatest(ctx, revision);
    for (const project of projects) assertProject(currentRoots, projectRootKey(project.projectRoot));
    const { foreignSkill } = ownerPathPolicy(ctx.owner.dataOwnerId);
    const allowedSkills = scanned.skills.filter(skill => !foreignSkill(skill));
    const grants = prepareSkillScanGrants({ skills: allowedSkills, managedSkillRoots, builtInSkills, approvedPluginSnapshots });
    const pendingCleanups = listUninstallCleanups({ repair: false })
      .filter(record => record.ownerId === ctx.owner.dataOwnerId && (record.nativeTrash
        || removal.legacyState(record) === 'cleanup' || removal.legacyState(record) === 'abandon-link'
        || (removal.legacyState(record) === 'confirm' && grants.records.some(grant =>
          !grant.pluginSnapshot && grant.target?.operationPath === record.operationPath && !grant.target.linkOnly))))
      .map(record => ({ token: record.token, name: record.skillName }));
    const skills = allowedSkills.map(skill => {
      if (!skill.frontmatter) return skill;
      try { return { ...skill, frontmatter: JSON.parse(JSON.stringify(skill.frontmatter)) as typeof skill.frontmatter }; }
      catch { return { ...skill, frontmatter: undefined, parseError: 'Frontmatter cannot be represented as JSON' }; }
    });
    revision.grants = grants;
    return { success: true as const, skills, sources: [...scanned.sources, ...sources], pendingCleanups,
      learnSkillEnabled: scanned.learnSkillEnabled ?? isCindyLearnSkillEnabledForListing(builtInSkills) };
  }

  async function requireProject(ctx: HostIpcHandlerContext, revision: Scan, key: string | null) {
    const roots = await getProjectRoots();
    assertLatest(ctx, revision);
    assertProject(roots, key);
  }

  type Grant = SkillScanGrants['entries'][number];
  type ReadGrant = { revision: Scan; grant: Grant; source: string };
  function matchesGrant({ root, builtIn, pluginSnapshot }: Grant, source: string) {
    if (!builtIn && !pluginSnapshot) return isExistingSkillPathGranted(source, new Set([root]));
    try { return isPathWithin(root, fs.realpathSync.native(source)); } catch { return false; }
  }

  const SUPERSEDED_SCAN_WAITS = 3;

  /**
   * A rescan replaces the window's grants as soon as it starts. Saving a Skill triggers one (the
   * local-state push and the editor's own refresh) while the editor re-reads the file it just
   * saved, so a request arriving mid-rescan waits for that scan and is authorized by its result.
   */
  async function settledSnapshot(ctx: HostIpcHandlerContext) {
    for (let wait = 0; wait < SUPERSEDED_SCAN_WAITS; wait += 1) {
      const revision = activeSnapshot(ctx);
      if (!revision?.settled || revision.grants) return revision;
      let abort: ReturnType<typeof addAbortListener> | undefined;
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = addAbortListener(ctx.signal, () => reject(ctx.signal.reason));
      });
      try { await Promise.race([revision.settled, cancelled]); }
      finally { abort?.[Symbol.dispose](); }
    }
    return activeSnapshot(ctx);
  }

  function isSuperseded(ctx: HostIpcHandlerContext, revision: Scan) {
    return isOwnerCurrent(ctx.owner) && !isOwnerBoundaryPending() && !ctx.signal.aborted
      && !!ctx.callerDocument && scans.get(ctx.callerDocument) !== revision;
  }

  async function readGrant(ctx: HostIpcHandlerContext, source: string) {
    for (let attempt = 0; ; attempt += 1) {
      const revision = await settledSnapshot(ctx);
      const entries = revision?.grants?.entries ?? [];
      const matches = (grant: Grant) => matchesGrant(grant, source);
      const grant = entries.find(entry => !entry.projectRootKey && matches(entry)) ?? entries.find(matches);
      if (!grant || !revision) throwIpcError('PERMISSION_DENIED', 'Path was not granted by the latest Skill scan');
      const before = { revision, grant, source };
      try { await requireSameReadGrant(ctx, before); }
      catch (err) {
        // A rescan that started during the project/plugin checks re-authorizes against its result.
        if (attempt + 1 < SUPERSEDED_SCAN_WAITS && isSuperseded(ctx, revision)) continue;
        throw err;
      }
      return { ...before, access: { grantedRoot: grant.root,
        ...(grant.builtIn || grant.pluginSnapshot ? { attestedRoot: grant.root } : {}) } };
    }
  }

  async function requireSameReadGrant(ctx: HostIpcHandlerContext, { revision, grant, source }: ReadGrant) {
    assertLatest(ctx, revision);
    if (grant.projectRootKey) await requireProject(ctx, revision, grant.projectRootKey);
    if (grant.pluginSnapshot) {
      await requirePluginSnapshot(ctx, revision, grant.pluginSnapshot);
      if (grant.projectRootKey) assertProject(getProjectRootsSync(), grant.projectRootKey);
    }
    assertLatest(ctx, revision);
    if (!revision.grants?.entries.includes(grant)
      || ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source) || !matchesGrant(grant, source)) {
      throwIpcError('PERMISSION_DENIED', 'Path is no longer granted');
    }
    if (!grant.builtIn && !grant.pluginSnapshot && isPluginManagedSkillPath(source, ports.getManagedSkillRoots())) {
      throwIpcError('PERMISSION_DENIED', 'Plugin Skill requires an approved snapshot');
    }
  }

  async function requirePluginSnapshot(ctx: HostIpcHandlerContext, scan: Scan, snapshot: ApprovedPluginSkillSnapshot) {
    const verified = await ports.verifySkillSnapshot?.(snapshot).catch(() => false);
    assertLatest(ctx, scan);
    if (!verified) throwIpcError('PERMISSION_DENIED', 'Plugin Skill approval changed; refresh and retry');
  }

  function assertPhysical(ctx: HostIpcHandlerContext, record: SkillScanGrants['records'][number]) {
    const { skill, physicalIdentity: expected } = record;
    if (ownerPathPolicy(ctx.owner.dataOwnerId).foreignSkill(skill)) {
      throwIpcError('PERMISSION_DENIED', 'Skill belongs to another account');
    }
    try {
      for (const source of [skill.absolutePath, ...(skill.discoveryPaths ?? [skill.discoveredPath])]) {
        if (physicalIdentity(source) !== expected) throw new Error('changed');
      }
    } catch { throwIpcError('PRECONDITION_FAILED', 'Skill source changed; refresh and retry'); }
  }

  async function requireSkill(ctx: HostIpcHandlerContext, source: string, id?: string) {
    const state = activeSnapshot(ctx);
    const record = state?.grants?.records.find(({ skill, pluginSnapshot }) =>
      (id === undefined || id === skill.id) && (skill.absolutePath === source
        || (pluginSnapshot && (skill.discoveryPaths ?? [skill.discoveredPath]).includes(source))));
    if (!state?.grants || !record) throwIpcError('PRECONDITION_FAILED', 'Refresh the Skill list and retry');
    if (!record.pluginSnapshot && (record.skill.managedByPlugin
      || isPluginManagedSkillPath(record.skill.absolutePath, ports.getManagedSkillRoots()))) {
      throwIpcError('PERMISSION_DENIED', 'Plugin Skill requires an approved snapshot');
    }
    if (record.skill.scope === 'project') await requireProject(ctx, state, projectRootKey(record.skill.projectRoot));
    if (record.pluginSnapshot) await requirePluginSnapshot(ctx, state, record.pluginSnapshot);
    assertLatest(ctx, state);
    assertPhysical(ctx, record);
    return { record, records: state.grants.records, revision: state, source };
  }

  async function requireSameSkill(ctx: HostIpcHandlerContext, before: Awaited<ReturnType<typeof requireSkill>>) {
    const { skill } = before.record;
    const after = await requireSkill(ctx, before.source, skill.id);
    assertLatest(ctx, before.revision);
    if (after.revision !== before.revision || after.record !== before.record) {
      throwIpcError('PRECONDITION_FAILED', 'Skill listing changed; refresh and retry');
    }
  }

  function beginWrite(ctx: HostIpcHandlerContext) {
    const holdGeneration = ports.profileHoldGeneration();
    const check = () => {
      assertCurrent(ctx);
      ports.assertWritable();
      if (holdGeneration !== ports.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Profile availability changed; retry');
      }
      return true;
    };
    check();
    return check;
  }

  function assertEditable(ctx: HostIpcHandlerContext, record: SkillScanGrants['records'][number]) {
    const { skill } = record;
    if (skill.builtIn || record.pluginSnapshot || skill.managedByPlugin
      || isPluginManagedSkillPath(skill.absolutePath, ports.getManagedSkillRoots())) {
      throwIpcError('PERMISSION_DENIED', 'Skill cannot be edited here');
    }
    assertPhysical(ctx, record);
  }

  async function requirePublicationSkill(ctx: HostIpcHandlerContext, source: string) {
    for (let attempt = 0; ; attempt++) {
      const revision = await settledSnapshot(ctx);
      try { return await requireSkill(ctx, source); }
      catch (err) {
        if (attempt + 1 >= SUPERSEDED_SCAN_WAITS || !revision || !isSuperseded(ctx, revision)) throw err;
      }
    }
  }

  async function authorizePublish(ctx: HostIpcHandlerContext, source: string) {
    const checkScope = beginWrite(ctx);
    const match = await requirePublicationSkill(ctx, source);
    const { skill, physicalIdentity: identity } = match.record;
    if (skill.kind !== 'skill') throwIpcError('PERMISSION_DENIED', 'This entry cannot be published');
    const project = skill.scope === 'project' ? projectRootKey(skill.projectRoot) : null;
    const name = skill.registrySkillName ?? skill.name;
    const check = () => {
      checkScope();
      const revision = activeSnapshot(ctx);
      const record = (revision?.grants ?? revision?.pendingPublicationGrants)?.records.find(candidate =>
        candidate.skill.absolutePath === skill.absolutePath && candidate.physicalIdentity === identity
        && candidate.skill.scope === skill.scope
        && (candidate.skill.scope !== 'project' || projectRootKey(candidate.skill.projectRoot) === project)
        && (candidate.skill.registrySkillName ?? candidate.skill.name) === name);
      if (!record) throwIpcError('PRECONDITION_FAILED', 'Skill listing changed; refresh and retry');
      if (skill.scope === 'project') assertProject(getProjectRootsSync(), project);
      assertEditable(ctx, record);
    };
    check();
    return { check, absolutePath: skill.absolutePath, identity, project, name };
  }

  function isPublicationSourceCurrent(ctx: HostIpcHandlerContext, source: string, identity: string, project: string | null): boolean {
    assertCurrent(ctx);
    if (project !== null && !getProjectRootsSync().some(root => projectRootKey(root) === project)) return false;
    try {
      if (physicalIdentity(source) !== identity) return false;
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
      throw error;
    }
    return !ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source)
      && !isPluginManagedSkillPath(source, ports.getManagedSkillRoots());
  }

  function assertFileIdentity(file: SkillScanGrants['files'][number]) {
    let current: string;
    try { current = physicalIdentity(file.source); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Skill source changed; refresh and retry'); }
    if (current !== file.physicalIdentity) {
      throwIpcError('PRECONDITION_FAILED', 'Skill source changed; refresh and retry');
    }
  }

  async function writeFile(ctx: HostIpcHandlerContext, params: Parameters<typeof writeSkillFile>[0]) {
    const checkScope = beginWrite(ctx);
    const { revision, grant, source } = await readGrant(ctx, params.filePath);
    if (grant.builtIn || grant.pluginSnapshot) throwIpcError('PERMISSION_DENIED', 'Skill cannot be edited here');
    const grants = revision.grants;
    if (!grants) throwIpcError('PERMISSION_DENIED', 'Skill root changed; refresh and retry');
    let identity: string;
    try { identity = physicalIdentity(grant.root); }
    catch { throwIpcError('PERMISSION_DENIED', 'Skill root is no longer available'); }
    const record = grants.records.find(item => item.physicalIdentity === identity
      && (item.skill.scope === 'project' ? projectRootKey(item.skill.projectRoot) : undefined) === grant.projectRootKey);
    // A command/agent is one editable file with no Skill record: this scan's file identity is the
    // grant, and a committed save renews it so the next save from the same scan stays valid.
    const file = record ? undefined : grants.files.find(item => item.source === grant.root
      && item.projectRootKey === grant.projectRootKey);
    if (!record && !file) throwIpcError('PERMISSION_DENIED', 'Skill root changed; refresh and retry');
    const check = () => {
      checkScope();
      assertLatest(ctx, revision);
      if (grant.projectRootKey) assertProject(getProjectRootsSync(), grant.projectRootKey);
      if (ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source) || !matchesGrant(grant, source)
        || isPluginManagedSkillPath(source, ports.getManagedSkillRoots())) {
        throwIpcError('PERMISSION_DENIED', 'Path is no longer granted');
      }
      if (record) assertEditable(ctx, record);
      else assertFileIdentity(file!);
    };
    check();
    const result = await writeSkillFile(params, check, commit => {
      if (!file) return;
      if (!hasDistinguishableIdentity(commit.dev, commit.ino)) {
        grants.files = grants.files.filter(item => item !== file);
        return;
      }
      const committed = physicalIdentityFromDevIno(commit.realPath, commit.dev, commit.ino);
      let current: string | undefined;
      try { current = physicalIdentity(file.source); }
      catch { current = undefined; }
      file.physicalIdentity = current === committed ? committed : null;
    });
    assertCurrent(ctx);
    if (result.success) {
      ports.onLocalStateChanged(ctx.owner);
    }
    return result;
  }

  function renamedGrantScope(record: SkillScanGrants['records'][number], snapshots: ReadonlySet<SkillScanGrants>) {
    const roots = new Set([record.skill.absolutePath]);
    for (const snapshot of snapshots) {
      for (const item of snapshot.records) {
        if (item.physicalIdentity !== record.physicalIdentity) continue;
        roots.add(item.skill.absolutePath);
        roots.add(item.skill.discoveredPath);
        for (const source of item.skill.discoveryPaths ?? []) roots.add(source);
      }
    }
    const affectedRoots = [...roots];
    return (value: string) => affectedRoots.some(root => isPathWithin(root, value));
  }

  function identityParts(identity: string): [string, string, string] {
    const parsed = JSON.parse(identity) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed.some(value => typeof value !== 'string')) {
      throw new Error('Invalid Skill identity');
    }
    return [parsed[0] as string, parsed[1] as string, parsed[2] as string];
  }

  /**
   * Carry this document's own grants to the committed rename target. The directory keeps its
   * inode across the rename, so the pre-rename identity proves the target is the same entity.
   * Any mismatch (or an alias that cannot be attested) revokes the old tree everywhere.
   */
  function migrateGrantsAfterRename(
    ctx: HostIpcHandlerContext,
    revision: Scan,
    record: SkillScanGrants['records'][number],
    newAbsolutePath: string,
  ) {
    const oldRoot = record.skill.absolutePath;
    const grants = revision.grants;
    if (!grants) return;
    const snapshots = new Set([grants, ...[...scans.values()].flatMap(scan => {
      const candidate = scan.grants ?? scan.pendingPublicationGrants;
      return candidate ? [candidate] : [];
    })]);
    const affected = renamedGrantScope(record, snapshots);
    const sameSkill = (item: SkillScanGrants['records'][number]) => item.physicalIdentity === record.physicalIdentity;
    const affectedRecord = (item: SkillScanGrants['records'][number]) => sameSkill(item) || affected(item.skill.absolutePath);
    const revoke = (keep?: SkillScanGrants) => {
      for (const snapshot of snapshots) {
        if (snapshot === keep) continue;
        snapshot.entries = snapshot.entries.filter(entry => !affected(entry.root));
        snapshot.files = snapshot.files.filter(file => !affected(file.source));
        snapshot.records = snapshot.records.filter(item => !affectedRecord(item));
      }
    };
    try {
      const [oldRealPath, oldDev, oldIno] = identityParts(record.physicalIdentity);
      const physical = fs.realpathSync.native(newAbsolutePath);
      const expected = path.join(path.dirname(oldRealPath), path.basename(newAbsolutePath));
      const stat = fs.lstatSync(newAbsolutePath, { bigint: true });
      if (path.relative(expected, physical) !== '' || stat.isSymbolicLink() || !stat.isDirectory()
        || !hasDistinguishableIdentity(oldDev, oldIno)
        || String(stat.dev) !== oldDev || String(stat.ino) !== oldIno
        || ownerPathPolicy(ctx.owner.dataOwnerId).foreign(newAbsolutePath)
        || isPluginManagedSkillPath(newAbsolutePath, ports.getManagedSkillRoots())) {
        revoke();
        return;
      }
      const inside = (value: string) => value === oldRoot || isPathWithin(oldRoot, value);
      const rewrite = (value: string): string => {
        const relative = path.relative(oldRoot, value);
        if (relative === '') return physical;
        if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
          return path.join(physical, relative);
        }
        throw new Error('Grant is not inside the renamed tree');
      };
      const related = new Set(grants.records.filter(item => sameSkill(item) && !item.pluginSnapshot && !item.skill.builtIn));
      for (const item of related) {
        const paths = [item.skill.absolutePath, item.skill.mdPath,
          ...(item.skill.discoveryPaths ?? [item.skill.discoveredPath])];
        if (!paths.every(inside)) {
          revoke();
          return;
        }
      }
      const records = grants.records.flatMap(item => {
        if (!related.has(item)) return affectedRecord(item) ? [] : [item];
        const discoveryPaths = item.skill.discoveryPaths?.map(rewrite);
        const skill: Skill = {
          ...item.skill,
          // A renamed local Skill answers to the name the next scan derives (the directory name).
          // An installed Skill keeps the server registry name it was scanned with.
          ...(item.skill.registrySkillName ? {} : { name: path.basename(physical) }),
          absolutePath: physical,
          mdPath: rewrite(item.skill.mdPath),
          discoveredPath: rewrite(item.skill.discoveredPath),
          ...(discoveryPaths ? { discoveryPaths } : {}),
        };
        let target: SkillScanGrants['records'][number]['target'] = null;
        try {
          target = inspectLocalSkillTarget(physical, skill.discoveryPaths ?? [skill.discoveredPath], ports.getManagedSkillRoots());
        } catch { target = null; }
        return [{ ...item, skill, target, physicalIdentity: physicalIdentityFromDevIno(physical, oldDev, oldIno) }];
      });
      const seen = new Set<string>();
      const entries = grants.entries.flatMap(entry => {
        const touched = affected(entry.root);
        if (touched && (!inside(entry.root) || entry.builtIn || entry.pluginSnapshot)) return [];
        const root = touched ? rewrite(entry.root) : entry.root;
        const key = JSON.stringify([root, entry.projectRootKey ?? '', entry.builtIn === true,
          entry.pluginSnapshot?.root ?? '']);
        if (seen.has(key)) return [];
        seen.add(key);
        return [root === entry.root ? entry : { ...entry, root }];
      });
      const files = grants.files.flatMap(file => {
        if (!affected(file.source)) return [file];
        if (!inside(file.source)) return [];
        const source = rewrite(file.source);
        if (file.physicalIdentity === null) return [{ ...file, source }];
        const [, dev, ino] = identityParts(file.physicalIdentity);
        return [{ ...file, source, physicalIdentity: physicalIdentityFromDevIno(source, dev, ino) }];
      });
      grants.records = records;
      grants.entries = entries;
      grants.files = files;
      // The old path no longer holds this entity. Another scanned document must not keep a grant
      // that would reopen whatever later appears under the old name.
      revoke(grants);
    } catch (error) {
      revoke();
    }
  }

  async function renameSkill(ctx: HostIpcHandlerContext, params: Parameters<typeof renameLocalSkill>[0]) {
    const checkScope = beginWrite(ctx);
    const { record, revision } = await requireSkill(ctx, params.absolutePath);
    const { skill, target } = record;
    if (skill.kind !== 'skill' || !target || target.linkOnly) throwIpcError('PERMISSION_DENIED', 'Skill cannot be renamed here');
    const check = () => {
      checkScope();
      assertLatest(ctx, revision);
      if (skill.scope === 'project') assertProject(getProjectRootsSync(), projectRootKey(skill.projectRoot));
      return true;
    };
    const checkSource = () => {
      check();
      assertEditable(ctx, record);
      const prospective = path.join(path.dirname(skill.absolutePath), params.newName);
      if (ownerPathPolicy(ctx.owner.dataOwnerId).foreign(prospective)
        || isPluginManagedSkillPath(prospective, ports.getManagedSkillRoots())) {
        throwIpcError('PERMISSION_DENIED', 'Skill cannot be moved to this location');
      }
    };
    checkSource();
    const result = await renameLocalSkill(params, check, checkSource);
    assertCurrent(ctx);
    if (!result.success) checkSource();
    else if (result.newAbsolutePath !== params.absolutePath) {
      migrateGrantsAfterRename(ctx, revision, record, result.newAbsolutePath);
      ports.onLocalStateChanged(ctx.owner);
    }
    return result;
  }

  /** Ownership as proved by a market answer, independent of the request that delivered it. */
  function sameMarketOwnership(left: MarketOwnership | undefined, right: MarketOwnership | undefined): boolean {
    if (!left?.item || !right?.item) return !left?.item && !right?.item;
    return left.item.name === right.item.name && left.item.version === right.item.version
      && left.item.authorId === right.item.authorId && left.item.folderHash === right.item.folderHash;
  }

  async function syncMarket(ctx: HostIpcHandlerContext, sync: () => Promise<MarketSyncResult>) {
    const revision = ctx.callerDocument ? activeSnapshot(ctx) : undefined;
    const request = ++marketSequence;
    const result = await sync();
    assertCurrent(ctx);
    if (revision?.grants && activeSnapshot(ctx) === revision) {
      // Merge by catalog key: an incremental sync keeps the ownership proved by earlier batches,
      // while a late older answer can never replace a newer answer for the same key. Only keys
      // this scan can reconcile are recorded, and the map is updated in place so one document
      // does not accumulate tombstones for skills it never scanned.
      const scanned = scannedCatalogKeys(revision.grants);
      const owned = revision.ownedMarketItems ?? new Map<string, MarketOwnership>();
      revision.ownedMarketItems = owned;
      for (const item of result.results) {
        const key = skillhubCatalogKey(item.name, item.catalogScope);
        if (!scanned.has(key)) continue;
        const previous = owned.get(key);
        if (previous && previous.request > request) continue;
        const isOwned = item.exists && item.isMine && item.authorId;
        owned.set(key, isOwned
          ? { request, item: { name: item.name, version: item.latestVersion,
              authorId: item.authorId, folderHash: item.folderHash || undefined } }
          : { request });
      }
    }
    return result;
  }

  async function reconcileRegistry(ctx: HostIpcHandlerContext, requested: ReconcileMineRegistryItem[]) {
    const checkScope = beginWrite(ctx);
    const revision = activeSnapshot(ctx);
    const items: ReconcileMineRegistryItem[] = [];
    const checks = new Map<ReconcileMineRegistryItem, () => void>();
    const seen = new Set<string>();
    for (const input of requested) {
      const match = await requireSkill(ctx, input.absolutePath);
      const { record } = match;
      const { skill } = record;
      const name = skill.registrySkillName ?? skill.name;
      const catalogKey = skillhubCatalogKey(name, skill.registryEntry?.catalogScope);
      const ownedEntry = revision?.ownedMarketItems?.get(catalogKey);
      const authoritative = ownedEntry?.item;
      if (skill.kind !== 'skill' || name !== input.name || revision !== match.revision || !authoritative
        || authoritative.authorId !== input.authorId || authoritative.version !== input.version
        || authoritative.folderHash !== input.folderHash) {
        throwIpcError('PERMISSION_DENIED', 'Skill registry update was not verified by the current market sync');
      }
      const checkItem = () => {
        checkScope();
        assertLatest(ctx, match.revision);
        // Re-check only the key this item depends on. An unrelated incremental sync, or a
        // same-key sync that proved the same ownership, must not fail a pending reconcile.
        if (!sameMarketOwnership(match.revision.ownedMarketItems?.get(catalogKey), ownedEntry)) {
          throwIpcError('PRECONDITION_FAILED', 'Market sync changed; retry');
        }
        if (skill.scope === 'project') assertProject(getProjectRootsSync(), projectRootKey(skill.projectRoot));
        assertEditable(ctx, record);
      };
      checkItem();
      if (seen.has(skill.absolutePath)) continue;
      seen.add(skill.absolutePath);
      const item = { ...authoritative, absolutePath: skill.absolutePath };
      items.push(item);
      checks.set(item, checkItem);
    }
    const result = await reconcileMineRegistry(items, item => checks.get(item)!());
    assertCurrent(ctx);
    return result;
  }

  async function setEnabled(ctx: HostIpcHandlerContext, params: { absolutePath: string; skillId?: string; enabled: boolean }) {
    const checkScope = beginWrite(ctx);
    const { record, records, revision } = await requireSkill(ctx, params.absolutePath, params.skillId);
    const { skill } = record;
    const check = () => {
      checkScope();
      assertLatest(ctx, revision);
      if (record.pluginSnapshot || skill.managedByPlugin || isPluginManagedSkillPath(skill.absolutePath, ports.getManagedSkillRoots())) {
        throwIpcError('PRECONDITION_FAILED', 'Manage this Skill in its plugin');
      }
      if (skill.scope === 'project') assertProject(getProjectRootsSync(), projectRootKey(skill.projectRoot));
      assertPhysical(ctx, record);
      return true;
    };
    check();
    const paths = records.filter(item => item.physicalIdentity === record.physicalIdentity)
      .flatMap(item => item.skill.discoveryPaths ?? [item.skill.discoveredPath]);
    const release = tryAcquireSkillInstallLock(skill.name, 'market-uninstall');
    if (!release) throwIpcError('PRECONDITION_FAILED', 'Skill is being changed; retry shortly');
    try { await setCindySkillEnabled(skill.absolutePath, params.enabled, check, paths); }
    finally { release(); }
    return { cindyEnabled: params.enabled };
  }

  // A stopped flight cannot start writing again as conditions change.
  function canContinue(demand: UsageDemand): boolean {
    if (!demand.controller.signal.aborted && (!demand.canWrite()
      || (!demand.background && !hasDiagnosisDemand(demand)))) {
      demand.controller.abort();
    }
    return !demand.controller.signal.aborted;
  }

  function hasDiagnosisDemand(demand: UsageDemand): boolean {
    return [...demand.waiters].some(waiter => !waiter.aborted);
  }

  function acquireUsageFlight(client: CurrentDbClientSnapshot['client'], canWrite: () => boolean, signal?: AbortSignal) {
    const active = usageFlight;
    if (active && canContinue(active.demand)) {
      if (signal) active.demand.waiters.add(signal);
      return active;
    }

    const demand: UsageDemand = { canWrite, waiters: new Set(signal ? [signal] : []),
      controller: new AbortController(), background: !signal };
    const start = (): Promise<void> | undefined => {
      if (!canContinue(demand)) return;
      const refresh = hasDiagnosisDemand(demand) ? refreshLocalSkillUsageAnalytics : requestLocalSkillUsageAnalyticsRefresh;
      return refresh(client, { ...ports.usageDiscovery, signal: demand.controller.signal,
        canWrite: () => canContinue(demand) }) ?? undefined;
    };
    const drain = active?.drain ?? active?.promise;
    const startAfterDrain = () => {
      flight.drain = undefined;
      return start();
    };
    const promise = drain ? drain.then(startAfterDrain, startAfterDrain) : start();
    if (!promise) return undefined;
    const flight: UsageFlight = { demand, drain, promise: promise.finally(() => {
      if (usageFlight === flight) usageFlight = undefined;
    }) };
    usageFlight = flight;
    return flight;
  }

  function scheduleUsageRefresh(client: CurrentDbClientSnapshot['client'], canWrite: () => boolean, notify: () => void) {
    if (usageFlight?.demand.background && canContinue(usageFlight.demand)) return true;
    const flight = acquireUsageFlight(client, canWrite);
    if (!flight) return false;
    flight.demand.background = true;
    void flight.promise.then(notify, notify);
    return true;
  }

  async function refreshUsage(client: CurrentDbClientSnapshot['client'], canWrite: () => boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const flight = acquireUsageFlight(client, canWrite, signal);
    if (!flight) return;
    let abort: ReturnType<typeof addAbortListener> | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      await Promise.race([flight.promise, cancelled]);
    } finally {
      flight.demand.waiters.delete(signal);
      canContinue(flight.demand);
      abort?.[Symbol.dispose]();
    }
  }

  async function usage(ctx: HostIpcHandlerContext, params: { name: string; mdPath?: string }, diagnosis: boolean) {
    assertCurrent(ctx);
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) {
      throwIpcError('PRECONDITION_FAILED', 'Skill usage is unavailable');
    }
    const { client } = snapshot;
    const source = params.mdPath ? await readGrant(ctx, params.mdPath) : undefined;
    const raw = source ? await readSkillRawFile({ filePath: source.source, ...source.access }) : null;
    const input = { skillName: params.name, currentSkillContent: raw?.content ?? null, client };
    const holdGeneration = ports.profileHoldGeneration();
    const writable = () => {
      try { ports.assertWritable(); return true; } catch { return false; }
    };
    const isSnapshotCurrent = () => isOwnerCurrent(ctx.owner) && !isOwnerBoundaryPending()
      && getCurrentDbClientSnapshot() === snapshot;
    const canWrite = () => isSnapshotCurrent() && holdGeneration === ports.profileHoldGeneration() && writable();
    const assertSnapshot = () => {
      assertCurrent(ctx);
      if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Skill usage database changed; retry');
    };
    assertSnapshot();
    if (diagnosis && canWrite()) {
      try { await refreshUsage(client, canWrite, ctx.signal); }
      catch (err) {
        assertSnapshot();
        throw err;
      }
    }
    assertSnapshot();
    if (diagnosis) {
      const result = await getLocalSkillUsageDiagnosisContext({ ...input, skillPath: params.mdPath, readOnly: true });
      if (source) await requireSameReadGrant(ctx, source);
      assertSnapshot();
      return result;
    }
    const result = await getLocalSkillUsageSummary(input);
    if (source) await requireSameReadGrant(ctx, source);
    assertSnapshot();
    const refreshing = canWrite() && scheduleUsageRefresh(client, canWrite, () => {
      if (isSnapshotCurrent()) ports.onUsageRefreshed(ctx.owner);
    });
    return { ...result, refreshing };
  }

  const retryUninstall = (ctx: HostIpcHandlerContext, token: string) => removal.retry(ctx, token, async source => {
    const { record } = await requireSkill(ctx, source);
    if (!record.target || record.target.linkOnly || record.pluginSnapshot || record.skill.managedByPlugin
      || record.target.operationPath !== source || record.skill.builtIn) {
      throwIpcError('PERMISSION_DENIED', 'Skill cannot be confirmed in this window');
    }
  });
  return { assertCurrent, authorizePublish, beginWrite, isPublicationSourceCurrent, scan, readGrant, requireSkill, requireSameSkill, reconcileRegistry, renameSkill, setEnabled, syncMarket, usage, writeFile, uninstall, retryUninstall, installation };
}
