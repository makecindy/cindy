import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { crossAgentConvertService } from '@/lib/crossAgentConvertService';

const log = createLogger('useCrossAgentMigrationDialog');

export type DialogPhase = 'asking' | 'running' | 'closed';

export interface CrossAgentMigrationDialogState {
  open: boolean;
  phase: DialogPhase;
  items: CrossAgentMigrationItem[];
  stepMap: Record<string, { status: CrossAgentStepStatus; detail?: string }>;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface UseCrossAgentMigrationDialogResult extends CrossAgentMigrationDialogState {
  runMigrationFlow: (items: CrossAgentMigrationItem[]) => Promise<void>;
}

export function useCrossAgentMigrationDialog(): UseCrossAgentMigrationDialogResult {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<DialogPhase>('closed');
  const [items, setItems] = useState<CrossAgentMigrationItem[]>([]);
  const [stepMap, setStepMap] = useState<Record<string, { status: CrossAgentStepStatus; detail?: string }>>({});

  const resolverRef = useRef<(() => void) | null>(null);
  const activeItemIdsRef = useRef<Set<string> | null>(null);
  const finishFlow = useCallback(() => {
    activeItemIdsRef.current = null;
    setOpen(false);
    setPhase('closed');
    if (resolverRef.current) {
      resolverRef.current();
      resolverRef.current = null;
    }
  }, []);

  useEffect(() => {
    const unsub = crossAgentConvertService.onStep((ev) => {
      setStepMap((prev) => ({ ...prev, [ev.itemId]: { status: ev.status, detail: ev.detail } }));
      if (ev.needsManualAction && ev.detail && activeItemIdsRef.current?.delete(ev.itemId)) {
        toast.warning(ev.detail);
      }
    });
    return () => {
      activeItemIdsRef.current = null;
      unsub();
    };
  }, []);

  const runMigrationFlow = useCallback((nextItems: CrossAgentMigrationItem[]): Promise<void> => {
    if (!nextItems || nextItems.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      resolverRef.current = resolve;
      const initial: Record<string, { status: CrossAgentStepStatus }> = {};
      for (const it of nextItems) initial[it.id] = { status: 'pending' };
      setItems(nextItems);
      setStepMap(initial);
      setPhase('asking');
      setOpen(true);
    });
  }, []);

  const handleConfirm = useCallback(() => {
    if (phase !== 'asking' || items.length === 0) return;
    activeItemIdsRef.current = new Set(items.map((it) => it.id));
    setPhase('running');
    crossAgentConvertService
      .convert(items)
      .then((summary) => {
        const { successCount, skippedCount, failedCount, total } = summary;
        if (failedCount === 0) {
          toast.success(
            successCount > 0
              ? t('logic.toasts.migrationDoneAll', {
                  success: successCount,
                  skipSuffix:
                    skippedCount > 0
                      ? t('logic.toasts.migrationSkipSuffix', { skipped: skippedCount })
                      : '',
                })
              : t('logic.toasts.migrationNoneNeeded'),
          );
        } else {
          toast.warning(
            t('logic.toasts.migrationPartial', {
              success: successCount,
              skipped: skippedCount,
              failed: failedCount,
              total,
            }),
          );
        }
        finishFlow();
      })
      .catch((err) => {
        log.error('[convert] failed', err);
        toast.error(t('logic.toasts.migrationFailed'));
        finishFlow();
      });
  }, [phase, items, finishFlow, t]);

  const handleCancel = useCallback(() => {
    if (phase !== 'asking') return;
    finishFlow();
  }, [phase, finishFlow]);

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (phase === 'running') return;
      if (!next) finishFlow();
      else setOpen(next);
    },
    [phase, finishFlow],
  );

  return {
    open,
    phase,
    items,
    stepMap,
    onOpenChange,
    onConfirm: handleConfirm,
    onCancel: handleCancel,
    runMigrationFlow,
  };
}
