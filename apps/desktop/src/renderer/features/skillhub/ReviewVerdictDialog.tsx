import { Button } from '@/components/ui/button';

import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle, XCircle } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface ReviewIssue {
  level: 'INFO' | 'WARN' | 'BLOCK';
  message: string;
  location?: string;
}

interface ReviewVerdictDialogProps {
  open: boolean;
  verdict: 'PASS' | 'WARN' | 'BLOCK';
  summary: string;
  issues: ReviewIssue[];
  title?: string;
  subtitle?: string;
  primaryLabel?: string;
  onProceed?: () => void;
  onCancel: () => void;
}

function IssueLevelIcon({ level }: { level: ReviewIssue['level'] }) {
  if (level === 'BLOCK') {
    return <XCircle size={14} className="mt-0.5 shrink-0 text-[var(--settings-theme-icon)]" />;
  }
  if (level === 'WARN') {
    return <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--settings-theme-icon)]" />;
  }
  return (
    <span
      aria-hidden
      className="mt-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--settings-theme-icon)]"
    />
  );
}

function GrayPillButton({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button variant="primary" size="md" compact type="button" onClick={onClick}>
      {children}
    </Button>
  );
}

function WhitePillButton({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button variant="secondary" size="md" compact type="button" onClick={onClick}>
      {children}
    </Button>
  );
}

export function ReviewVerdictDialog({
  open,
  verdict,
  summary,
  issues,
  title: titleOverride,
  subtitle: subtitleOverride,
  primaryLabel,
  onProceed,
  onCancel,
}: ReviewVerdictDialogProps) {
  const { t } = useTranslation();
  const isPass = verdict === 'PASS';
  const isWarn = verdict === 'WARN';
  const title = titleOverride ?? (
    isPass
      ? t('skillhub.scanResult.passedTitle')
      : isWarn
        ? t('skillhub.reviewVerdict.warnTitle')
        : t('skillhub.reviewVerdict.blockTitle')
  );
  const subtitle = subtitleOverride ?? (
    isPass
      ? t('skillhub.scanResult.passedDesc')
      : isWarn
        ? t('skillhub.reviewVerdict.warnSubtitle', { count: issues.length })
        : t('skillhub.reviewVerdict.blockSubtitle')
  );

  return (
    <Dialog.Root open={open} modal>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          onPointerDownOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'w-full max-w-[480px] overflow-hidden',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          aria-describedby={undefined}
        >
          <div className="flex items-start gap-3 px-6 pb-3 pt-5">
            <div className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-full',
              isWarn || isPass
                ? 'bg-[var(--chat-input-chip-bg)]'
                : 'bg-[var(--lightbox-cta-bg)]',
            )}>
              {isPass ? (
                <CheckCircle size={18} className="text-[var(--msg-assistant-text)]" />
              ) : isWarn ? (
                <AlertTriangle size={18} className="text-[var(--msg-assistant-text)]" />
              ) : (
                <XCircle size={18} className="text-[var(--lightbox-cta-fg)]" />
              )}
            </div>
            <div className="flex flex-col gap-1.5 pt-0.5">
              <Dialog.Title className="text-lg font-medium text-[var(--msg-assistant-text)]">
                {title}
              </Dialog.Title>
              {(summary || subtitle) && (
                <p className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)]">
                  {summary || subtitle}
                </p>
              )}
            </div>
          </div>

          {issues.length > 0 && (
            <div className="flex flex-col gap-1.5 px-4 pb-1">
              {issues.map((issue, i) => (
                <div
                  key={i}
                  className={cn(
                    'flex items-start gap-2.5 rounded-xl p-3',
                    'bg-[hsl(var(--content-area))]',
                    'border border-[var(--cmd-palette-border)]',
                  )}
                >
                  <IssueLevelIcon level={issue.level} />
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <span className="text-sm leading-[1.45] text-[var(--msg-assistant-text)]">
                      {issue.message}
                    </span>
                    {issue.location && (
                      <span className="font-mono text-xs text-[var(--cmd-palette-item-meta)]">
                        {issue.location}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 p-4">
            {isWarn ? (
              <>
                <WhitePillButton onClick={onCancel}>{t('skillhub.reviewVerdict.cancel')}</WhitePillButton>
                <GrayPillButton onClick={() => onProceed?.()}>{t('skillhub.reviewVerdict.proceed')}</GrayPillButton>
              </>
            ) : (
              <Button variant="cta" size="md" compact type="button" onClick={onCancel}>
                {isPass
                  ? <CheckCircle size={14} className="shrink-0" />
                  : <AlertTriangle size={14} className="shrink-0" />}
                {primaryLabel ?? (isPass ? t('skillhub.scanResult.dismiss') : t('skillhub.reviewVerdict.returnToFix'))}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
