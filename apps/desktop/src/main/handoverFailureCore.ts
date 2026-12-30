import { AdmissionError } from '@cindy/maker-core/handover-error';

const guidance = {
  WRITER: 'WRITER_STILL_RUNNING', REBOOT: 'WRITER_RESTART_REQUIRED', UPDATE: 'WRITER_UPGRADE_REQUIRED',
  CLIENT: 'HOST_PROFILE_ADOPTED', OFFLINE: 'HOST_OFFLINE', BUSY: 'HOST_BUSY', PENDING: 'HANDOVER_PENDING',
  VERIFY: 'HANDOVER_UNVERIFIED', DIRECTORY: 'HANDOVER_UNVERIFIED', LEDGER: 'HANDOVER_UNVERIFIED',
  ENDPOINT: 'HANDOVER_UNVERIFIED', INSTANCE: 'HANDOVER_UNVERIFIED', PROOF: 'HANDOVER_UNVERIFIED', KEYCHAIN: 'KEYCHAIN_UNREADABLE',
} as const;
type Stage = keyof typeof guidance;
const stages = new WeakMap<AdmissionError, Stage>();

export function recoveryFailure(stage: Stage): AdmissionError {
  const error = new AdmissionError('HANDOVER_UNVERIFIED');
  stages.set(error, stage);
  return error;
}

export function recoveryStage(error: unknown): Stage | undefined {
  return error instanceof AdmissionError ? stages.get(error) : undefined;
}

export function recoveryMessage(error: AdmissionError, t: (key: string) => string, switched = false): string {
  const stage = stages.get(error) ?? (error.code === 'WRITER_STILL_RUNNING' ? 'WRITER'
    : error.code === 'WRITER_RESTART_REQUIRED' ? 'REBOOT'
    : error.code === 'WRITER_UPGRADE_REQUIRED' ? 'UPDATE'
    : error.code === 'HOST_PROFILE_ADOPTED' ? 'CLIENT' : 'VERIFY');
  return t('profileHandover.' + (stage === 'REBOOT' && switched ? 'HOST_RESTART_REQUIRED' : guidance[stage])) + '\n\n[PH-' + stage + ']';
}
