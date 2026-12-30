import {
  COMPACT_STILL_TOO_LARGE_MARKER,
  isRequestBodyTooLargeErrorMessage,
} from '@cindy/maker-shared/context-overflow-error';
import { extractIpcError } from '@/utils/ipcError';
import type { SessionScopedRequestGuard } from './sessionScopedRequestGuard';

export interface CompactAndRecoverCompanionDeps {
  source: 'live' | 'tail';
  session: {
    id: string;
    source?: string | null;
    agentKind?: string | null;
    remoteHostId?: string | null;
    agentDeviceId?: string | null;
  } | null | undefined;
  remoteDeviceId?: string | null;
  isRunning: boolean;
  liveError: string | null | undefined;
  tailErrorClientId?: string | null;
  guard: SessionScopedRequestGuard;
  compactSession(
    sessionId: string,
  ): Promise<{ tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean } | null | undefined>;
  getCurrentLiveError(): string | null | undefined;
  clearLiveError(): Promise<void>;
  hideTailError(clientId: string): void;
  toast: {
    success(message: string): void;
    warning(message: string): void;
    error(message: string): void;
  };
  log: {
    warn(message: string, err?: unknown): void;
  };
  t(key: string): string;
}

export async function compactAndRecoverCompanionSession(
  deps: CompactAndRecoverCompanionDeps,
): Promise<void> {
  const sourceSession = deps.session;
  if (!sourceSession || sourceSession.source !== 'bot' || sourceSession.agentKind !== 'pi') return;
  if (sourceSession.remoteHostId || sourceSession.agentDeviceId || deps.remoteDeviceId) return;
  if (deps.isRunning) return;
  const sourceSessionId = sourceSession.id;
  const startError = deps.source === 'live' ? deps.liveError : null;
  const tailClientId = deps.source === 'tail' ? deps.tailErrorClientId : null;
  const begun = deps.guard.tryBegin(sourceSessionId);
  if (!begun) return;
  try {
    const result = await deps.compactSession(sourceSessionId);
    if (!deps.guard.isCurrent(sourceSessionId, begun.epoch)) return;
    if (result?.noop) {
      deps.toast.warning(deps.t('chat.errorBanner.requestStillTooLarge'));
      return;
    }
    if (!result) {
      deps.toast.error(deps.t('chat.errorBanner.compactAndRecoverFailed'));
      return;
    }
    if (deps.source === 'tail' && tailClientId) {
      deps.hideTailError(tailClientId);
    } else if (deps.source === 'live' && deps.getCurrentLiveError() === startError) {
      await deps.clearLiveError();
    }
    deps.toast.success(deps.t('chat.errorBanner.compactAndRecoverSuccess'));
  } catch (err) {
    if (!deps.guard.isCurrent(sourceSessionId, begun.epoch)) return;
    deps.log.warn('companion 413 compact-and-recover failed', err);
    const detail = extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err));
    const stillTooLarge =
      detail.includes(COMPACT_STILL_TOO_LARGE_MARKER) ||
      isRequestBodyTooLargeErrorMessage(detail);
    deps.toast.error(
      deps.t(stillTooLarge ? 'chat.errorBanner.requestStillTooLarge' : 'chat.errorBanner.compactAndRecoverFailed'),
    );
  } finally {
    begun.release();
  }
}
