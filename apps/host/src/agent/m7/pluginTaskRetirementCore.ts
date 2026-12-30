import { captureLinuxPluginRetirement } from './linuxPluginRetirementCore.js';
import type { readLinuxCutover, LinuxPaths } from '../../../../desktop/src/main/linuxCutoverBinding.js';
import type { DatabaseSync } from 'node:sqlite';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';

export function hasPluginTaskRetirement(db: DatabaseSync, owner: string) {
  try {
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name='plugin_task_retirement'").get();
    if (table?.type !== 'table') return false;
    const result = db.prepare(`SELECT
      (SELECT count(*) FROM plugin_task_retirement) AS proofs,
      (SELECT count(*) FROM transport_close) AS receipts,
      (SELECT count(*) FROM plugin_task_retirement p JOIN transport_close r
        ON p.id = r.id AND p.boot = r.boot AND p.scope = r.scope AND p.identity = r.identity
        AND p.owner = r.owner AND p.generation = r.generation WHERE r.owner = ?) AS matches`).get(owner);
    return result?.proofs === 1 && result.receipts === 1 && result.matches === 1;
  } catch {
    return false;
  }
}

type Proof = {
  readonly owner: string;
  readonly assertCurrent: () => void;
  claimed?: HostIpcOwnerStamp;
};

const admitted = new WeakMap<DomainAdmissionLease, Proof>();

function deny(): never {
  throw new Error('Plugin task writer handover unavailable');
}

export function admitRetiredPluginWriter(lease: DomainAdmissionLease, db: DatabaseSync, owner: string, verifyReceipt: () => void) {
  if (!owner || !hasPluginTaskRetirement(db, owner)) return;
  if (admitted.has(lease)) deny();
  admitted.set(lease, { owner, assertCurrent() {
    verifyReceipt();
    if (!hasPluginTaskRetirement(db, owner)) deny();
  } });
}

export function admitImportedPluginWriter(lease: DomainAdmissionLease, paths: LinuxPaths,
  receipt: ReturnType<typeof readLinuxCutover>, sealedAt: string, verifyReceipt: () => void) {
  if (lease.profile !== paths.target || !receipt.plugin || !receipt.owner) return;
  let verifyImport;
  try { verifyImport = captureLinuxPluginRetirement(paths, receipt, sealedAt); }
  catch { return; }
  if (!verifyImport) return;
  if (admitted.has(lease)) deny();
  admitted.set(lease, { owner: receipt.owner, assertCurrent() {
    verifyReceipt();
    if (lease.profile !== paths.target) deny();
    verifyImport();
  } });
}

export function capturePluginTaskWriter(lease: DomainAdmissionLease, current: () => HostIpcOwnerStamp) {
  const proof = admitted.get(lease);
  if (!proof) return null;
  const { dataOwnerId, ownerGeneration } = current();
  if (dataOwnerId !== proof.owner || !Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0) return null;
  const check = () => {
    lease.assertCurrent();
    proof.assertCurrent();
    const now = current();
    if (now.dataOwnerId !== dataOwnerId || now.ownerGeneration !== ownerGeneration ||
        proof.claimed && proof.claimed.ownerGeneration !== ownerGeneration) deny();
  };
  check();
  proof.claimed ??= { dataOwnerId, ownerGeneration };
  return check;
}
