import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, Copy, Info, Stethoscope, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { NoticeExplainPopover, type NoticeExplainContent } from './notice-explain-popover';
import { Tip } from './tooltip';

export type ErrorNoticeTone = 'error' | 'warning' | 'neutral';

const TONE_ICON_CLASS: Record<ErrorNoticeTone, string> = {
  error: 'text-[var(--error-fg)]',
  warning: 'text-[var(--warning-fg)]',
  neutral: 'text-[var(--text-secondary)]',
};

interface ErrorNoticeProps extends Omit<ComponentPropsWithoutRef<'div'>, 'children'> {
  message: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  explain?: NoticeExplainContent;
  details?: string;
  detailsCopyable?: boolean;
  detailsShowLabel?: string;
  detailsHideLabel?: string;
  detailsCopyLabel?: string;
  detailsCopiedLabel?: string;
  onDiagnose?: () => void;
  tone?: ErrorNoticeTone;
  icon?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  children?: ReactNode;
}

export const ErrorNotice = forwardRef<HTMLDivElement, ErrorNoticeProps>(function ErrorNotice(
  {
    message,
    description,
    actions,
    explain,
    details,
    detailsCopyable = false,
    detailsShowLabel,
    detailsHideLabel,
    detailsCopyLabel,
    detailsCopiedLabel,
    onDiagnose,
    tone = 'error',
    icon,
    onDismiss,
    dismissLabel,
    children,
    className,
    ...props
  },
  ref,
) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  useEffect(() => {
    setExpanded(false);
    setCopied(false);
  }, [details]);
  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);
  const closeLabel = dismissLabel ?? t('chat.errorBanner.cancelTitle');
  const redactedDetails = details ? redactSensitiveText(details) : '';
  const handleCopyDetails = async () => {
    if (!redactedDetails || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(redactedDetails);
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
    }
  };
  const defaultIcon = tone === 'neutral' ? <Info size={16} /> : <AlertCircle size={16} />;
  return (
    <div
      ref={ref}
      data-notice-tone={tone}
      className={cn(
        'flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3',
        className,
      )}
      {...props}
    >
      <span className={cn('mt-0.5 inline-flex shrink-0', TONE_ICON_CLASS[tone])} aria-hidden="true">
        {icon ?? defaultIcon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="whitespace-pre-line break-words text-13 leading-[1.54] text-[var(--text-primary)]">{message}</div>
        {description && (
          <div className="mt-1 whitespace-pre-line break-words text-12 leading-[1.667] text-[var(--text-secondary)]">{description}</div>
        )}
        {children}
        <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
          {actions}
          {explain && <NoticeExplainPopover content={explain} variant="action" />}
          {details && (
            <Button
              size="sm"
              compact
              tone="quiet"
              className={cn(!actions && !explain && '-ml-3')}
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {expanded
                ? (detailsHideLabel ?? t('chat.errorBanner.networkHideRaw'))
                : (detailsShowLabel ?? t('chat.errorBanner.networkShowRaw'))}
            </Button>
          )}
          {details && expanded && detailsCopyable && (
            <Button
              size="sm"
              compact
              tone="quiet"
              type="button"
              onClick={() => void handleCopyDetails()}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied
                ? (detailsCopiedLabel ?? t('bots.groupChat.notice.runtimeFailureDiagnostic.copied'))
                : (detailsCopyLabel ?? t('bots.groupChat.notice.runtimeFailureDiagnostic.copy'))}
            </Button>
          )}
          {details && expanded && onDiagnose && (
            <Button
              size="sm"
              compact
              type="button"
              data-split-pane-route-action=""
              onClick={onDiagnose}
              title={t('chat.errorBanner.diagnoseTitle')}
            >
              <Stethoscope size={12} />
              {t('chat.errorBanner.diagnose')}
            </Button>
          )}
        </div>
        {details && expanded && (
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[hsl(var(--surface-hsl))] p-2 font-mono text-12 leading-[1.667] text-[var(--text-secondary)]">
            {redactedDetails}
          </pre>
        )}
      </div>
      {onDismiss && (
        <Tip text={closeLabel}>
          <button
            type="button"
            onClick={onDismiss}
            aria-label={closeLabel}
            className="-mt-1 -mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] transition-colors"
          >
            <X size={14} />
          </button>
        </Tip>
      )}
    </div>
  );
});
