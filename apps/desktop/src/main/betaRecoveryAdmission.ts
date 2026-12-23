import fs from 'node:fs';
import path from 'node:path';
import { AdmissionError, admissionDiagnosticCode, enterLegacyRecoveryWriter, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { betaRestoreSuffix } from '../shared/betaRecovery.js';

import type { StartupDiagnostic } from './profileStartupDiagnostics.js';

const leases = new Map<string, AdmissionLease>();
const prefix = BRAND_IDENTITY.dbFilePrefix + '-';

export function acquirePendingBetaProfile(directory: string, diagnostic?: StartupDiagnostic) {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    diagnostic?.('beta-recovery', admissionDiagnosticCode(error));
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  if (!names.some(name => name.startsWith(prefix) && name.endsWith('.db' + betaRestoreSuffix))) return;
  const lease = enterLegacyRecoveryWriter(directory, diagnostic);
  try {
    const root = fs.realpathSync.native(directory);
    lease.assertCurrent();
    leases.set(root, lease);
    return {
      release() {
        if (leases.get(root) === lease) leases.delete(root);
        lease.release();
      },
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}

export function assertBetaRecoveryAdmission(file: string) {
  const lease = leases.get(path.dirname(file));
  if (!lease) throw new AdmissionError('WRITER_STILL_RUNNING');
  lease.assertCurrent();
}
