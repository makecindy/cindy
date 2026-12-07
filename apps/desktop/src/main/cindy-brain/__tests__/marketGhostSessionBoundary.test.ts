import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

// Static, like the other fixture users: loading the fixture parses cindy-brain/index.ts (4.6 s in an
// isolated run), which belongs to collection, not to the 5 s budget of the first test that uses it.
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

/**
 * Regression guards for the market Node-authorization/session-switch race.
 * cindy-brain/index.ts depends on Electron process state and is not safe to
 * import in the Node test environment, so this follows the repository's
 * established source-contract test pattern for main-process auth boundaries.
 */
describe('market Ghost session boundary', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/main/cindy-brain/index.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const availabilitySource = readFileSync(
    resolve(process.cwd(), 'src/main/cindy-brain/ghostAvailability.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const marketServiceSource = readFileSync(
    resolve(process.cwd(), 'src/main/plugin-market/service.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('keeps automatic custom updates bound to the owner captured by synchronization', () => {
    const installStart = marketServiceSource.indexOf('  private async customInstall(');
    const installEnd = marketServiceSource.indexOf(
      '\n  private async installDetail(',
      installStart,
    );
    const installBody = marketServiceSource.slice(installStart, installEnd);
    const automaticStart = marketServiceSource.indexOf('  private async applyAutomaticUpgrades(');
    const automaticEnd = marketServiceSource.indexOf(
      '\n  private localInstallSnapshot(',
      automaticStart,
    );
    const automaticBody = marketServiceSource.slice(automaticStart, automaticEnd);

    expect(installBody).toContain('owner = captureMarketOwner(),');
    expect(installBody).toContain('const ledger = this.ledgerForOwner(owner);');
    expect(installBody).toContain('const manager = this.sourceManagerForOwner(owner);');
    expect(installBody).toContain('requireSameMarketOwner(owner);');
    expect(installBody).toContain(
      'beforePackagePlacement: () => {\n            requireSameMarketOwner(owner);',
    );
    expect(installBody).toContain(
      'afterCommit: async (_installed, _packagedManifest, evidence) => {',
    );
    const afterCommitStart = installBody.indexOf(
      'afterCommit: async (_installed, _packagedManifest, evidence) => {',
    );
    const afterCommitEnd = installBody.indexOf('\n          },\n        }).catch', afterCommitStart);
    const afterCommitBody = installBody.slice(afterCommitStart, afterCommitEnd);
    expect(afterCommitBody).toContain('this.withCapturedLedgerMutation(ledger, () => {');
    expect(afterCommitBody).not.toContain('requireSameMarketOwner(');
    expect(automaticBody).toContain("        { mode: 'automatic' },\n        owner,\n      );");
  });

  it('releases the custom-source cache lease before waiting for install consent', () => {
    const installStart = marketServiceSource.indexOf('  private async customInstall(');
    const installEnd = marketServiceSource.indexOf(
      '\n  private async installDetail(',
      installStart,
    );
    const installBody = marketServiceSource.slice(installStart, installEnd);
    const lease = installBody.indexOf('manager.withDiscoveredSource(');
    const pack = installBody.indexOf('packCustomMarketPlugin(');
    const consent = installBody.indexOf('obtainGhostInstallConsent(');
    expect(lease).toBeGreaterThan(-1);
    expect(pack).toBeGreaterThan(lease);
    expect(consent).toBeGreaterThan(pack);
    expect(installBody.slice(lease, consent)).toContain('packCustomMarketPlugin(');
    expect(installBody.slice(consent)).not.toContain('withDiscoveredSource(');
  });

  it('keeps package placement and market ledger commit in the same owner lease', () => {
    const installStart = source.indexOf(
      'async function installOrUpdateMarketGhostPackageLocked(',
    );
    const installEnd = source.indexOf('\n}\n\ntype GhostUninstallLedgerCompletion', installStart);
    const installBody = source.slice(installStart, installEnd);
    const firstAfterCommit = installBody.indexOf(
      'await expected.afterCommitInLock?.(installedGhost, commitEvidence);',
    );
    const updateAfterCommit = installBody.indexOf(
      'await expected.afterCommitInLock?.(result.ghost, commitEvidence);',
    );
    const release = installBody.indexOf('releaseMutation?.();');

    expect(firstAfterCommit).toBeGreaterThan(-1);
    expect(updateAfterCommit).toBeGreaterThan(firstAfterCommit);
    expect(release).toBeGreaterThan(updateAfterCommit);
    const downloadedPackageStart = marketServiceSource.indexOf('  private async commitDownloadedPackage(');
    expect(downloadedPackageStart).toBeGreaterThan(-1);
    const serverCommitStart = marketServiceSource.indexOf('afterCommitInLock: async (', downloadedPackageStart);
    const serverCommitEnd = marketServiceSource.indexOf('\n        },\n      }).catch', serverCommitStart);
    expect(serverCommitStart).toBeGreaterThan(downloadedPackageStart);
    expect(serverCommitEnd).toBeGreaterThan(serverCommitStart);
    const serverCommitBody = marketServiceSource.slice(serverCommitStart, serverCommitEnd);
    expect(serverCommitBody).toContain('this.withCapturedLedgerMutation(ledger, () => {');
    expect(serverCommitBody).not.toContain('requireSameMarketOwner(');
  });


  it('requires the pre-approval session generation when acquiring the mutation lease', () => {
    const captureStart = source.indexOf(
      'function captureGhostMutationOwner(): ActiveAppSession {',
    );
    const captureEnd = source.indexOf('\n}\n', captureStart);
    const captureBody = source.slice(captureStart, captureEnd);
    expect(captureBody).toContain('isAppSessionBoundaryPending()');
    expect(captureBody).toContain('return getActiveAppSession();');
    expect(captureBody).not.toContain('isGhostSkillProjectionBoundaryStableForOwner');

    const leaseStart = source.indexOf(
      'function beginGhostMutation(expectedOwner?: ActiveAppSession): () => void {',
    );
    const leaseEnd = source.indexOf('\n}\n', leaseStart);
    const leaseBody = source.slice(leaseStart, leaseEnd);
    expect(leaseBody).toContain('isAppSessionBoundaryPending()');
    expect(leaseBody).toContain('currentOwner.mode !== expectedOwner.mode');
    expect(leaseBody).toContain('currentOwner.dataOwnerId !== expectedOwner.dataOwnerId');
    expect(leaseBody).toContain('currentOwner.generation !== expectedOwner.generation');
    expect(leaseBody).not.toContain('isGhostSkillProjectionBoundaryStableForOwner');
  });

  it('captures before async inspection but leases only after install consent revalidation', () => {
    const installStart = source.indexOf(
      'export async function installOrUpdateMarketGhostPackage(',
    );
    const installEnd = source.indexOf(
      '\n}\n\ntype GhostUninstallLedgerCompletion',
      installStart,
    );
    const body = source.slice(installStart, installEnd);

    const captureIndex = body.indexOf(
      'const mutationOwner = captureGhostMutationOwner();',
    );
    // PR #7924 adds a stored-release source argument; the owner/consent order is unchanged.
    const inspectIndex = body.indexOf('await manager.inspect(cindyFilePath,');
    const consentIndex = body.indexOf('verifyGhostPackageApproval(');
    const leaseIndex = body.indexOf(
      'releaseMutation = beginGhostMutation(mutationOwner);',
    );

    expect(captureIndex).toBeGreaterThan(-1);
    expect(inspectIndex).toBeGreaterThan(-1);
    expect(captureIndex).toBeLessThan(inspectIndex);
    expect(consentIndex).toBeGreaterThan(inspectIndex);
    expect(leaseIndex).toBeGreaterThan(consentIndex);
    expect(body).toContain('releaseMutation?.();');
  });

  it('fails owner-scoped plugin reads closed while an account boundary is pending', () => {
    // availableGhosts and findGhostForInstanceId delegate to ghostAvailability.ts
    // (shared with the Node Host); their bodies are checked there.
    expect(source).toContain('return availableGhostsIn(getGhostManager);');
    expect(source).toContain(
      'return findGhostForInstanceIdIn({ getGhostManager, isGhostAvailableForActiveSession, availableGhosts }, id, namespace);',
    );
    const start = availabilitySource.indexOf('export function availableGhostsIn(');
    const end = availabilitySource.indexOf('\n}', start);
    const body = availabilitySource.slice(start, end);
    expect(body).toContain('if (isAppSessionBoundaryPending()) return [];');
    expect(source).toContain(
      'const resolved = resolveInstalledGhost(availableGhosts(), id, namespace);',
    );
    const resolverStart = availabilitySource.indexOf('export function findGhostForInstanceIdIn(');
    const resolverBody = availabilitySource.slice(resolverStart, availabilitySource.indexOf('\n}', resolverStart));
    expect(resolverBody.match(/availableGhosts\(\)/g)).toHaveLength(1);
    expect(resolverBody).toContain('resolvePluginInstanceQuery(lookup.availableGhosts(), id, namespace)');
    expect(resolverBody).not.toContain('findInstalledGhostByInstanceId');
    // The exact-key fast path fails closed at an account boundary and keeps the
    // active-session availability filter that availableGhosts() applies.
    const fastPathStart = resolverBody.indexOf('if (namespace === undefined) {');
    expect(fastPathStart).toBeGreaterThanOrEqual(0);
    const fastPath = resolverBody.slice(fastPathStart, resolverBody.indexOf('\n  }', fastPathStart));
    expect(fastPath).toContain('if (isAppSessionBoundaryPending()) return null;');
    expect(fastPath.indexOf('isAppSessionBoundaryPending()')).toBeLessThan(fastPath.indexOf('findInstalledInstance(id)'));
    expect(fastPath).toContain('isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) ? ghost : null');
    expect(source.match(/getGhost: findAvailableGhost/g)?.length ?? 0).toBe(0);
    expect(source.match(/getGhost: findGhostForInstanceId/g)?.length ?? 0).toBeGreaterThanOrEqual(12);
    expect(resolverBody).toContain(
      "return resolved.status === 'unique' ? resolved.ghost : null;",
    );
    const projectionSource = readFileSync(resolve(process.cwd(), 'src/main/cindy-brain/ghostUnreadProjection.ts'), 'utf8');
    expect(source).toContain('projectVisibleGhostUnread(entries, availableGhosts())');
    expect(projectionSource).toContain('availableByInstanceId.get(entry.ghostId)');
    expect(source).toContain('hasCardSlot: (ghostId) => {');
    expect(source).toContain('const g = findGhostForPhysicalStoragePart(ghostId);');
    expect(source).toContain(
      'export async function getGhostLibraryOverview(ghostId: string): Promise<GhostLibraryOverview> {',
    );
    const overviewStart = source.indexOf(
      'export async function getGhostLibraryOverview(ghostId: string)',
    );
    expect(source.slice(overviewStart, overviewStart + 280)).toContain(
      'const ghost = findGhostForInstanceId(ghostId);',
    );
    const assessStart = source.indexOf(
      'export function getGhostSetupAssessment(ghostId: string)',
    );
    const assessBody = source.slice(assessStart, assessStart + 1600);
    expect(assessBody).toContain('const ghost = findGhostForInstanceId(ghostId);');
    expect(assessBody).toContain('const storeId = installedGhostStoragePart(ghost);');
    expect(assessBody).toContain('getGhostSetupProbes(storeId, runtimeManifest)');
    expect(assessBody).not.toContain('oauthManager.listAccounts(ghostId, key)');
    const probesStart = source.indexOf('function getGhostSetupProbes(');
    const probesBody = source.slice(probesStart, source.indexOf('export function getGhostSetupAssessment', probesStart));
    expect(probesBody).toContain('pluginSetupProbes({');
    expect(probesBody).toContain('}, storeId, runtimeManifest)');
    expect(probesBody).not.toContain('oauthManager.listAccounts(ghostId, key)');
    expect(source).toContain('return findGhostForInstanceId(id)?.manifest.name ?? null;');
  });

  it('blocks relocation and source archival while a private filesystem request is in flight', () => {
    const start = source.indexOf('function assertGhostRelocationIdle(part: string): void {');
    const guard = source.slice(start, source.indexOf('\n}', start));
    expect(guard).toContain('fsSlotSingleton?.hasInFlightRequests(part)');
    expect(source).toContain('assertGhostRelocationIdle(fromPart);');
    expect(source).toContain('if (sourceChanged) assertGhostRelocationIdle(instanceId);');
    expect(source).toContain('if (expected.sourceChanged) assertGhostRelocationIdle(installedGhostStoragePart(installed));');
  });

  // Codex 4431200348: a handoff stored but not yet dispatched must hold off a
  // source change, or its copies move to the archive key under the call. Unit, real gate.
  it('blocks relocation while a stored handoff has not finished dispatch', async () => {
    const { assertGhostRelocationIdle } = createGhostProductionCallbacks<{ assertGhostRelocationIdle(part: string): void }>(
      { functions: ['assertGhostRelocationIdle'] },
    )({
      hasPendingGhostCalls: () => false, hasRunningGhostErrand: () => false, hasRunningGhostCindyWork: () => false,
      hasRunningPluginEngineTurn: (part: string) => part === 'harness-busy',
      fsSlotSingleton: null, networkSlotSingleton: null,
      isGhostHandoffBusy: (part: string) => part === 'busy',
    });
    expect(() => assertGhostRelocationIdle('busy')).toThrow('Ghost relocation is waiting for active work to finish');
    expect(() => assertGhostRelocationIdle('harness-busy')).toThrow('Ghost relocation is waiting for active work to finish');
    expect(() => assertGhostRelocationIdle('idle')).not.toThrow();
  });

  // 测试价值
  // - 生产入口与可观察结果：stopGhostNodeRuntimeForUpdate 在 stopAndWait 超时放弃后，仅当旧进程排空且
  //   owner、启用状态、安装目录/版本/批准指纹均未变化时调用 spawnIfResident 解除 harnessSpawnBlocked。
  // - Bug／规则依据：2026-11-28 实机故障（stopAndWait 超时后插件引擎启动闸永久卡死）与 plugin-security-and-authoring.md。
  // - 现有覆盖缺口：本文件既有边界用例仅校验正常落盘与回滚分支，未覆盖 stopAndWait 超时后的延迟恢复守门。
  // - 最小失败输入：同 owner 未变时恢复；切换 owner / 停用插件 / 批准变化时拒绝恢复。
  // - tier：unit（生产函数回调沙箱，零外部 I/O）。
  it('restores via spawnIfResident after stop timeout only while owner, enabled state and approval stay unchanged', async () => {
    const { ghostInstallApprovalToken } = await import('../../../shared/ghost.js');
    const expectedOwner = { mode: 'cloud', dataOwnerId: 'u1', generation: 1 };
    let currentOwner = { ...expectedOwner };
    let boundaryPending = false;
    const expectedGhost = {
      dir: '/plugins/agy',
      enabled: true,
      manifest: { version: '1.2.0' },
      approval: { state: 'approved', revision: 'r1', packageSha256: 'sha-old' },
    };
    let currentGhost: typeof expectedGhost | null = { ...expectedGhost };
    const waiters: Array<() => void> = [];
    const spawnIfResident = vi.fn();
    const { stopGhostNodeRuntimeForUpdate } = createGhostProductionCallbacks<{
      stopGhostNodeRuntimeForUpdate(ghost: unknown, owner: unknown): Promise<void>;
    }>({ functions: ['isSameGhostMutationOwner', 'stopGhostNodeRuntimeForUpdate'] })({
      isAppSessionBoundaryPending: () => boundaryPending,
      getActiveAppSession: () => currentOwner,
      getGhostNodeRuntimeBroker: () => ({
        stopAndWait: vi.fn().mockRejectedValue(new Error('stop timed out')),
        whenProcessesExited: (_id: string, cb: () => void) => { waiters.push(cb); },
      }),
      installedGhostStoragePart: () => '_root__agy',
      findGhostForInstanceId: () => currentGhost,
      log: { info: vi.fn() },
      ghostInstallApprovalToken,
      spawnIfResident,
    });

    // Unchanged owner & install -> resumes.
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);

    // Owner changed -> must not resume.
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    currentOwner = { mode: 'cloud', dataOwnerId: 'u2', generation: 2 };
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
    currentOwner = { ...expectedOwner };

    // Boundary pending -> must not resume.
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    boundaryPending = true;
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
    boundaryPending = false;

    // Plugin disabled -> must not resume.
    currentGhost = { ...expectedGhost, enabled: false };
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);

    // Package approval changed -> must not resume.
    currentGhost = { ...expectedGhost, approval: { state: 'approved', revision: 'r2', packageSha256: 'sha-new' } };
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
  });

  // Codex 4431230310: the idle check passes before awaits inside the move, so new
  // handoffs must be refused for the whole source change. Unit, real wrapper + store.
  it('refuses new handoff holds from before the idle check until relocation ends', async () => {
    const { GhostHandoffStore } = await import('../handoffStore.js');
    const store = new GhostHandoffStore({ root: () => '/unused' });
    const during: Array<unknown> = [];
    const { relocateGhostUserData } = createGhostProductionCallbacks<{
      relocateGhostUserData(from: string, to: string): Promise<void>;
    }>({ functions: ['relocateGhostUserData'] })({
      getGhostHandoffStore: () => store,
      withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
      relocateIdleGhostUserData: async () => {
        during.push(store.hold('old'), store.hold('archive'));
        throw new Error('move failed');
      },
    });
    await expect(relocateGhostUserData('old', 'archive')).rejects.toThrow('move failed');
    expect(during).toEqual([null, null]);
    expect(store.hold('old')).toBeTypeOf('function');
  });

  // Codex 4431705287: a settings delete must not race the folder move of a source change.
  // Unit, real IPC callback + real store on a temp root.
  it('holds the instance for a settings delete and refuses one during a source change', async () => {
    const { GhostHandoffStore } = await import('../handoffStore.js');
    const { GHOST_HANDOFF_REF_RE } = await import('../../../shared/ghost.js');
    const nodeFs = await import('node:fs');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const root = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'ghost-handoff-delete-'));
    try {
      const store = new GhostHandoffStore({ root: () => root });
      const [first, second] = await store.import('art', [
        { name: 'a.csv', bytes: new TextEncoder().encode('1') }, { name: 'b.csv', bytes: new TextEncoder().encode('2') },
      ], () => {});
      const busy: boolean[] = [];
      const remove = store.delete.bind(store);
      vi.spyOn(store, 'delete').mockImplementation((...args) => { busy.push(store.isBusy('art')); return remove(...args); });
      const { handoffDelete } = createGhostProductionCallbacks<{ handoffDelete(event: unknown, id: unknown, ref: unknown): Promise<unknown> }>({
        callbacks: { handoffDelete: ['ipcMain.handle', 'ghosts:handoff-delete'] },
      })({
        assertTrustedAppRendererEvent: () => {}, handoffStorageKey: () => 'art', GHOST_HANDOFF_REF_RE,
        getGhostHandoffStore: () => store,
        throwIpcError: (code: string, message: string) => { throw Object.assign(new Error(message), { code }); },
      });

      const unblock = store.blockForRelocation(['art']);
      await expect(handoffDelete({}, 'art', first!.ref)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      unblock();
      await expect(handoffDelete({}, 'art', second!.ref)).resolves.toEqual({ existed: true });
      expect(busy).toEqual([true]);
      expect(store.isBusy('art')).toBe(false);
      expect((await store.list('art')).map((file) => file.name)).toEqual(['a.csv']);
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows explicit local replacement and detaches market routing before landing', () => {
    const updateStart = source.indexOf('const updateLocalFile = async (');
    const updateEnd = source.indexOf("ipcMain.handle('ghosts:update'", updateStart);
    const updateBody = source.slice(updateStart, updateEnd);
    const helperStart = source.indexOf('async function updateLocalGhostPackageLocked(');
    const helperEnd = source.indexOf(
      '\n}\n\n/**\n * Forge 的显式安装入口。',
      helperStart,
    );
    const helperBody = source.slice(helperStart, helperEnd);

    const ledgerReadIndex = helperBody.indexOf(
      '= readLocalGhostUpdateSource(',
    );
    const manualUpdate = source.slice(updateEnd, source.indexOf('\n  });', updateEnd));
    expect(manualUpdate).toContain('updateLocalFile(event.sender, captureGhostMutationOwner(),');
    const captureIndex = updateBody.indexOf('mutationOwner: ActiveAppSession');
    const inspectIndex = updateBody.indexOf('await manager.inspect(lizFilePath)');
    const leaseIndex = updateBody.indexOf('const releaseMutation = beginGhostMutation(mutationOwner);');
    const helperCallIndex = updateBody.indexOf('updateLocalGhostPackageLocked(');
    const ledgerBindIndex = helperBody.indexOf('const marketLedger = getPluginMarketLedger().bind(');
    const detachDecisionIndex = helperBody.indexOf(
      'const detachMarketRecord = Boolean(marketRecord?.installed)',
    );
    const runtimeStopIndex = helperBody.indexOf(
      'runtime.stop(instanceId)',
    );
    const stopAndWaitIndex = helperBody.indexOf(
      "await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update');",
    );
    const oauthLockIndex = helperBody.indexOf(
      'withCredentialMutation: sourceChanged ? undefined : run => withActiveOwnerGhostOauthMutationLock(',
    );
    const managerUpdateIndex = helperBody.indexOf('manager.update(cindyFilePath,');
    const detachIndex = helperBody.indexOf(
      'marketLedger.markRemovedRecord(marketRecord, null)',
    );

    expect(captureIndex).toBeGreaterThan(-1);
    expect(captureIndex).toBeLessThan(inspectIndex);
    expect(leaseIndex).toBeGreaterThan(inspectIndex);
    expect(helperCallIndex).toBeGreaterThan(leaseIndex);
    expect(ledgerBindIndex).toBeGreaterThan(-1);
    expect(runtimeStopIndex).toBeGreaterThan(ledgerBindIndex);
    expect(ledgerReadIndex).toBeGreaterThan(ledgerBindIndex);
    expect(ledgerReadIndex).toBeLessThan(runtimeStopIndex);
    expect(detachDecisionIndex).toBeGreaterThan(ledgerReadIndex);
    expect(stopAndWaitIndex).toBeGreaterThan(runtimeStopIndex);
    // 只有确认旧进程退出，才切断旧市场的自动更新路由；等待失败时保留原路由，
    // 也不会尝试恢复第二份 resident 进程。
    expect(detachIndex).toBeGreaterThan(stopAndWaitIndex);
    expect(helperBody.indexOf('if (isCurrent?.() === false)')).toBeGreaterThan(-1);
    expect(helperBody.indexOf('if (isCurrent?.() === false)')).toBeLessThan(stopAndWaitIndex);
    expect(oauthLockIndex).toBeGreaterThan(detachIndex);
    // The manager lane now precedes credential acquisition; source archival
    // takes/releases its source lock before migrating incoming references.
    expect(oauthLockIndex).toBeGreaterThan(managerUpdateIndex);
    expect(helperBody).toContain('marketLedger.restoreInstallation(');
    expect(helperBody).toContain('...deliveryNamespaceFields(previousGhost)');
    expect(helperBody).toContain('expectedInstalledInstanceId: instanceId,');
    expect(helperBody.indexOf('await manager.confirmUpdatedInstanceNamespace(result.ghost)'))
      .toBeGreaterThan(helperBody.indexOf('manager.update(cindyFilePath,'));
    expect(helperBody).not.toContain('marketLedger.isDefaultInstallSuppressed(');
    expect(helperBody).not.toContain('marketInstallSubject');
    expect(helperBody).toContain('用户显式卸载，不得产生 default-install opt-out');
    expect(helperBody).toContain('onPackagePlaced: () => {');
    expect(helperBody).toContain('packagePlaced = true;');
    // The rollback condition and first action are the contract, not nesting indentation.
    expect(helperBody).toMatch(/if \(!packagePlaced\) \{\n[ \t]+restoreMarketRecord\(\);/);
    expect(updateBody).toContain('releaseMutation();');
    expect(helperBody).not.toContain('GHOST_SOURCE_CONFLICT');
  });

  it('forwards the first-install check into package placement and guards update entry', () => {
    const installStart = source.indexOf(
      'async function installOrUpdateMarketGhostPackageLocked(',
    );
    const installEnd = source.indexOf(
      '\n}\n\ntype GhostUninstallLedgerCompletion',
      installStart,
    );
    const body = source.slice(installStart, installEnd);
    const initialBranch = body.slice(
      body.indexOf('if (!installed) {'),
      body.indexOf('const runtime = getGhostRuntime();'),
    );

    // plugin-security-and-authoring §3: check cancellation at the actual transaction hooks.
    const placement = initialBranch.indexOf('beforePackagePlacement: () => {');
    expect(placement).toBeGreaterThan(-1);
    const placementHook = initialBranch.slice(placement, initialBranch.indexOf('},', placement));
    expect(placementHook).toContain('expected.assertCurrent?.();');
    expect(placementHook).toContain('expected.beforeCommitInLock?.();');
    expect(body.match(/expected\.beforeCommitInLock\?\.\(\);/g)).toHaveLength(2);
    const commit = body.indexOf('beforePackageCommit: () => {');
    expect(commit).toBeGreaterThan(-1);
    expect(body.slice(commit, body.indexOf('},', commit))).toContain('expected.assertCurrent?.();');

    const waitIndex = body.indexOf(
      'await stopGhostNodeRuntimeForUpdate(',
    );
    const oauthLockIndex = body.indexOf(
      ': run => withActiveOwnerGhostOauthMutationLock(installedGhostStoragePart(installed)',
    );
    const updateIndex = body.indexOf('manager.update(cindyFilePath,');

    expect(waitIndex).toBeGreaterThan(-1);
    expect(waitIndex).toBeLessThan(oauthLockIndex);
    expect(oauthLockIndex).toBeGreaterThan(updateIndex);
    expect(body).toContain('runtime.stop(installedGhostStoragePart(installed));');
    expect(body).toContain(
      "await stopGhostNodeRuntimeForUpdate(installed, mutationOwner, 'plugin-update');",
    );
    // 竞态守卫：最终忙碌复核、runtime.stop 与 broker 停止之间不能有 await。
    const finalBusyCheck = body.indexOf('expected.beforeRuntimeStopInLock?.();');
    const interruptionCheck = body.indexOf('assertGhostEngineInterruptionConsent(expected.consent, installed);');
    const runtimeStop = body.indexOf('runtime.stop(installedGhostStoragePart(installed));');
    const nodeStop = body.indexOf("await stopGhostNodeRuntimeForUpdate(installed, mutationOwner, 'plugin-update');");
    const appStop = body.indexOf('await stopPluginAppInstance(installedGhostStoragePart(installed));');
    expect(finalBusyCheck).toBeGreaterThan(-1);
    expect(finalBusyCheck).toBeLessThan(interruptionCheck);
    expect(interruptionCheck).toBeLessThan(runtimeStop);
    expect(runtimeStop).toBeLessThan(nodeStop);
    expect(nodeStop).toBeLessThan(appStop);
    expect(body.slice(finalBusyCheck, nodeStop)).not.toMatch(/await/);
    expect(body).toContain('runtime.resetFuse(installedGhostStoragePart(result.ghost));');
    expect(body).toContain('...(!previousRelId ? { expectedInstalledInstanceId: installedGhostStoragePart(installed) } : {}),');
    const confirmNamespace = body.indexOf('await manager.confirmUpdatedInstanceNamespace(result.ghost,');
    expect(confirmNamespace).toBeGreaterThan(body.indexOf('await expected.afterCommitInLock?.(result.ghost, commitEvidence)'));
    const clearStaleActivity = body.indexOf('await clearStalePluginPageActivityOnKeyChange(');
    const pageSource = body.indexOf('const previousPageSourceKey = getPluginSessionCleanupKey(installed);');
    const updateCommitCheck = body.indexOf('expected.beforeCommitInLock?.();', pageSource);
    expect(pageSource).toBeGreaterThan(-1);
    expect(updateCommitCheck).toBeGreaterThan(pageSource);
    expect(updateCommitCheck).toBeLessThan(finalBusyCheck);
    expect(body).toContain('const archiveUpdateOption = expected.sourceChanged ? { sourceStateArchiveId: ghostSourceStateArchiveId(installed) } : {};');
    expect(body).toContain('archivedPluginId: archiveUpdateOption.sourceStateArchiveId');
    expect(clearStaleActivity).toBeGreaterThan(confirmNamespace);
    expect(clearStaleActivity).toBeLessThan(body.indexOf('spawnIfResident(result.ghost)'));
    expect(body).not.toContain(
      'pluginStoragePart(createPluginLogicalIdentity(expected.namespace ?? null, expected.ghostId))',
    );
    const restoreIndex = body.lastIndexOf('spawnIfResident(installed);');
    expect(restoreIndex).toBeGreaterThan(updateIndex);
  });

  it('releases the mutation lease for shutdown failures and restores only after confirmed shutdown', () => {
    const updateStart = source.indexOf('const updateLocalFile = async (');
    const updateEnd = source.indexOf("ipcMain.handle('ghosts:update'", updateStart);
    const updateBody = source.slice(updateStart, updateEnd);
    const helperStart = source.indexOf('async function updateLocalGhostPackageLocked(');
    const helperEnd = source.indexOf(
      '\n}\n\n/**\n * Forge 的显式安装入口。',
      helperStart,
    );
    const helperBody = source.slice(helperStart, helperEnd);

    const waitIndex = helperBody.indexOf(
      "await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update');",
    );
    const oauthLockIndex = helperBody.indexOf(
      'withCredentialMutation: sourceChanged ? undefined : run => withActiveOwnerGhostOauthMutationLock(',
    );
    const updateIndex = helperBody.indexOf('manager.update(cindyFilePath');
    const restoreIndex = helperBody.indexOf(
      'spawnIfResident(previousGhost);',
    );

    // stopAndWait must be called before manager.update (safe directory
    // replacement on Windows). The owner lease is outside the per-id lock
    // per the documented invariant (owner lease → per-id lock).
    expect(waitIndex).toBeGreaterThan(-1);
    expect(waitIndex).toBeLessThan(oauthLockIndex);
    expect(oauthLockIndex).toBeGreaterThan(updateIndex);
    // spawnIfResident is in the market-provenance catch block, after
    // stopAndWait (rollback if provenance check fails).
    expect(restoreIndex).toBeGreaterThan(waitIndex);
    expect(updateBody).toContain('finally {\n      releaseMutation();');
    const provenanceStart = source.indexOf('function readLocalGhostUpdateSource(');
    const provenanceBody = source.slice(provenanceStart, helperStart);
    expect(provenanceBody).toContain("throwIpcError('INTERNAL', 'Unable to verify the installed Plugin source');");
    expect(provenanceBody).toContain('installationForPlugin({');
    expect(provenanceBody).toContain('...deliveryNamespaceFields(previousGhost)');
    expect(helperBody.indexOf('= readLocalGhostUpdateSource(')).toBeLessThan(waitIndex);
    // Both in-place update paths stop through one helper: a failed wait rethrows (no immediate
    // second resident), and restores the old version only after the stuck processes really exit.
    const stopHelperStart = source.indexOf('async function stopGhostNodeRuntimeForUpdate(');
    const stopHelper = source.slice(stopHelperStart, source.indexOf('\n}\n', stopHelperStart));
    expect(stopHelper.indexOf('await broker.stopAndWait(instanceId, reason);')).toBeGreaterThan(-1);
    expect(stopHelper.indexOf('broker.whenProcessesExited(instanceId,'))
      .toBeGreaterThan(stopHelper.indexOf('} catch (error) {'));
    expect(stopHelper.indexOf('spawnIfResident(current);'))
      .toBeGreaterThan(stopHelper.indexOf('broker.whenProcessesExited(instanceId,'));
    expect(stopHelper).toContain('throw error;');
    expect(helperBody).toContain("throwIpcError('INTERNAL', 'Unable to detach the installed Plugin source');");
  });

  // #14989 · unit: library reattach also uses this production stop helper. Only actual update
  // transactions may supply update context; a successful drain alone does not prove an update.
  it.each([undefined, 'plugin-update'] as const)('forwards only explicit update context (%s)', async (reason) => {
    const stopAndWait = vi.fn(async () => {});
    const owner = { mode: 'local', dataOwnerId: 'fixture', generation: 1 };
    const { stopGhostNodeRuntimeForUpdate } = createGhostProductionCallbacks<{
      stopGhostNodeRuntimeForUpdate(ghost: unknown, owner: unknown, reason?: 'plugin-update'): Promise<void>;
    }>({ functions: ['stopGhostNodeRuntimeForUpdate'] })({
      getActiveAppSession: () => owner,
      getGhostNodeRuntimeBroker: () => ({ stopAndWait }),
    });
    await stopGhostNodeRuntimeForUpdate({
      manifest: { id: 'fixture', version: '1.0.0' }, namespace: null, dir: '/plugins/fixture',
    }, owner, reason);
    expect(stopAndWait).toHaveBeenCalledWith('fixture', reason);
  });

  it('Ghost 媒体在途守卫只依赖当前进程的 AppSession owner 边界', () => {
    const helperStart = source.indexOf('function isGhostBoundaryPending(): boolean {');
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = source.indexOf('\n}\n', helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    expect(helperBody).toContain('isAppSessionBoundaryPending()');
    expect(helperBody).not.toContain('isGhostSkillProjectionBoundaryStableForOwner');
    // 两处 Ghost 专属消费点(xAI 通道与 GhostCindySlot)都必须走 helper。
    const injections =
      source.match(/isOwnerBoundaryPending: \(\) => isGhostBoundaryPending\(\)/g)?.length ?? 0;
    expect(injections).toBeGreaterThanOrEqual(2);
  });

  it('Ghost 媒体持久化写入守卫也绑定当前进程的 owner scope', () => {
    // 这两处是 GhostCindySlot 的源图读取与结果挂引用 deps。
    // 跨 await 的守卫必须同时检查本进程边界与 scope generation。
    const resolveStart = source.indexOf('resolveOwnedMedia: async (ghostId, hash, ownerScopeKey)');
    const saveStart = source.indexOf('saveGhostMedia: async ({ ghostId, media, ownerScopeKey');
    expect(resolveStart).toBeGreaterThan(-1);
    expect(saveStart).toBeGreaterThan(-1);
    const resolveBody = source.slice(resolveStart, resolveStart + 700);
    const saveBody = source.slice(saveStart, saveStart + 700);
    const combinedGuard = 'isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey';
    expect(resolveBody).toContain(combinedGuard);
    expect(saveBody).toContain(combinedGuard);
    // generation 不能退化成只看 pending 位。
    expect(source).not.toContain('isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey');
  });

  it('networkSlot 的 saveGhostMedia(as:media fetch 落仓)也绑定本地 owner scope', () => {
    // networkSlot 与 cindy 槽是两个独立实现,签名不带 ownerScopeKey(在函数体开头
    // 捕获)。它的落仓路径(ghost-gallery 作品归属 + recordGhostCallMedia)必须同样
    // 有本地 owner 守卫 + assertStillValid + 补偿 journal,否则账号切换期间的
    // as:'media' fetch 仍可能落仓到错误 owner 的画廊。
    const networkStart = source.indexOf('saveGhostMedia: async ({ ghostId, buffer, mimeType, label, callId, assertStillValid }) =>');
    expect(networkStart).toBeGreaterThan(-1);
    const networkBody = source.slice(networkStart, networkStart + 1800);
    expect(networkBody).toContain('const ownerScopeKey = activeOwnerScopeKey();');
    expect(networkBody).toContain('assertStillValid?.();');
    expect(source).toContain('captureRequestGuard: captureGhostNetworkRequestGuard');
    expect(source).toContain('networkSlotSingleton?.hasInFlightRequests(part)');
    expect(networkBody).toContain('isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey');
    expect(networkBody).toContain('assertStillValid: assertOwnerScopeCurrent');
    expect(networkBody).toContain('refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey)');
  });

  it('depositMedia(ghost-deposit 寄存器落仓)也绑定本地 owner scope', () => {
    // 寄存器引用按 ghostId 落到 owner 作用域账本(originKind:'user' 但 refId 仍是意识),
    // 本进程账号切换时必须 fail closed,与 saveGhostMedia 同口径。
    const depositStart = source.indexOf('depositMedia: async ({ ghostId, buffer, mimeType, label }) =>');
    expect(depositStart).toBeGreaterThan(-1);
    const depositBody = source.slice(depositStart, depositStart + 1800);
    expect(depositBody).toContain('const ownerScopeKey = activeOwnerScopeKey();');
    expect(depositBody).toContain('isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey');
    expect(depositBody).toContain('assertStillValid: assertOwnerScopeCurrent');
    expect(depositBody).toContain('refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey)');
  });
});
