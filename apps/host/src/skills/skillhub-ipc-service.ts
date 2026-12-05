import { createSkillhubUninstall } from './skillhub-uninstall.js';
import { assertNativeSkillTrashTarget } from '../../../desktop/src/main/skillhub/nativeTrash.js';
import fs from 'node:fs';
import path from 'node:path';
import { addAbortListener } from 'node:events';
import { stripWindowsLongPathPrefix } from '../../../desktop/src/shared/workingDir.js';
import type { ApprovedPluginSkillSnapshot } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { createHostServerApi } from '../server-api.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import type { SkillhubMarketFetcher } from '../../../desktop/src/main/skillhub/marketService.js';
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
import { isPluginManagedSkillPath } from '../../../desktop/src/main/skillhub/localSkillTarget.js';
import { isExistingSkillPathGranted, readSkillRawFile, scanAllSkills, type ProjectInput, type Skill } from '../../../desktop/src/main/skillhub/scanner.js';
import { isPathWithin } from '../../../desktop/src/main/skillhub/skillPathPolicy.js';
import { physicalIdentity, prepareSkillScanGrants, projectRootKey, validateRequestedProjects, type SkillScanGrantInput, type SkillScanGrants } from '../../../desktop/src/main/skillhub/skillScanGrants.js';
import { listUninstallCleanups } from '../../../desktop/src/main/skillhub/uninstallJournal.js';
import { getLocalSkillUsageDiagnosisContext, getLocalSkillUsageSummary, refreshLocalSkillUsageAnalytics, requestLocalSkillUsageAnalyticsRefresh, type SkillUsageRefreshOptions } from '../../../desktop/src/main/skillhub/usageIndexer.js';

import type { NativeTrashRequest } from '../../../desktop/src/main/skillhub/nativeTrash.js';
export type NativeUninstallInput = NativeTrashRequest;

interface SkillhubPorts {
  readCloudUserId?(): string | null;
  registerUninstallRecovery?(recovery: ReturnType<typeof createSkillhubUninstall>['recover']): void;
  onUninstallRecoveryError?(error: unknown): void;
  registerUninstallHandoff?(handoff: ReturnType<typeof createSkillhubUninstall>['handoff'], isDraining: () => boolean): void;
  uninstallSchedule?: Parameters<typeof createSkillhubUninstall>[0]['schedule'];
  uninstallNow?: () => number;
  refreshUninstalledProject?(owner: HostIpcHandlerContext['owner'], project: string): Promise<void>;
  getMaker(): Parameters<typeof scanAllSkills>[1];
  getManagedSkillRoots(): readonly string[];
  verifySkillSnapshot?(snapshot: ApprovedPluginSkillSnapshot): Promise<boolean>;
  isOwnerCurrent?(owner: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
  assertWritable(): void;
  profileHoldGeneration(): number;
  onUsageRefreshed(owner: HostIpcHandlerContext['owner']): void;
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
    signal: ctx.signal,
    // These reads can run while another process owns the profile. A 401 must
    // not turn a browse request into a credential or session mutation.
    skipAutoRefresh: true,
    skipSessionInvalidation: true,
    logLabel: '/api/skills-hub',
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
  type Scan = { owner: HostIpcHandlerContext['owner']; grants?: SkillScanGrants };
  const scans = new Map<string, Scan>();
  type UsageDemand = { canWrite: () => boolean; waiters: Set<AbortSignal>; controller: AbortController; background: boolean };
  type UsageFlight = { demand: UsageDemand; promise: Promise<void>; drain?: Promise<void> };
  // Host has one live profile. Keep the write drain across DB client epochs.
  let usageFlight: UsageFlight | undefined;
  onAppSessionInvalidated(() => {
    scans.clear();
    usageFlight?.demand.controller.abort();
  });

  function assertCurrent(ctx: HostIpcHandlerContext) {
    if (!ctx.owner.dataOwnerId || !isOwnerCurrent(ctx.owner) || isOwnerBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Skill request belongs to an inactive account');
    }
    ctx.signal.throwIfAborted();
  }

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
    if (!isOwnerCurrent(owner) || isOwnerBoundaryPending()) return;
    try { ports.assertWritable(); }
    catch {
      pendingProjectRefresh.set(project, owner);
      if (pendingProjectRefresh.size > 64) pendingProjectRefresh.delete(pendingProjectRefresh.keys().next().value!);
      return;
    }
    pendingProjectRefresh.delete(project);
    if (getProjectRootsSync().some(root => projectRootKey(root) === projectRootKey(project))) {
      await ports.refreshUninstalledProject?.(owner, project);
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
    const revision: Scan = { owner: ctx.owner };
    scans.delete(id);
    scans.set(id, revision);
    if (scans.size > 64) scans.delete(scans.keys().next().value!);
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

  async function readGrant(ctx: HostIpcHandlerContext, source: string) {
    const revision = activeSnapshot(ctx);
    const entries = revision?.grants?.entries ?? [];
    const matches = (grant: Grant) => matchesGrant(grant, source);
    const grant = entries.find(entry => !entry.projectRootKey && matches(entry)) ?? entries.find(matches);
    if (!grant || !revision) throwIpcError('PERMISSION_DENIED', 'Path was not granted by the latest Skill scan');
    const before = { revision, grant, source };
    await requireSameReadGrant(ctx, before);
    return { ...before, access: { grantedRoot: grant.root,
      ...(grant.builtIn || grant.pluginSnapshot ? { attestedRoot: grant.root } : {}) } };
  }

  async function requireSameReadGrant(ctx: HostIpcHandlerContext, { revision, grant, source }: ReadGrant) {
    assertLatest(ctx, revision);
    if (grant.projectRootKey) await requireProject(ctx, revision, grant.projectRootKey);
    if (grant.pluginSnapshot) {
      await requirePluginSnapshot(ctx, revision, grant.pluginSnapshot);
      if (grant.projectRootKey) assertProject(getProjectRootsSync(), grant.projectRootKey);
    }
    assertLatest(ctx, revision);
    if (ownerPathPolicy(ctx.owner.dataOwnerId).foreign(source) || !matchesGrant(grant, source)) {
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

  async function setEnabled(ctx: HostIpcHandlerContext, params: { absolutePath: string; skillId?: string; enabled: boolean }) {
    assertCurrent(ctx);
    ports.assertWritable();
    const holdGeneration = ports.profileHoldGeneration();
    const { record, records, revision } = await requireSkill(ctx, params.absolutePath, params.skillId);
    const { skill } = record;
    const check = () => {
      assertLatest(ctx, revision);
      ports.assertWritable();
      if (holdGeneration !== ports.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Profile availability changed; retry');
      }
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
  return { assertCurrent, scan, readGrant, requireSkill, requireSameSkill, setEnabled, usage, uninstall, retryUninstall };
}
