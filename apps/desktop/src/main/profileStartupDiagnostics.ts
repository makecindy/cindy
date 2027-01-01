import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { admissionDiagnosticCode, type AdmissionCheck, type AdmissionDiagnosticCode } from '@cindy/maker-core/handover-gate';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

type StartupCheck = AdmissionCheck | 'service-account' | 'service-registration-stat' |
  'service-registration-identity' | 'service-registration-content' | 'service-package-metadata' |
  'service-profile-directory' | 'service-credential-files' | 'service-endpoint-release' |
  'service-attachment' | 'managed-executable' | 'managed-source-metadata' |
  'managed-host-package' | 'managed-host-directory' | 'managed-checksum-manifest' |
  'managed-package-files' | 'managed-tree-observer' | 'managed-release-metadata' | 'managed-package-recheck' | 'managed-route' | 'linux-target' |
  'profile-route' | 'packaged-release' | 'adopted-attachment' | 'attached-client-directory' |
  'client-singleton' | 'direct-service-open' | 'service-registration-changed' | 'beta-recovery' | 'legacy-admission' |
  'desktop-credential-missing' | 'desktop-credential-refused' | 'desktop-credential-unavailable';

export type StartupDiagnostic = (check: StartupCheck, code?: AdmissionDiagnosticCode) => void;

type Branch = 'discovery' | 'managed' | 'unattended' | 'adopted' | 'linux-cutover' |
  'profile-selection' | 'embedded';

const KEPT_STARTUP_RECORDS = 40;

export function startupRecordFile(appData: string, region: string) {
  return path.join(appData, `.cindy-startup-checks-${region}.log`);
}

export function keepStartupRecord(file: string, line: string, now = new Date()) {
  try {
    const kept = (readAtomicFileSync(file) ?? '').split('\n').filter(Boolean).slice(1 - KEPT_STARTUP_RECORDS);
    atomicWriteFileSync(file, [...kept, `${now.toISOString()} ${line.trimEnd()}`, ''].join('\n'));
  } catch { }
}

export function createProfileStartupDiagnostics(write: (line: string) => void) {
  const id = randomUUID();
  return (phase: 'handover' | 'profile-admission' | 'service-recheck', initialBranch: Branch, initialCheck: StartupCheck) => {
    let branch = initialBranch;
    let check = initialCheck;
    let first: { check: StartupCheck; code?: AdmissionDiagnosticCode } | undefined;
    return {
      checking(next: StartupCheck) { check = next; },
      select(next: Branch) { branch = next; },
      record: ((check, code) => { first ??= { check, code }; }) satisfies StartupDiagnostic,
      reject(error: unknown) {
        const reason = first ?? { check, code: admissionDiagnosticCode(error) };
        write(`[cindy] profile-startup id=${id} phase=${phase} branch=${branch} check=${reason.check}${
          reason.code ? ` code=${reason.code}` : ''}\n`);
      },
    };
  };
}
