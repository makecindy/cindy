import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isCatalogAuthorizationPending, isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';

export const REMOTE_MODEL_WAIT_LIMIT_MS = 120_000;
const RELOAD_DELAYS = [1_000, 3_000, 8_000, 15_000, 30_000];
export const REMOTE_MODEL_SETTLE_MS = 150;

export interface RemoteDraftDefaultsGate {
  status: 'loading' | 'ready' | 'error';
  error?: string;
  reload(): void;
}

export function canWaitForRemoteModels(
  status: 'idle' | 'loading' | 'ready' | 'error',
  errors: ReadonlyArray<string | null | undefined>,
): boolean {
  if (status === 'loading') return true;
  if (status !== 'error') return false;
  const failures = errors.filter((error): error is string => !!error);
  return failures.length > 0 && failures.every((error) =>
    isTemporaryCatalogFailure(error)
    && !isCatalogAuthorizationPending(error)
    && !error.includes('DEVICE_OFFLINE'));
}

export function useRemoteModelSendWait<Mode>(options: {
  scope: string;
  blocked: boolean;
  waitable: boolean;
  settleKey: string;
  reload(): Promise<unknown>;
  onReady(mode: Mode): void;
  onGiveUp(reason: 'failed' | 'timeout'): void;
}) {
  const owner = getDataOwnerGeneration();
  const scope = JSON.stringify([owner, options.scope]);
  const [pending, setPending] = useState<{ scope: string; mode: Mode } | null>(null);
  const waiting = pending !== null && pending.scope === scope;
  const current = useRef(options);
  current.current = options;
  // 就绪与超时两个定时器各自在 effect 里，需共用一个“已结束”标记，避免同一次等待既发送又提示超时。
  const settled = useRef(false);

  const start = useCallback((mode: Mode) => {
    settled.current = false;
    setPending({ scope, mode });
  }, [scope]);
  const cancel = useCallback(() => setPending(null), []);

  useEffect(() => {
    if (pending && pending.scope !== scope) setPending(null);
  }, [pending, scope]);

  useEffect(() => {
    if (!waiting || !pending) return;
    if (!options.waitable) {
      if (settled.current) return;
      settled.current = true;
      setPending(null);
      current.current.onGiveUp('failed');
      return;
    }
    if (options.blocked) return;
    const { mode } = pending;
    const settle = setTimeout(() => {
      if (settled.current) return;
      settled.current = true;
      setPending(null);
      current.current.onReady(mode);
    }, REMOTE_MODEL_SETTLE_MS);
    return () => clearTimeout(settle);
  }, [waiting, pending, options.blocked, options.waitable, options.settleKey]);

  useEffect(() => {
    if (!waiting) return;
    let live = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reload = async () => {
      await current.current.reload().catch(() => undefined);
      if (!live) return;
      timer = setTimeout(() => void reload(), RELOAD_DELAYS[Math.min(attempt, RELOAD_DELAYS.length - 1)]);
      attempt += 1;
    };
    void reload();
    const limit = setTimeout(() => {
      if (settled.current) return;
      settled.current = true;
      setPending(null);
      current.current.onGiveUp('timeout');
    }, REMOTE_MODEL_WAIT_LIMIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      clearTimeout(limit);
    };
  }, [waiting]);

  return { waiting, start, cancel };
}

export function RemoteModelSendWaitNotice({ onCancel }: { onCancel(): void }) {
  const { t } = useTranslation();
  return (
    <div className="pb-2" role="status" aria-live="polite">
      <div
        className="flex min-w-0 items-center gap-2 rounded-xl border px-3 py-2"
        style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
      >
        <Spinner size={16} />
        <div className="min-w-0 flex-1 text-12">{t('newChat.modelSelector.remoteSendWaiting')}</div>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
          aria-label={t('newChat.modelSelector.remoteSendWaitingCancel')}
          onClick={onCancel}
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
