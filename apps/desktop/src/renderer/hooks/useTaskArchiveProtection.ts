import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getComposerDraftSessionIds, subscribeAllDraftPresence } from '@/lib/composerDraftStore';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

const log = createLogger('task-management');
export function useTaskArchiveProtection(
  ownerId: string | null,
  ownerGeneration: number,
  visible: string | string[] | null,
): void {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    const api = window.electronAPI?.taskManagement;
    if (!ownerId || !api) return;
    const report = () => {
      void api
        .protect({
          ownerId,
          ownerGeneration,
          viewed: typeof visible === 'string' ? [visible] : (visible ?? []),
          drafts: getComposerDraftSessionIds(),
        })
        .catch(() => log.warn('Could not report task archive protection'));
    };
    report();
    const off = subscribeAllDraftPresence(report);
    window.addEventListener('focus', report);
    return () => {
      off();
      window.removeEventListener('focus', report);
    };
  }, [ownerId, ownerGeneration, visible]);
  useEffect(() => {
    const api = window.electronAPI?.taskManagement;
    if (!ownerId || !api) return;
    let active = true;
    const off = api.onArchived((notice) => {
      if (notice.ownerId !== ownerId) return;
      let undoStarted = false;
      const translate = tRef.current;
      toast.success(translate('taskManagement.archivedNotice', { count: notice.count }), {
        duration: 8000,
        action: {
          label: translate('taskManagement.undo'),
          onClick: () => {
            if (undoStarted) return;
            undoStarted = true;
            const translateAtClick = tRef.current;
            void api
              .undo(notice.batchId, { ownerId, ownerGeneration })
              .then((result) => {
                if (!active) return;
                const restored = result?.restored ?? 0;
                if (restored <= 0) {
                  toast.error(translateAtClick('taskManagement.undoFailed'));
                } else if (restored < notice.count) {
                  toast.warning(
                    translateAtClick('taskManagement.undoPartial', { restored, total: notice.count }),
                  );
                }
              })
              .catch(() => {
                if (!active) return;
                toast.error(translateAtClick('taskManagement.undoFailed'));
              });
          },
        },
      });
    });
    return () => {
      active = false;
      off();
    };
  }, [ownerId, ownerGeneration]);
}
