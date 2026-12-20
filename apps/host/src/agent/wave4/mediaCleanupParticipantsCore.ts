import fs from 'node:fs';
import path from 'node:path';
import { isHostProfileAdopted, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createDesktopScanner } from '../profile-coexistence.js';
import type { CleanupParticipants } from './mediaCleanupHandoffCore.js';

type Check = () => void;

export interface MediaCleanupWindows {
  captureDocuments(): { revision: number; complete: boolean; documents: readonly DocumentRegistration[] };
  captureWindowSet(expected: ReadonlySet<DocumentRegistration>): Check;
}

export interface MediaCleanupParticipantPorts {
  profile: string;
  ledger: string;
  owner: HostIpcOwnerStamp;
  windows: MediaCleanupWindows;
  admission(): AdmissionLease | null;
  scanWriters(): Promise<readonly number[]>;
}

export function scanProfileWriters(profile: string) {
  return createDesktopScanner(profile, undefined, undefined, { requireAdmissionClient: true })();
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Media cleanup requires every writer of this profile to be excluded');
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function writerFence(profile: string) {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(profile, '.dev-instances')).sort(); }
  catch (error) { if (!missing(error)) unavailable(); }
  let lock: string | null = null;
  try { lock = fs.readlinkSync(path.join(profile, 'SingletonLock')); }
  catch (error) { if (!missing(error)) unavailable(); }
  return JSON.stringify([names, lock]);
}

export async function captureMediaCleanupParticipants(
  ports: MediaCleanupParticipantPorts,
): Promise<CleanupParticipants & { recheck(): Promise<void> }> {
  const { profile, ledger, windows } = ports;
  const owner = { ...ports.owner };
  const lease = ports.admission();
  if (!lease || lease.profile !== profile || fs.realpathSync.native(profile) !== profile ||
      path.dirname(ledger) !== profile || !isHostProfileAdopted(profile)) unavailable();
  const opened = fs.lstatSync(ledger, { bigint: true });
  if (!opened.isFile() || !opened.ino) unavailable();
  const fence = writerFence(profile);
  const exclusive = () => {
    if (ports.admission() !== lease || !isHostProfileAdopted(profile) || writerFence(profile) !== fence) unavailable();
    lease.assertCurrent();
  };
  exclusive();
  const writers = await ports.scanWriters();
  exclusive();
  const complete = Array.isArray(writers) && writers.length === 0;
  return {
    captureWindowSet: expected => windows.captureWindowSet(expected),
    capture: () => windows.captureDocuments(),
    captureProfiles: () => ({
      complete, assertExclusive: exclusive, assertCurrent: exclusive,
      profiles: [{ root: profile, ledger, owner: { ...owner }, openedLedger: opened }],
    }),
    async recheck() {
      exclusive();
      const now = await ports.scanWriters();
      if (!Array.isArray(now) || now.length) unavailable();
      exclusive();
    },
  };
}
