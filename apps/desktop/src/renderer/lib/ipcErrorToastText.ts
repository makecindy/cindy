import { scheduleUnsupportedDetail } from '@cindy/maker-shared/schedule-errors';

import { i18n } from '@/i18n';
import { replaceRawAppNotRunning } from '../../shared/remoteAppNotRunning';
import { extractIpcError, mapIpcErrorToI18nKey } from '../utils/ipcError';

import { setToastAlertTextFormatter } from './toast';

const ELECTRON_IPC_WRAPPER = /Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/;

export function formatIpcErrorToastText(
  rawMessage: string,
  translate: (key: string) => string | null,
): string {
  const message = replaceRawAppNotRunning(rawMessage, translate);
  const wrapper = ELECTRON_IPC_WRAPPER.exec(message);
  if (!wrapper) return message;
  const before = message.slice(0, wrapper.index);
  const rest = message.slice(wrapper.index + wrapper[0].length);
  const error = new Error(rest);
  const ipcError = extractIpcError(error);
  const translated = ipcError?.code.startsWith('DEVICE_LINK_')
    ? translate(mapIpcErrorToI18nKey(error))
    : null;
  return before + (translated ?? scheduleUnsupportedDetail(ipcError?.message ?? '') ?? rest);
}

export function installIpcErrorToastText(): void {
  setToastAlertTextFormatter((message) =>
    formatIpcErrorToastText(message, (key) => (i18n.exists(key) ? i18n.t(key) : null)),
  );
}
