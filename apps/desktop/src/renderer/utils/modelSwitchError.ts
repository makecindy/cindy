import { isAcpSpeedUnavailableError } from '@cindy/maker-shared/error-redaction';

import { readModelSwitchNames } from '../../shared/modelSwitchNames';
import { extractIpcError, mapIpcErrorToI18nKey } from './ipcError';

export function modelSwitchErrorText(
  error: unknown,
  t: (key: string, values?: Record<string, string>) => string,
  fallback?: string,
): string {
  if (isAcpSpeedUnavailableError(error instanceof Error ? error.message : String(error))) {
    return t('chat.errorBanner.acpSpeedUnavailable');
  }
  const ipc = extractIpcError(error);
  if (ipc?.code !== 'MODEL_CONTEXT_USAGE_UNKNOWN') return t(mapIpcErrorToI18nKey(error, { fallback }));
  const names = readModelSwitchNames(ipc.message);
  return [
    names?.current && t('chat.errorBanner.currentModelLabel', { model: names.current }),
    names?.target && t('chat.errorBanner.targetModelLabel', { model: names.target }),
    t('ipcError.MODEL_CONTEXT_USAGE_UNKNOWN'),
  ].filter(Boolean).join(' ');
}
