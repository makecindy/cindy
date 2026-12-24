import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
const localPackageSource = fs.readFileSync(new URL('../localPluginPackageCore.ts', import.meta.url), 'utf8');
const sourceReplacement = fs.readFileSync(new URL('../pluginSourceReplacementCore.ts', import.meta.url), 'utf8');

function bodyBetween(startMarker: string, endMarker: string, text = source): string {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe('local update production source gate wiring', () => {
  it('rechecks approved source and broker eligibility under the install lock before stopping the old runtime', () => {
    const body = bodyBetween('async function updateLocalGhostPackageLocked(', 'export async function installOrUpdateLocalGhostPackageFromForge(');
    const classify = body.indexOf('readLocalGhostUpdateSource(');
    const gate = body.indexOf('rejectUnauthorizedTokenBroker(inspected.canonicalManifest, authorizationOverrides)');
    const stop = body.indexOf('runtime.stop(');
    expect(classify).toBeGreaterThanOrEqual(0);
    expect(gate).toBeGreaterThan(classify);
    expect(stop).toBeGreaterThan(gate);
    const archive = body.indexOf('const archiveUpdateOption = sourceArchiveOptions(sourceChanged);');
    const update = body.indexOf('await manager.update(cindyFilePath, {');
    expect(archive).toBeGreaterThan(classify);
    expect(update).toBeGreaterThan(archive);
    expect(body.slice(update, body.indexOf('beforePackageCommit:', update))).toContain('...archiveUpdateOption,');
    expect(bodyBetween('export function sourceArchiveOptions(', 'export function inspectMarketCommit(', sourceReplacement))
      .toContain('return changed ? { sourceStateArchiveId: allocateArchiveInstanceKey() } : {};');
  });

  it('notifies the market only after an owner-current replacement succeeds', () => {
    const body = bodyBetween('async function updateLocalGhostPackageLocked(', 'export async function installOrUpdateLocalGhostPackageFromForge(');
    const reject = body.indexOf("if ('rejection' in result)");
    const notify = body.indexOf('onGhostMarketSourceReplaced?.(instanceId);');
    expect(reject).toBeGreaterThanOrEqual(0);
    expect(notify).toBeGreaterThan(reject);
    expect(body.slice(reject, notify)).toContain('restoreMarketRecord();');
    expect(body.slice(reject, notify)).toContain('throwInstallError(result.rejection);');
    expect(body.slice(reject, notify)).toContain('if (detachMarketRecord && isSameGhostMutationOwner(mutationOwner))');
  });

  it('never borrows the old market or builtin trust for the newly inspected local package', () => {
    const body = bodyBetween('function readLocalGhostUpdateSource(', 'async function updateLocalGhostPackageLocked(');
    expect(body).toContain('manager.readApprovedInstallReceipt(instanceId, previousGhost.approval.revision)');
    expect(body).toContain('classifyGhostLocalUpdateSource({');
    expect(body).toContain('packageSha256: inspected.packageSha256');
    expect(body).toContain('trust: inspected.trust');
    expect(body).toContain('marketRecord: null');
    expect(body).toContain('trustedSource: null');
    expect(body).toContain('legacyFirstPartyEligible: decision.legacyFirstPartyEligible');
  });

  it('checks the selected local update target before computing its legacy gate override', () => {
    const body = bodyBetween('const updateLocalFile = async (', "ipcMain.handle('ghosts:update'");
    const target = body.indexOf('const { inspected, existingForUpdate } = await inspectLocalPluginUpdate(packageInspection(mutationOwner), lizFilePath,');
    const classify = body.indexOf('readLocalGhostUpdateSource(manager, existingForUpdate, inspected, installOrigin)');
    const gate = body.indexOf('rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource.authorizationOverrides)');
    expect(target).toBeGreaterThanOrEqual(0);
    expect(classify).toBeGreaterThan(target);
    expect(gate).toBeGreaterThan(classify);
    expect(body.slice(target, classify)).toContain('expectedPackageSha256, expectedInstalledApproval, expectedInstalledInstanceId, releaseTarget);');

    const inspection = bodyBetween('export async function inspectLocalPluginUpdate(', '\n}', localPackageSource);
    const lookup = inspection.indexOf('const existingForUpdate = findInstalledGhostForLocalUpdate(');
    const reject = inspection.indexOf("if (!existingForUpdate) throwIpcError('PRECONDITION_FAILED'");
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(reject).toBeGreaterThan(lookup);
    expect(inspection.slice(lookup, reject)).toContain('context.manager.list(), inspected.manifest.id, expectedInstalledInstanceId, expectedInstalledApproval,');
    expect(inspection.indexOf('return { inspected, existingForUpdate };')).toBeGreaterThan(reject);
  });

  it('uses the same source decision for Forge updates before entering the common locked transaction', () => {
    const body = bodyBetween('export async function installOrUpdateLocalGhostPackageFromForge(', 'export async function installOrUpdateMarketGhostPackage(');
    expect(body).toContain('readLocalGhostUpdateSource(manager, existingForForge, inspected, installOrigin)');
    expect(body).toContain('? updateSource.authorizationOverrides');
    expect(body).toContain('const ghost = await updateLocalGhostPackageLocked(');
  });
});
