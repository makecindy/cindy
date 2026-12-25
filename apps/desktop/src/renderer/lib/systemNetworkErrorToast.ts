import { i18n } from '@/i18n';

import { toast } from './toast';

const THROTTLE_MS = 60_000;

const lastShownAt = new Map<string, number>();

interface TransientNetworkErrorPayload {
  code: string;
  address?: string;
  port?: number;
}

export function handleTransientNetworkError(payload: TransientNetworkErrorPayload): void {
  const code = payload.code || 'UNKNOWN';
  const now = Date.now();
  const last = lastShownAt.get(code);
  if (last !== undefined && now - last < THROTTLE_MS) return;
  lastShownAt.set(code, now);

  const message = i18n.t('commonUi.systemErrorTips.transientNetwork', { code });
  toast.error(message);
}

export function installSystemNetworkErrorToastListener(): () => void {
  return window.electronAPI.onSystemTransientNetworkError(handleTransientNetworkError);
}
