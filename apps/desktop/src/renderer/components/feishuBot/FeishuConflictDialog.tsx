import { Button } from '@/components/ui/button';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

interface FeishuConflictDialogProps {
  open: boolean;
  appId: string | null;
  service: 'feishu' | 'lark';
  onDismiss: () => void;
  onCreateOwnApp: () => void;
}

export function FeishuConflictDialog({
  open,
  appId,
  service,
  onDismiss,
  onCreateOwnApp,
}: FeishuConflictDialogProps) {
  const { t } = useTranslation();
  const serviceName = t(`settings.feishuBot.services.${service}`);
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => !next && onDismiss()}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
        />
        <AlertDialog.Content
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal-raised -translate-x-1/2 -translate-y-1/2',
            'w-[440px] max-w-[90vw]',
            'p-6',
            'flex flex-col gap-4',
            'focus:outline-none',
          )}
        >
          <div className="flex items-center gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
              style={{ backgroundColor: 'var(--warning-bg-soft)' }}
            >
              <AlertTriangle size={20} style={{ color: 'var(--status-bar-accent)' }} />
            </div>
            <AlertDialog.Title className="text-16 font-medium text-[var(--settings-section-title)]">
              {t('imBot.conflictDialog.title', { service: serviceName })}
            </AlertDialog.Title>
          </div>

          <AlertDialog.Description className="text-13 leading-[1.6] text-[var(--settings-section-desc)]">
            {t('imBot.conflictDialog.bodyPrefix')}
            {appId ? (
              <>
                {' '}
                {/* design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版） */}
                <code className="rounded-[6px] bg-[var(--msg-code-inline-bg)] px-1 py-0.5 text-12">
                  {appId}
                </code>{' '}
              </>
            ) : (
              ' '
            )}
            {t('imBot.conflictDialog.bodyMain')}
            <br />
            <br />
            {t('imBot.conflictDialog.suggestionsHeading')}
            <br />
            {t('imBot.conflictDialog.suggestion1')}
            <br />
            {t('imBot.conflictDialog.suggestion2', { service: serviceName })}
          </AlertDialog.Description>

          <div className="flex justify-end gap-2 pt-2">
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" size="lg" type="button" onClick={onDismiss}>
                {t('imBot.conflictDialog.dismiss')}
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button variant="cta" size="lg" type="button" onClick={onCreateOwnApp}>
                {t('imBot.conflictDialog.createOwnApp')}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
