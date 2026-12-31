import { AdmissionError } from '@cindy/maker-core/handover-error';
import { entryRemedy, type ProfileCheck, type ProfileEntryRemedy } from './managedProfileCheckCore.js';

const guidance = {
  WRITER: 'WRITER_STILL_RUNNING', REBOOT: 'WRITER_RESTART_REQUIRED', UPDATE: 'WRITER_UPGRADE_REQUIRED',
  CLIENT: 'HOST_PROFILE_ADOPTED', OFFLINE: 'HOST_OFFLINE', BUSY: 'HOST_BUSY', PENDING: 'HANDOVER_PENDING',
  VERIFY: 'HANDOVER_UNVERIFIED', DIRECTORY: 'HANDOVER_UNVERIFIED', LEDGER: 'HANDOVER_UNVERIFIED',
  ENDPOINT: 'HANDOVER_UNVERIFIED', INSTANCE: 'HANDOVER_UNVERIFIED', PROOF: 'HANDOVER_UNVERIFIED', KEYCHAIN: 'KEYCHAIN_UNREADABLE',
} as const;
type Stage = keyof typeof guidance;
const stages = new WeakMap<AdmissionError, Stage>();
const refusedEntries = new WeakMap<AdmissionError, { path: string; remedy?: ProfileEntryRemedy }>();
const remedies = { move: 'ENTRY_REFUSED', copy: 'ENTRY_LINKED' } as const;

export function recoveryFailure(stage: Stage): AdmissionError {
  const error = new AdmissionError('HANDOVER_UNVERIFIED');
  stages.set(error, stage);
  return error;
}

export function recoveryStage(error: unknown): Stage | undefined {
  return error instanceof AdmissionError ? stages.get(error) : undefined;
}

export function explainRefusedEntry(error: unknown, profile: string, check: ProfileCheck) {
  if (check.ok || !(error instanceof AdmissionError)) return;
  if (check.path !== undefined && check.kind !== 'missing')
    refusedEntries.set(error, { path: check.path, remedy: entryRemedy(profile, check.path, check.kind) });
}

export function recoveryMessage(
  error: AdmissionError,
  t: (key: string) => string,
  switched = false,
  platform: NodeJS.Platform = process.platform,
): string {
  const stage = stages.get(error) ?? (error.code === 'WRITER_STILL_RUNNING' ? 'WRITER'
    : error.code === 'WRITER_RESTART_REQUIRED' ? 'REBOOT'
    : error.code === 'WRITER_UPGRADE_REQUIRED' ? 'UPDATE'
    : error.code === 'HOST_PROFILE_ADOPTED' ? 'CLIENT' : 'VERIFY');
  const refused = refusedEntries.get(error);
  const text = !refused
    ? [
        t('profileHandover.' + (stage === 'REBOOT' && switched ? 'HOST_RESTART_REQUIRED' : guidance[stage])),
        ...(stage === 'REBOOT' && platform === 'win32' ? [t('profileHandover.WINDOWS_RESTART_NOT_SHUTDOWN')] : []),
      ]
    : refused.remedy ? [t('profileHandover.' + remedies[refused.remedy]), refused.path, t('profileHandover.' + remedies[refused.remedy] + '_HELP')]
      : [t('profileHandover.HANDOVER_UNVERIFIED'), refused.path];
  return [...text, '[PH-' + stage + ']'].join('\n\n');
}
