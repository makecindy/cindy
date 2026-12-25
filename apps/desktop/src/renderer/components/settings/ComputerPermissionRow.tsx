import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';

export function ComputerPermissionList({ id, children, className }: { id?: string; children: ReactNode; className?: string }) {
  return (
    <div
      id={id}
      className={cn(
        'flex flex-col divide-y divide-[var(--border-default)] overflow-hidden rounded-lg border border-solid border-[var(--border-default)] bg-[var(--surface-elevated)]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function ComputerPermissionRow({
  label,
  iconSrc,
  icon,
  granted,
  pending,
  disabled = pending,
  actionLabel,
  onAction,
}: {
  label: string;
  iconSrc?: string;
  icon?: ReactNode;
  granted: boolean;
  pending: boolean;
  disabled?: boolean;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <button data-settings-search-action="Grant or open the listed computer permission"
      type="button"
      onClick={onAction}
      disabled={disabled}
      data-state={pending ? 'pending' : granted ? 'granted' : 'missing'}
      className={cn(
        'group flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-left',
        'transition-colors duration-[var(--motion-fast)] enabled:hover:bg-[var(--surface-hover-soft)] enabled:active:bg-[var(--surface-hover)]',
        'disabled:cursor-default',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
      )}
    >
      {iconSrc ? (
        <img className="size-5 shrink-0 object-contain grayscale" src={iconSrc} alt="" aria-hidden="true" />
      ) : (
        <span className="grid size-5 shrink-0 place-items-center text-[var(--text-secondary)]" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="min-w-[9rem] flex-1 break-words text-13 font-medium leading-[1.54] text-[var(--text-primary)]">
        {label}
      </span>
      {pending ? (
        <span className="ml-auto inline-flex h-6 shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <Spinner size={12} />
          <span>{actionLabel}</span>
        </span>
      ) : granted ? (
        <span className="ml-auto inline-flex h-6 shrink-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
          <span>{actionLabel}</span>
          <Check size={14} strokeWidth={2.25} className="text-[var(--status-success)]" aria-hidden="true" />
        </span>
      ) : (
        <span
          className={cn(
            'ml-auto inline-flex h-6 shrink-0 items-center gap-0.5 rounded-full pl-2.5 pr-1.5 text-12 font-medium',
            'bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)] transition-colors duration-[var(--motion-fast)]',
            'group-enabled:group-hover:bg-[var(--button-cta-hover)] group-enabled:group-active:bg-[var(--button-cta-pressed)]',
            'group-disabled:opacity-50',
          )}
        >
          <span>{actionLabel}</span>
          <ChevronRight size={12} strokeWidth={2.25} aria-hidden="true" />
        </span>
      )}
    </button>
  );
}

export function PermissionAppIdentity({
  name,
  icon,
  path,
  onReveal,
}: {
  name: string;
  icon?: string;
  path: string;
  onReveal: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
      <span>{t('remoteDesktop.listedAs')}</span>
      <span
        data-testid="permission-listed-app"
        className={cn(
          'inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-solid border-[var(--border-default)] bg-[var(--surface-elevated)] pr-2.5 font-medium text-[var(--text-primary)]',
          icon ? 'pl-1' : 'pl-2.5',
        )}
      >
        {icon ? <img src={icon} alt="" aria-hidden="true" className="size-4 shrink-0 rounded-[4px] object-contain" /> : null}
        <span className="truncate">{name}</span>
      </span>
      <button
        type="button"
        data-settings-search-action="Reveals the running Cindy application in Finder"
        title={path}
        className="inline-flex h-6 items-center rounded-full px-1.5 text-12 text-[var(--text-secondary)] underline-offset-2 transition-colors duration-[var(--motion-fast)] hover:text-[var(--text-primary)] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        onClick={onReveal}
      >
        {t('remoteDesktop.revealInFinder')}
      </button>
    </div>
  );
}
