import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { AdmissionError, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { SharedTaskClientIdentity, createSharedTaskRetirement } from './device-link/sharedTaskClientHandoff.js';
import { restartStableIdentity, restartStableScope } from './restartStableIdentityCore.js';

export type Surrender = Awaited<ReturnType<ReturnType<typeof createSharedTaskRetirement>['retire']>>;
type Receipt = { id: string; boot: string; owner: string; generation: number; shared?: unknown };
type Current = () => SharedTaskClientIdentity;
function refuse(): never { throw new AdmissionError('HANDOVER_UNVERIFIED'); }

function recordedScope(directory: string): string {
  try {
    const profile = realpathSync.native(directory);
    const stat = lstatSync(profile, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return refuse();
    return restartStableScope(profile, stat);
  } catch { return refuse(); }
}

export function retiredWriterPath(root: string, owner: string) {
  if (!owner || /[/\\\0]/.test(owner)) return refuse();
  return join(root, 'device-link-ownership-' + owner + '.lock.db');
}

function retiredFile(file: string) {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || !s.ino || s.nlink !== 1n) return refuse();
  return s;
}

export function retirementFileKey(file: string) {
  const s = retiredFile(file);
  return [s.dev, restartStableIdentity(s)].join('/');
}

export function recordedFileKey(file: string) { return restartStableIdentity(retiredFile(file)); }

function validGeneration(n: number) { return Number.isSafeInteger(n) && n >= 0; }

function payload(source: string, target: string, receipt: Receipt, original: SharedTaskClientIdentity) {
  const { owner, ownerGeneration, deviceId, realm, dbEpoch } = original;
  if (owner !== receipt.owner || ownerGeneration !== receipt.generation || !validGeneration(ownerGeneration) ||
      !validGeneration(dbEpoch) || !['global', 'cn'].includes(realm) || typeof deviceId !== 'string' || !deviceId.trim() ||
      recordedScope(original.profile) !== recordedScope(source)) return refuse();
  return { version: 1, boot: receipt.boot, owner, ownerGeneration, dbEpoch, deviceId, realm,
    source: recordedScope(source), target: recordedScope(target), lock: recordedFileKey(retiredWriterPath(source, owner)),
    drained: true, disconnected: true, writerReleased: true };
}

export function transportCloseSql(fields: string[], generation: number, shared: unknown) {
  if (!Number.isSafeInteger(generation)) return refuse();
  const text = (value: string) => "CAST(X'" + Buffer.from(value, 'utf8').toString('hex') + "' AS TEXT)";
  const values = [...fields.map(text), String(generation)];
  if (typeof shared === 'string') values.push(text(shared));
  return `PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
    CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER${shared ? ', shared TEXT' : ''});
    INSERT INTO transport_close VALUES(${values.join(',')}); COMMIT;`;
}

function receiptId(shared: string, linux: boolean) {
  const hex = createHash('sha256').update('shared-retirement-v1:').update(shared).digest('hex');
  return linux ? [hex.slice(0, 8), hex.slice(8, 12), '4' + hex.slice(13, 16), '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-')
    : hex.slice(0, 48);
}

export function withSharedRetirement(source: string, target: string, receipt: Receipt, proof?: Surrender | void) {
  if (proof === undefined) return receipt;
  proof.assertSurrendered();
  if (proof.drained !== true || proof.disconnected !== true || proof.writerReleased !== true) return refuse();
  const shared = JSON.stringify({ nonce: receipt.id, ...payload(source, target, receipt, proof.original) });
  if (Buffer.byteLength(shared) > 1536) return refuse();
  return { ...receipt, id: receiptId(shared, source !== target), shared };
}

export function sharedRetirementBinder(source: string, target: string, receipt: Receipt, check: () => void,
  protect: (owner: string) => void) {
  if (receipt.shared === undefined) return;
  const { shared, id, boot, owner, generation } = receipt;
  let used = false;
  return (lease: AdmissionLease & { assertDeliveryCurrent?(): void }, current: Current) => {
    if (used || typeof shared !== 'string' || !shared || Buffer.byteLength(shared) > 1536) return refuse();
    lease.assertCurrent();
    check();
    let value;
    try { value = JSON.parse(shared); } catch { return refuse(); }
    if (value?.version !== 1 || typeof value.nonce !== 'string' || !value.nonce) return refuse();
    const original = Object.freeze({ profile: source, owner, ownerGeneration: generation, realm: value.realm,
      deviceId: value.deviceId, dbEpoch: value.dbEpoch }) as Readonly<SharedTaskClientIdentity>;
    const { profile, owner: targetOwner, realm, deviceId, ownerGeneration, dbEpoch } = current();
    const captured = Object.freeze({ profile, owner: targetOwner, realm, deviceId, ownerGeneration, dbEpoch });
    const validate = (now = current()) => {
      check();
      if (receiptId(shared, source !== target) !== id ||
          JSON.stringify({ nonce: value.nonce, ...payload(source, target, { id, boot, owner, generation }, original) }) !== shared)
        return refuse();
      if (recordedScope(lease.profile) !== value.target || recordedScope(now.profile) !== value.target ||
          now.owner !== owner || now.realm !== original.realm || now.deviceId !== original.deviceId ||
          !validGeneration(now.ownerGeneration) || !validGeneration(now.dbEpoch) ||
          now.ownerGeneration !== captured.ownerGeneration || now.dbEpoch !== captured.dbEpoch) return refuse();
    };
    const assertCurrent = () => { validate(); lease.assertCurrent(); };
    const assertDeliveryCurrent = () => {
      validate();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    validate(captured);
    assertCurrent();
    if (used) return refuse();
    used = true;
    protect(owner);
    assertCurrent();
    return Object.freeze({ id, boot, original, target: captured, assertCurrent, assertDeliveryCurrent });
  };
}
