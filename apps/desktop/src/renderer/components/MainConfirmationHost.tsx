import { useEffect } from 'react';
import type { MainConfirmationChoice } from '../../shared/mainConfirmation';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from './ui/confirm-dialog-provider';

const NOTICE_MS = 10_000;

export function MainConfirmationHost() {
  const { confirm, confirmThree } = useConfirmDialog();
  useEffect(() => {
    const api = window.electronAPI?.mainConfirmation;
    if (!api) return;
    const pending = new Map<string, AbortController>();
    const offDismiss = api.onDismissed((id) => pending.get(id)?.abort());
    const offRequest = api.onRequest((request) => {
      if (!request || typeof request.requestId !== 'string' || typeof request.title !== 'string') {
        return;
      }
      if (request.notice) {
        toast.info(request.title, { duration: NOTICE_MS });
        return;
      }
      if (pending.has(request.requestId)) return;
      const controller = new AbortController();
      pending.set(request.requestId, controller);
      void (async () => {
        try {
          const baseOptions = {
            title: request.title,
            description:
              request.message && request.message !== request.title ? request.message : undefined,
            textClassName: 'whitespace-pre-line [overflow-wrap:anywhere]',
            content: request.detail ? (
              <p className="whitespace-pre-wrap text-13 leading-normal text-[var(--confirm-desc)] [overflow-wrap:anywhere]">
                {request.detail}
              </p>
            ) : undefined,
            describeContent: Boolean(request.detail),
            confirmText: request.confirmText,
            cancelText: request.cancelText,
            confirmVariant: request.confirmVariant,
            showCancel: request.showCancel,
            autoFocusConfirm: false,
            blocking: true,
          };
          const choice: MainConfirmationChoice = request.tertiaryText
            ? await confirmThree(
                { ...baseOptions, tertiaryText: request.tertiaryText },
                controller.signal,
              )
            : (await confirm(baseOptions, controller.signal))
              ? 'confirm'
              : 'cancel';
          if (!controller.signal.aborted) {
            await api.answer(request.requestId, choice);
          }
        } catch {
          return;
        } finally {
          pending.delete(request.requestId);
        }
      })();
    });
    api.notifyReady?.(true);
    return () => {
      api.notifyReady?.(false);
      offRequest();
      offDismiss();
      for (const [id, controller] of pending) {
        controller.abort();
        void api.answer(id, 'cancel').catch(() => {});
      }
      pending.clear();
    };
  }, [confirm, confirmThree]);
  return null;
}
