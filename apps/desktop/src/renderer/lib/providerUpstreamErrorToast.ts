import { i18n } from '@/i18n';
import { isInputItemLimitError } from '@/utils/upstreamStatusError';

import { isWindowHidden } from './hiddenAnimationGate';
import { toast } from './toast';

import {
  isRetryableUpstream5xx,
  type ProviderErrorCode,
} from '../../shared/providerErrors';

export { isRetryableUpstream5xx };

export interface ProviderUpstreamErrorPayload {
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  providerName?: string;
  sessionId?: string;
  code: ProviderErrorCode;
  retryable: boolean;
  status: number;
  detail?: string;
}

const foregroundSessions = new Map<string, Set<() => boolean>>();

export function registerForegroundSession(sessionId: string, element: HTMLElement): () => void {
  const normalized = sessionId.trim();
  if (!normalized) return () => {};
  let views = foregroundSessions.get(normalized);
  if (!views) {
    views = new Set();
    foregroundSessions.set(normalized, views);
  }
  const isVisible = () => {
    if (!element.isConnected || !element.checkVisibility({ checkVisibilityCSS: true })) return false;
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0;
  };
  views.add(isVisible);
  return () => {
    if (views.delete(isVisible) && views.size === 0) foregroundSessions.delete(normalized);
  };
}

export function isForegroundSession(sessionId: string | undefined): boolean {
  const normalized = sessionId?.trim();
  if (!normalized) return false;
  const views = foregroundSessions.get(normalized);
  if (!views) return false;
  for (const isVisible of views) {
    if (isVisible()) return true;
  }
  return false;
}

function isWindowVisibleToUser(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true;
  return document.visibilityState === 'visible' && !isWindowHidden();
}

export function handleProviderUpstreamError(payload: ProviderUpstreamErrorPayload): void {
  if (isRetryableUpstream5xx(payload)) return;
  if (!isWindowVisibleToUser() || !isForegroundSession(payload.sessionId)) return;
  const inputLimit = payload.status === 400
    && (payload.code === 'UNKNOWN' || payload.code === 'WIRE_INCOMPATIBLE')
    && isInputItemLimitError(payload.detail ?? '');
  const message = inputLimit
    ? i18n.t('chat.errorBanner.inputItemLimit')
    : i18n.t(`providerError.${payload.code}`, { defaultValue: i18n.t('providerError.UNKNOWN') });
  const text = i18n.t('providerError.upstreamToast', {
    provider: payload.providerName ?? payload.providerId,
    message,
  });
  if (payload.retryable) toast.warning(text);
  else toast.error(text);
}

export function installProviderUpstreamErrorToastListener(): () => void {
  return window.electronAPI.maker.onProviderUpstreamError(handleProviderUpstreamError);
}
