import { createContext, useContext, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Info } from 'lucide-react';

import { cn } from '@/lib/utils';

const DIVIDER_SHAPE = 'relative [&:not(:first-child)]:before:pointer-events-none [&:not(:first-child)]:before:absolute [&:not(:first-child)]:before:inset-x-4 [&:not(:first-child)]:before:h-px';
export const SETTINGS_DIVIDER = `${DIVIDER_SHAPE} [&:not(:first-child)]:before:top-0 [&:not(:first-child)]:before:bg-[var(--border-default)]`;
export const SETTINGS_PAGE_DIVIDER = `${DIVIDER_SHAPE} [&:not(:first-child)]:mt-px [&:not(:first-child)]:before:-top-px [&:not(:first-child)]:before:bg-[var(--settings-theme-card-border)]`;
const PAGE_DIVIDER = SETTINGS_PAGE_DIVIDER;
const PAGE_CARD = 'overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]';
const DRAWER_CARD = 'overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]';
export const SETTINGS_HINT = 'text-12 leading-[1.4] text-[var(--text-secondary)] [text-wrap:pretty]';

export const SETTINGS_ROW_LABEL_CLASS = 'text-13 font-medium text-[var(--settings-section-sublabel)]';
export const SETTINGS_SECTION_TITLE_CLASS = 'text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]';
export const SETTINGS_PAGE_TITLE_CLASS = 'text-20 font-medium leading-[1.3] text-[var(--settings-section-title)]';

const DrawerScope = createContext(false);
const PageScope = createContext(false);

export function SettingsDrawerScope({ children }: { children: ReactNode }) {
  return <DrawerScope.Provider value>{children}</DrawerScope.Provider>;
}

export function SettingsPageScope({ children }: { children: ReactNode }) {
  return <PageScope.Provider value>{children}</PageScope.Provider>;
}

type PageBack =
  | { onBack?: undefined; backLabel?: undefined; backProps?: undefined }
  | { onBack: () => void; backLabel: string; backProps?: ButtonHTMLAttributes<HTMLButtonElement> & Record<`data-${string}`, string | undefined> };

export function SettingsPageHeader({ title, titleId, description, action, adornment, onBack, backLabel, backProps }: {
  title: ReactNode; titleId?: string; description?: ReactNode; action?: ReactNode;
  adornment?: ReactNode;
} & PageBack) {
  return <div className="flex items-center justify-between gap-3">
    <div className="flex min-w-0 items-center gap-2">
      {onBack && <button {...backProps} type="button" onClick={onBack} aria-label={backLabel}
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors enabled:hover:bg-[var(--surface-chip)] enabled:hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]">
        <ArrowLeft size={17} />
      </button>}
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={titleId} className={cn('flex min-w-0 items-center gap-2', SETTINGS_PAGE_TITLE_CLASS)}>{title}{adornment}</h2>
        {description && <p className="text-13 leading-[1.5] text-[var(--settings-section-desc)]">{description}</p>}
      </div>
    </div>
    {action}
  </div>;
}

export function SettingsSection({ title, titleId, count, description, action, caption, children, testId, headingLevel, variant, wrapHeader, className, ...rest }: {
  title?: ReactNode; count?: number; action?: ReactNode; caption?: ReactNode; children: ReactNode; testId?: string;
  description?: ReactNode;
  titleId?: string;
  headingLevel?: 2 | 3;
  variant?: 'page';
  wrapHeader?: boolean;
} & Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'>) {
  const drawer = useContext(DrawerScope);
  const underPage = useContext(PageScope);
  const page = variant === 'page';
  const Heading = (headingLevel ?? (drawer || underPage ? 3 : 2)) === 2 ? 'h2' : 'h3';
  if (page) {
    return <PageScope.Provider value>
      <section {...rest} className={cn('flex min-w-0 flex-col', className)} data-testid={testId}>
        <SettingsPageHeader title={title} titleId={titleId} description={description} action={action} />
        <div className="mt-6 flex min-w-0 flex-col gap-9">{children}</div>
      </section>
    </PageScope.Provider>;
  }
  const headingDescription = description && <p className={cn('text-12 leading-[1.45] text-[var(--settings-section-desc)]',
    wrapHeader && 'basis-full')}>{description}</p>;
  return <section {...rest} className={cn('flex min-w-0 flex-col', !drawer && 'gap-3.5', className)} data-testid={testId}>
    {(title || action) && <div className={cn('flex items-center justify-between gap-x-3', wrapHeader ? 'flex-wrap gap-y-1' : 'gap-y-3',
      (drawer || action) && 'min-h-6', drawer && 'mb-2')}>
      <div className="flex min-w-0 flex-col gap-1">
        <Heading id={titleId} className={cn('min-w-0', drawer ? 'text-13 font-medium leading-[1.38] text-[var(--text-secondary)]' : SETTINGS_SECTION_TITLE_CLASS)}>
          {title}{count !== undefined && <span className="ml-1.5 font-normal tabular-nums text-[var(--text-tertiary)]">{count}</span>}
        </Heading>
        {!wrapHeader && headingDescription}
      </div>
      {action}
      {wrapHeader && headingDescription}
    </div>}
    {children}
    {caption && <p className={cn(drawer && 'mt-2', SETTINGS_HINT)}>{caption}</p>}
  </section>;
}

