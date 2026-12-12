import { i18n } from '@/i18n';

import { isWindowHidden } from './hiddenAnimationGate';
import { toast, type ToastOptions } from './toast';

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
  errorType?: string;
  reqId?: number;
}

const SAFE_ERROR_TYPE_RE = /^[a-z0-9_]{1,64}$/;

function formatUpstreamDiagnosticMeta(payload: ProviderUpstreamErrorPayload): string | null {
  const parts: string[] = [];
  if (Number.isInteger(payload.status) && payload.status >= 400 && payload.status <= 599) {
    parts.push(`HTTP ${payload.status}`);
  }
  const errorType = payload.errorType?.trim();
  if (errorType && SAFE_ERROR_TYPE_RE.test(errorType)) {
    parts.push(errorType);
  }
  if (typeof payload.reqId === 'number' && Number.isSafeInteger(payload.reqId) && payload.reqId > 0) {
    parts.push(`#${payload.reqId}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function buildOpenLogsAction(): ToastOptions | undefined {
  if (typeof window === 'undefined' || typeof window.electronAPI?.openLogsDir !== 'function') {
    return undefined;
  }
  return {
    action: {
      label: i18n.t('providerError.openLogs'),
      onClick: () => {
        void Promise.resolve(window.electronAPI.openLogsDir())
          .then((result) => {
            if (result && result.success === false) {
              toast.error(i18n.t('settings.about.openLogsDirError'));
            }
          })
          .catch(() => {
            toast.error(i18n.t('settings.about.openLogsDirError'));
          });
      },
    },
  };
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
  const isUnknown =
    payload.code === 'UNKNOWN'
    || (typeof i18n.exists === 'function' && !i18n.exists(`providerError.${payload.code}`));
  const meta = isUnknown ? formatUpstreamDiagnosticMeta(payload) : null;
  const message = isUnknown && meta
    ? i18n.t('providerError.UNKNOWN_WITH_DIAGNOSTICS', { meta })
    : i18n.t(`providerError.${payload.code}`, {
        defaultValue: i18n.t('providerError.UNKNOWN'),
      });
  const text = i18n.t('providerError.upstreamToast', {
    provider: payload.providerName ?? payload.providerId,
    message,
  });
  const options = isUnknown ? buildOpenLogsAction() : undefined;
  if (payload.retryable) {
    if (options) toast.warning(text, options);
    else toast.warning(text);
  } else if (options) {
    toast.error(text, options);
  } else {
    toast.error(text);
  }
}

export function installProviderUpstreamErrorToastListener(): () => void {
  return window.electronAPI.maker.onProviderUpstreamError(handleProviderUpstreamError);
}
