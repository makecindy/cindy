import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';
import { parseImportedAutomationRestoreSkippedWarnings } from '../../../shared/botLifecycle';

import type { BotProfile } from './botStore';
import { useBotSettingsTarget } from './useBotSettingsTarget';

const KEEP_LOCAL_PROJECT_ID = 'keepLocalProject';

export function BotDeleteDialog({
  bot,
  offline = false,
  deleteAction,
  onOpenChange,
  onDeleted,
}: {
  bot: Pick<BotProfile, 'id' | 'name'> | null;
  offline?: boolean;
  deleteAction?: (options: { keepLocalProject: boolean }) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  onDeleted: (botId: string) => void;
}) {
  const { t } = useTranslation();
  const target = useBotSettingsTarget();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [bot?.id]);

  if (!bot) return null;

  const supportsKeepLocalProject = Boolean(deleteAction)
    || target.kind === 'local'
    || target.lifecycle.supportsKeepLocalProject === true;

  const deleteBot = async (keepLocalProject: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (deleteAction) {
        await deleteAction({ keepLocalProject });
      } else {
        const result = await target.lifecycle.run({
          botId: bot.id,
          action: 'delete',
          confirmName: bot.name,
          keepLocalProject,
          keepTaskHistory: keepLocalProject,
          worktreeDisposition: keepLocalProject ? 'retain' : 'recycle',
        });
        if (target.kind === 'local' && result.warnings?.includes('COMPANION_LOCAL_COPY_DELETED')) {
          toast.info(t('bots.lifecycle.localCopyDeleted'), { duration: 8000 });
        }
        const skippedAutomations = parseImportedAutomationRestoreSkippedWarnings(result.warnings);
        if (skippedAutomations.length > 0) {
          toast.info(
            t('bots.lifecycle.importedAutomationsNotRestored', {
              names: skippedAutomations.join(t('commonUi.listSeparator')),
            }),
            { duration: 8000 },
          );
        }
      }
      onOpenChange(false);
      onDeleted(bot.id);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && inFlight.current) return;
        onOpenChange(open);
      }}
      title={t('bots.lifecycle.deleteNamedTitle', { name: bot.name })}
      description={t(
        offline ? 'bots.lifecycle.deleteOfflineDescription' : 'bots.lifecycle.deleteDescription',
        { name: bot.name },
      )}
      checkboxes={
        supportsKeepLocalProject
          ? [
              {
                id: KEEP_LOCAL_PROJECT_ID,
                label: t('bots.lifecycle.keepLocalProject'),
                defaultChecked: false,
              },
            ]
          : undefined
      }
      resolveCheckedOverrides={
        supportsKeepLocalProject
          ? (checkedIds) =>
              checkedIds.has(KEEP_LOCAL_PROJECT_ID)
                ? {
                    description: t(
                      offline
                        ? 'bots.lifecycle.deleteOfflineDescriptionKeepProject'
                        : 'bots.lifecycle.deleteDescriptionKeepProject',
                      { name: bot.name },
                    ),
                    confirmText: t('bots.lifecycle.delete'),
                    confirmVariant: 'destructive',
                  }
                : undefined
          : undefined
      }
      content={
        failed ? (
          <p className="text-13 text-[var(--text-danger)]" role="alert">
            {t('bots.lifecycle.deleteFailed')}
          </p>
        ) : undefined
      }
      cancelText={t('bots.cancel')}
      confirmText={t('bots.lifecycle.delete')}
      confirmVariant="destructive"
      loading={busy}
      onConfirm={(opts) => void deleteBot(Boolean(opts?.checkedIds?.includes(KEEP_LOCAL_PROJECT_ID)))}
    />
  );
}
