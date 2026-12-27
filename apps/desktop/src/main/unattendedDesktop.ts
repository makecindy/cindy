import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AdmissionError, admissionDiagnosticCode } from '@cindy/maker-core/handover-gate';
import { recoveryFailure, recoveryStage } from './handoverFailureCore.js';
import { attachAdoptedDesktop, cutoverScope } from './host-cutover-launch.js';
import { cutoverReleaseMatches, parseCutoverReleaseIdentity, type CutoverReleaseIdentity } from './hostReleaseIdentityCore.js';
import { matchesBootJob, prepareProfile, registrationPath, serviceIdentity, type BootIdentity } from './unattendedHostCore.js';

import type { StartupDiagnostic } from './profileStartupDiagnostics.js';

export function clearInheritedServiceAttachment(env: NodeJS.ProcessEnv) {
  const inherited = env.CINDY_UNATTENDED_CLIENT_INSTANCE;
  delete env.CINDY_UNATTENDED_CLIENT_INSTANCE;
  if (inherited && inherited === env.CINDY_HOST_INSTANCE) {
    delete env.CINDY_HOST_API;
    delete env.CINDY_HOST_INSTANCE;
  }
}

const registrationFiles = {
  account: () => userInfo(),
  stat: (file: string) => lstatSync(file, { throwIfNoEntry: false }),
  canonical: (file: string) => realpathSync.native(file),
  read: (file: string) => readFileSync(file, 'utf8'),
};

export function installedService(platform: NodeJS.Platform, region: string, files = registrationFiles,
  diagnostic?: StartupDiagnostic): BootIdentity | null {
  if ((platform !== 'linux' && platform !== 'darwin') || (region !== 'global' && region !== 'cn')) return null;
  let check: Parameters<StartupDiagnostic>[0] = 'service-account';
  try {
    const account = files.account();
    const file = registrationPath({ platform, uid: account.uid, region });
    check = 'service-registration-stat';
    const job = files.stat(file);
    if (!job) return null;
    check = 'service-registration-identity';
    if (!job.isFile() || job.uid !== 0 || job.nlink !== 1 || (job.mode & 0o022) ||
        files.canonical(file) !== file || job.size > 32_768) throw recoveryFailure('VERIFY');
    check = 'service-registration-content';
    const id = serviceIdentity(platform, account, region, '');
    if (!matchesBootJob(id, files.read(file))) throw recoveryFailure('VERIFY');
    return id;
  } catch (error) {
    diagnostic?.(check, admissionDiagnosticCode(error));
    throw recoveryFailure('VERIFY');
  }
}

export function rejectDirectServiceOpen(directory: string, diagnostic?: StartupDiagnostic) {
  try {
    if (!lstatSync(path.join(directory, '.service-key-check'), { throwIfNoEntry: false })) return;
  } catch (error) {
    diagnostic?.('direct-service-open', admissionDiagnosticCode(error));
    throw recoveryFailure('DIRECTORY');
  }
  throw recoveryFailure('CLIENT');
}

export function desktopServiceRelease(resources: string, version: string, region: 'global' | 'cn', diagnostic?: StartupDiagnostic) {
  try {
    const file = path.join(resources, 'cindy-source.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) throw recoveryFailure('VERIFY');
    const { sourceCommit } = JSON.parse(readFileSync(file, 'utf8'));
    const release = parseCutoverReleaseIdentity({ version, commit: sourceCommit, region });
    if (release) return release;
  } catch (error) {
    diagnostic?.('service-package-metadata', admissionDiagnosticCode(error));
    throw recoveryFailure('VERIFY');
  }
  diagnostic?.('service-package-metadata');
  throw recoveryFailure('VERIFY');
}

function checkServiceFiles(id: BootIdentity, expected: CutoverReleaseIdentity, diagnostic: StartupDiagnostic) {
  let check: Parameters<StartupDiagnostic>[0] = 'service-profile-directory';
  try {
    if (!prepareProfile(id, false)) throw recoveryFailure('DIRECTORY');
    check = 'service-credential-files';
    for (const name of ['.service-key-check', 'host-endpoint.json', 'host-api-token']) {
      const file = lstatSync(path.join(id.profile, name), { throwIfNoEntry: false });
      if (!file && name !== '.service-key-check') throw recoveryFailure('OFFLINE');
      if (!file?.isFile() || file.uid !== id.uid || file.nlink !== 1 || file.mode & 0o077 || file.size > 4096)
        throw recoveryFailure('VERIFY');
    }
    check = 'service-endpoint-release';
    const record = JSON.parse(readFileSync(path.join(id.profile, 'host-endpoint.json'), 'utf8'));
    const actual = parseCutoverReleaseIdentity(record);
    if (!actual || actual.region !== id.region) throw recoveryFailure('VERIFY');
    if (!cutoverReleaseMatches(actual, expected).ok) throw recoveryFailure('UPDATE');
  } catch (error) {
    diagnostic(check, admissionDiagnosticCode(error));
    if (error instanceof AdmissionError) throw error;
    throw recoveryFailure('DIRECTORY');
  }
}

export async function attachUnattendedDesktop(
  id: BootIdentity,
  expected: CutoverReleaseIdentity,
  env: NodeJS.ProcessEnv,
  ports = { attach: attachAdoptedDesktop, wait: (ms: number) => delay(ms), now: Date.now },
  diagnostic?: StartupDiagnostic,
) {
  if (expected.region !== id.region) {
    diagnostic?.('service-endpoint-release');
    throw recoveryFailure('VERIFY');
  }
  const deadline = ports.now() + 12_000;
  let backoff = 100;
  for (;;) {
    let failure: Parameters<StartupDiagnostic> | undefined;
    const record: StartupDiagnostic = (...reason) => { failure ??= reason; };
    try {
      checkServiceFiles(id, expected, record);
      const scope = cutoverScope(id.profile);
      const pending = { ...env };
      await ports.attach(id.profile, pending, expected);
      checkServiceFiles(id, expected, record);
      if (scope !== cutoverScope(id.profile)) throw recoveryFailure('DIRECTORY');
      if (!pending.CINDY_HOST_API || !pending.CINDY_HOST_INSTANCE) throw recoveryFailure('PROOF');
      env.CINDY_UNATTENDED_CLIENT_INSTANCE = pending.CINDY_HOST_INSTANCE;
      env.CINDY_HOST_API = pending.CINDY_HOST_API;
      env.CINDY_HOST_INSTANCE = pending.CINDY_HOST_INSTANCE;
      return scope;
    } catch (error) {
      if (!(error instanceof AdmissionError)) {
        diagnostic?.(...(failure ?? ['service-attachment', admissionDiagnosticCode(error)]));
        throw recoveryFailure('VERIFY');
      }
      const stage = recoveryStage(error);
      const remaining = deadline - ports.now();
      if ((stage !== 'OFFLINE' && stage !== 'BUSY') || remaining <= 0) {
        diagnostic?.(...(failure ?? ['service-attachment', admissionDiagnosticCode(error)]));
        throw error;
      }
      await ports.wait(Math.min(backoff, remaining));
      backoff = Math.min(backoff * 2, 1_000);
    }
  }
}