export function SettingsCard({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  const drawer = useContext(DrawerScope);
  return <div className={cn(drawer ? DRAWER_CARD : PAGE_CARD, className)} {...rest} />;
}

export interface SettingsRowProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title' | 'value'> {
  lead?: ReactNode;
  title: ReactNode;
  tag?: ReactNode;
  hint?: ReactNode;
  value?: ReactNode;
  chevron?: boolean;
  trailing?: ReactNode;
  media?: boolean;
  wrap?: boolean;
  flush?: boolean;
  danger?: boolean;
  onClick?: ButtonHTMLAttributes<HTMLButtonElement>['onClick'];
}

export function SettingsRow({ lead, title, tag, hint, value, chevron, trailing, media, wrap, flush, danger, onClick, disabled, className, ...rest }: SettingsRowProps) {
  const drawer = useContext(DrawerScope);
  const interactive = !!onClick;
  const body = <>
    {lead && <span className="flex shrink-0">{lead}</span>}
    <span className={cn('flex min-w-0 flex-col', wrap ? 'flex-[1_1_200px]' : 'flex-1')}>
      <span className={cn('flex min-w-0 items-baseline gap-1.5 text-13 font-medium', drawer ? 'leading-[1.38]' : 'leading-[1.5]', danger ? 'text-[var(--text-danger)]' : drawer ? 'text-[var(--text-primary)]' : 'text-[var(--settings-section-sublabel)]')}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
        {tag && <span className="shrink-0 text-12 font-normal leading-[1.33] text-[var(--text-tertiary)]">{tag}</span>}
      </span>
      {hint && <span className={cn(drawer ? 'mt-0.5' : 'mt-1', SETTINGS_HINT)}>{hint}</span>}
    </span>
    {trailing ?? ((value !== undefined || chevron) && <span className="flex max-w-[55%] shrink-0 items-center gap-1 text-13 leading-[1.38] text-[var(--text-secondary)]">
      {value !== undefined && <span className="text-right [overflow-wrap:anywhere]">{value}</span>}
      {chevron && <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
    </span>)}
  </>;
  const classes = cn(
    'flex w-full items-center gap-3 px-4 text-left', drawer ? SETTINGS_DIVIDER : PAGE_DIVIDER,
    media ? 'min-h-[52px] py-2' : drawer || flush ? 'min-h-12 py-3' : 'py-4',
    flush && 'px-0 [&:not(:first-child)]:before:inset-x-0',
    wrap && 'flex-wrap gap-y-2.5',
    disabled && 'opacity-60',
    className,
  );
  if (!interactive) return <div {...(rest as HTMLAttributes<HTMLDivElement>)} className={classes} aria-disabled={disabled || undefined}>{body}</div>;
  return <button type="button" {...rest} disabled={disabled} onClick={onClick} className={cn(classes,
    'outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
    !disabled && (danger ? 'hover:bg-[color-mix(in_srgb,var(--text-danger)_8%,transparent)]' : 'hover:bg-[var(--surface-hover)]'))}>{body}</button>;
}

export function SettingsBlock({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  const drawer = useContext(DrawerScope);
  return <div className={cn('px-4 py-4', drawer ? SETTINGS_DIVIDER : PAGE_DIVIDER, className)} {...rest} />;
}

export function SettingsField({ title, hint, action, children, className, ...rest }: {
  title: ReactNode; hint?: ReactNode; action?: ReactNode; children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'children'>) {
  const drawer = useContext(DrawerScope);
  return <SettingsBlock {...rest} className={cn('flex flex-col gap-3', className)}>
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col">
        <div className={cn('min-w-0 text-13 font-medium [overflow-wrap:anywhere]', drawer ? 'leading-[1.38] text-[var(--text-primary)]' : 'leading-[1.5] text-[var(--settings-section-sublabel)]')}>{title}</div>
        {hint && <div className={cn(drawer ? 'mt-0.5' : 'mt-1', SETTINGS_HINT)}>{hint}</div>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
    {children}
  </SettingsBlock>;
}

export function SettingsRowIcon({ children }: { children: ReactNode }) {
  return <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">{children}</span>;
}

export function SettingsNotice({ children, tone = 'info', action }: { children: ReactNode; tone?: 'info' | 'error'; action?: ReactNode }) {
  const drawer = useContext(DrawerScope);
  return <div role={tone === 'error' ? 'alert' : undefined} className={cn(drawer ? DRAWER_CARD : PAGE_CARD, 'flex gap-2.5 px-3.5 py-3 text-13 leading-[1.54] text-[var(--text-primary)]')}>
    <Info size={16} aria-hidden className={cn('mt-0.5 shrink-0', tone === 'error' ? 'text-[var(--text-danger)]' : 'text-[var(--text-tertiary)]')} />
    <div className="min-w-0 flex-1">{children}{action && <div className="mt-2 flex gap-2">{action}</div>}</div>
  </div>;
}
