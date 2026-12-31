import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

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

    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);

    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    currentOwner = { mode: 'cloud', dataOwnerId: 'u2', generation: 2 };
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
    currentOwner = { ...expectedOwner };

    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    boundaryPending = true;
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
    boundaryPending = false;

    currentGhost = { ...expectedGhost, enabled: false };
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);

    currentGhost = { ...expectedGhost, approval: { state: 'approved', revision: 'r2', packageSha256: 'sha-new' } };
    await expect(stopGhostNodeRuntimeForUpdate(expectedGhost, expectedOwner)).rejects.toThrow('stop timed out');
    waiters.pop()!();
    expect(spawnIfResident).toHaveBeenCalledTimes(1);
  });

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
      '\n}\n\nexport async function installOrUpdateLocalGhostPackageFromForge(',
      helperStart,
    );
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helperBody = source.slice(helperStart, helperEnd);

    const ledgerReadIndex = helperBody.indexOf(
      '= readLocalGhostUpdateSource(',
    );
    const manualUpdate = source.slice(updateEnd, source.indexOf('\n  });', updateEnd));
    expect(manualUpdate).toContain('updateLocalFile(event.sender, captureGhostMutationOwner(),');
    const captureIndex = updateBody.indexOf('mutationOwner: ActiveAppSession');
    const inspectIndex = updateBody.indexOf('await inspectLocalPluginUpdate(packageInspection(mutationOwner), lizFilePath,');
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
      "await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update', updateReleased);",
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

    const inspectionSource = readFileSync(new URL('../localPluginPackageCore.ts', import.meta.url), 'utf8');
    const inspectionStart = inspectionSource.indexOf('async function inspectSelected(');
    const inspectionEnd = inspectionSource.indexOf('\n}', inspectionStart);
    const updateInspectionStart = inspectionSource.indexOf('export async function inspectLocalPluginUpdate(');
    const updateInspectionEnd = inspectionSource.indexOf('\n}', updateInspectionStart);
    expect(inspectionStart).toBeGreaterThanOrEqual(0);
    expect(inspectionEnd).toBeGreaterThan(inspectionStart);
    expect(updateInspectionStart).toBeGreaterThan(inspectionEnd);
    expect(updateInspectionEnd).toBeGreaterThan(updateInspectionStart);
    const updateInspection = inspectionSource.slice(updateInspectionStart, updateInspectionEnd);
    const inspectSelected = updateInspection.indexOf('await inspectSelected(context, file, expectedPackageSha256);');
    expect(inspectSelected).toBeGreaterThanOrEqual(0);
    expect(updateInspection.indexOf('context.assertOwner();')).toBeGreaterThan(inspectSelected);
    expect(inspectionSource.slice(inspectionStart, inspectionEnd)).toContain('await manager.inspect(file, source);');

    expect(ledgerBindIndex).toBeGreaterThan(-1);
    expect(runtimeStopIndex).toBeGreaterThan(ledgerBindIndex);
    expect(ledgerReadIndex).toBeGreaterThan(ledgerBindIndex);
    expect(ledgerReadIndex).toBeLessThan(runtimeStopIndex);
    expect(detachDecisionIndex).toBeGreaterThan(ledgerReadIndex);
    expect(stopAndWaitIndex).toBeLessThan(runtimeStopIndex);
    expect(detachIndex).toBeGreaterThan(stopAndWaitIndex);
    expect(helperBody.indexOf('if (isCurrent?.() === false)')).toBeGreaterThan(-1);
    expect(helperBody.indexOf('if (isCurrent?.() === false)')).toBeLessThan(stopAndWaitIndex);
    expect(oauthLockIndex).toBeGreaterThan(detachIndex);
    expect(oauthLockIndex).toBeGreaterThan(managerUpdateIndex);
    expect(helperBody).toContain('marketLedger.restoreInstallation(');
    expect(helperBody).toContain('...deliveryNamespaceFields(previousGhost)');
    expect(helperBody).toContain('expectedInstalledInstanceId: instanceId,');
    expect(helperBody.indexOf('await manager.confirmUpdatedInstanceNamespace(result.ghost)'))
      .toBeGreaterThan(helperBody.indexOf('manager.update(cindyFilePath,'));
    expect(helperBody).not.toContain('marketLedger.isDefaultInstallSuppressed(');
    expect(helperBody).not.toContain('marketInstallSubject');
    expect(helperBody.match(/marketLedger\.markRemovedRecord\(/g)).toHaveLength(1);
    expect(helperBody).toContain('marketLedger.markRemovedRecord(marketRecord, null)');
    const ledgerSource = readFileSync(
      resolve(process.cwd(), 'src/main/plugin-market/ledger.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const markRemovedStart = ledgerSource.indexOf(
      'markRemovedRecord(record: PluginMarketInstallationRecord, userId: string | null): void {',
    );
    const markRemovedEnd = ledgerSource.indexOf('\n  }\n', markRemovedStart);
    expect(markRemovedStart).toBeGreaterThan(-1);
    expect(markRemovedEnd).toBeGreaterThan(markRemovedStart);
    const markRemovedBody = ledgerSource.slice(markRemovedStart, markRemovedEnd);
    expect(markRemovedBody).toContain('this.publishRemoval(record, userId)');
    const publishStart = ledgerSource.indexOf('private publishRemoval(');
    expect(publishStart).toBeGreaterThan(-1);
    const publishBody = ledgerSource.slice(publishStart, ledgerSource.indexOf('\n  }\n', publishStart));
    const optOutGuard = publishBody.indexOf('if (userId) {');
    const optOutWrite = publishBody.indexOf('data.defaultInstallOptOuts[userId]');
    expect(optOutGuard).toBeGreaterThan(-1);
    expect(optOutWrite).toBeGreaterThan(optOutGuard);
    expect(helperBody).toContain('onPackagePlaced: () => {');
    expect(helperBody).toContain('packagePlaced = true;');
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
    const finalBusyCheck = body.indexOf('expected.beforeRuntimeStopInLock?.();');
    const interruptionCheck = body.indexOf('assertGhostEngineInterruptionConsent(expected.consent, installed);');
    const runtimeStop = body.indexOf('runtime.stop(installedGhostStoragePart(installed));');
    const nodeStop = body.indexOf("await stopGhostNodeRuntimeForUpdate(installed, mutationOwner, 'plugin-update');");
    const appStop = body.indexOf('await stopPluginAppInstance(installedGhostStoragePart(installed));');
    expect(finalBusyCheck).toBeGreaterThan(-1);
    expect(finalBusyCheck).toBeLessThan(interruptionCheck);
    expect(interruptionCheck).toBeLessThan(nodeStop);
    expect(nodeStop).toBeLessThan(runtimeStop);
    expect(runtimeStop).toBeLessThan(appStop);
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
    const archiveOptions = body.indexOf('const archiveUpdateOption = sourceArchiveOptions(expected.sourceChanged);');
    expect(archiveOptions).toBeGreaterThan(appStop);
    expect(updateIndex).toBeGreaterThan(archiveOptions);
    expect(body.slice(updateIndex, commit)).toContain('...archiveUpdateOption,');
    expect(body).toContain('archivedPluginId: archiveUpdateOption.sourceStateArchiveId');
    expect(clearStaleActivity).toBeGreaterThan(confirmNamespace);
    expect(clearStaleActivity).toBeLessThan(body.indexOf('resumeAfterUpdate(result.ghost)'));
    expect(body).toContain('const resumeAfterUpdate = (ghost: InstalledGhost) => { releaseAdmission?.(); spawnIfResident(ghost); };');
    expect(body).not.toContain(
      'pluginStoragePart(createPluginLogicalIdentity(expected.namespace ?? null, expected.ghostId))',
    );
    const restoreIndex = body.lastIndexOf('resumeAfterUpdate(installed);');
    expect(restoreIndex).toBeGreaterThan(updateIndex);
  });

  it('releases the mutation lease for shutdown failures and restores only after confirmed shutdown', () => {
    const updateStart = source.indexOf('const updateLocalFile = async (');
    const updateEnd = source.indexOf("ipcMain.handle('ghosts:update'", updateStart);
    const updateBody = source.slice(updateStart, updateEnd);
    const helperStart = source.indexOf('async function updateLocalGhostPackageLocked(');
    const helperEnd = source.indexOf(
      '\n}\n\nexport async function installOrUpdateLocalGhostPackageFromForge(',
      helperStart,
    );
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helperBody = source.slice(helperStart, helperEnd);

    const waitIndex = helperBody.indexOf(
      "await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update', updateReleased);",
    );
    const oauthLockIndex = helperBody.indexOf(
      'withCredentialMutation: sourceChanged ? undefined : run => withActiveOwnerGhostOauthMutationLock(',
    );
    const updateIndex = helperBody.indexOf('manager.update(cindyFilePath');
    const restoreIndex = helperBody.indexOf(
      'resumeAfterUpdate(previousGhost);',
    );

    expect(waitIndex).toBeGreaterThan(-1);
    expect(waitIndex).toBeLessThan(oauthLockIndex);
    expect(oauthLockIndex).toBeGreaterThan(updateIndex);
    expect(restoreIndex).toBeGreaterThan(waitIndex);
    expect(updateBody).toContain('finally {\n      releaseMutation();');
    const provenanceStart = source.indexOf('function readLocalGhostUpdateSource(');
    const provenanceBody = source.slice(provenanceStart, helperStart);
    expect(provenanceBody).toContain("throwIpcError('INTERNAL', 'Unable to verify the installed Plugin source');");
    expect(provenanceBody).toContain('installationForPlugin({');
    expect(provenanceBody).toContain('...deliveryNamespaceFields(previousGhost)');
    expect(helperBody.indexOf('= readLocalGhostUpdateSource(')).toBeLessThan(waitIndex);
    expect(helperBody).toContain("throwIpcError('INTERNAL', 'Unable to detach the installed Plugin source');");
  });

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
    const mediaSources = readFileSync(new URL('../providerMediaSourcesCore.ts', import.meta.url), 'utf8');
    expect(source).toContain('isAppSessionBoundaryPending: () => isAppSessionBoundaryPending(),');
    expect(mediaSources).toContain('const isGhostBoundaryPending = isAppSessionBoundaryPending;');
    const injections =
      mediaSources.match(/isOwnerBoundaryPending: \(\) => isGhostBoundaryPending\(\)/g)?.length ?? 0;
    expect(injections).toBeGreaterThanOrEqual(2);
  });

  it('Ghost 媒体持久化写入守卫也绑定当前进程的 owner scope', () => {
    const resolveStart = source.indexOf('resolveOwnedMedia: async (ghostId, hash, ownerScopeKey)');
    const saveStart = source.indexOf('saveGhostMedia: async ({ ghostId, media, ownerScopeKey');
    expect(resolveStart).toBeGreaterThan(-1);
    expect(saveStart).toBeGreaterThan(-1);
    const resolveBody = source.slice(resolveStart, resolveStart + 700);
    const saveBody = source.slice(saveStart, saveStart + 700);
    const combinedGuard = 'isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey';
    expect(resolveBody).toContain(combinedGuard);
    expect(saveBody).toContain(combinedGuard);
    expect(source).not.toContain('isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey');
  });

  it('networkSlot 的 saveGhostMedia(as:media fetch 落仓)也绑定本地 owner scope', () => {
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
    const depositStart = source.indexOf('depositMedia: async ({ ghostId, buffer, mimeType, label }) =>');
    expect(depositStart).toBeGreaterThan(-1);
    const depositBody = source.slice(depositStart, depositStart + 1800);
    expect(depositBody).toContain('const ownerScopeKey = activeOwnerScopeKey();');
    expect(depositBody).toContain('isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey');
    expect(depositBody).toContain('assertStillValid: assertOwnerScopeCurrent');
    expect(depositBody).toContain('refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey)');
  });
});
