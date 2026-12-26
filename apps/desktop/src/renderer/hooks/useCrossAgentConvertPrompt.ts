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
  const runRef = useRef<{ targets: Map<string, string>; headers: string[]; doneMessage: string | null } | null>(null);
  const finishFlow = useCallback(() => {
    setOpen(false);
    setPhase('closed');
    if (resolverRef.current) {
      resolverRef.current();
      resolverRef.current = null;
    }
  }, []);

  useEffect(() => {
    const unsub = crossAgentConvertService.onStep((ev) => {
      const run = runRef.current;
      if (run && ev.target && run.targets.get(ev.itemId) === ev.target) {
        const added = (ev.manualHeaders ?? []).filter((entry) => entry && !run.headers.includes(entry));
        run.headers.push(...added);
        if (added.length > 0 && run.doneMessage !== null) {
          toast.warning(
            `${run.doneMessage}${t('logic.toasts.migrationManualHeadersSuffix', { headers: run.headers.join(', ') })}`,
          );
        }
      }
      setStepMap((prev) => ({ ...prev, [ev.itemId]: { status: ev.status, detail: ev.detail } }));
    });
    return unsub;
  }, [t]);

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
    const run = {
      targets: new Map(items.map((it) => [it.id, it.target])),
      headers: [] as string[],
      doneMessage: null as string | null,
    };
    runRef.current = run;
    setPhase('running');
    crossAgentConvertService
      .convert(items)
      .then((summary) => {
        const { successCount, skippedCount, failedCount, total } = summary;
        const manualHeaders = run.headers;
        const manualSuffix =
          manualHeaders.length > 0
            ? t('logic.toasts.migrationManualHeadersSuffix', {
                headers: manualHeaders.join(', '),
              })
            : '';
        if (failedCount === 0) {
          const message =
            successCount > 0
              ? t('logic.toasts.migrationDoneAll', {
                  success: successCount,
                  skipSuffix:
                    skippedCount > 0
                      ? t('logic.toasts.migrationSkipSuffix', { skipped: skippedCount })
                      : '',
                })
              : t('logic.toasts.migrationNoneNeeded');
          run.doneMessage = message;
          if (manualHeaders.length > 0) {
            toast.warning(`${message}${manualSuffix}`);
          } else {
            toast.success(message);
          }
        } else {
          const message = t('logic.toasts.migrationPartial', {
            success: successCount,
            skipped: skippedCount,
            failed: failedCount,
            total,
          });
          run.doneMessage = message;
          toast.warning(`${message}${manualSuffix}`);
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
