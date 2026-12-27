import { useEffect } from 'react';
import { useConfirmDialog } from './ui/confirm-dialog-provider';

export function LocalAgentConfirmationHost() {
  const { confirm, confirmThree } = useConfirmDialog();
  useEffect(() => {
    const pending = new Map<string, AbortController>();
    const api = window.electronAPI.localAgent;
    const offDismiss = api.onConfirmationDismissed(id => pending.get(id)?.abort());
    const offRequest = api.onConfirmation(request => {
      if (pending.has(request.requestId)) return;
      const controller = new AbortController();
      pending.set(request.requestId, controller);
      void (async () => {
        try {
          const detailNode = (
            <p className="whitespace-pre-wrap text-13 leading-normal text-[var(--confirm-desc)] [overflow-wrap:anywhere]">
              {request.detail}
            </p>
          );
          if (request.tertiaryText) {
            const choice = await confirmThree({
              title: request.title,
              description: request.message,
              textClassName: '[overflow-wrap:anywhere]',
              maxWidth: 460,
              content: detailNode,
              describeContent: true,
              confirmText: request.confirmText,
              tertiaryText: request.tertiaryText,
              cancelText: request.cancelText,
              cancelVariant: 'destructive',
              cancelAlign: 'start',
            }, controller.signal);
            if (!controller.signal.aborted) {
              const answer =
                choice === 'confirm'
                  ? { decision: 'always' as const }
                  : choice === 'tertiary'
                    ? { decision: 'once' as const }
                    : { decision: 'deny' as const };
              await api.answerConfirmation(request.requestId, answer);
            }
            return;
          }
          const approved = await confirm({
            title: request.title,
            description: request.message,
            textClassName: '[overflow-wrap:anywhere]',
            content: detailNode,
            describeContent: true,
            confirmText: request.confirmText,
            cancelText: request.cancelText,
          }, controller.signal);
          if (!controller.signal.aborted)
            await api.answerConfirmation(request.requestId, approved);
        } catch {
        } finally {
          pending.delete(request.requestId);
        }
      })();
    });
    api.notifyConfirmationReady?.(true);
    return () => {
      api.notifyConfirmationReady?.(false);
      offRequest(); offDismiss();
      for (const [id, controller] of pending) {
        controller.abort();
        void api.answerConfirmation(id, false).catch(() => {});
      }
      pending.clear();
    };
  }, [confirm, confirmThree]);
  return null;
}
