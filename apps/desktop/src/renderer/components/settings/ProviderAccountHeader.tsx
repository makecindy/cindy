import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { flushSync } from 'react-dom';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export const PROVIDER_PANE_HEADER_HEIGHT = 'min-h-[72px]';
export const PROVIDER_PANE_HEADER_CLASS = `flex ${PROVIDER_PANE_HEADER_HEIGHT} shrink-0 flex-col justify-center px-5 py-3`;

export function ProviderAccountHeader({
  leading,
  icon,
  title,
  titleAs: Title = 'span',
  titleMuted,
  subtitle,
  status,
  badges,
  actions,
  wrapActions = false,
  menu,
  usageStatus,
  overflowMenu,
  overflowOnlyWhenCollapsed = false,
}: {
  leading?: ReactNode;
  icon: ReactNode;
  title: string;
  titleAs?: 'span' | 'h2';
  titleMuted?: boolean;
  subtitle: ReactNode;
  status?: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  wrapActions?: boolean;
  menu?: ReactNode;
  usageStatus?: ReactNode;
  overflowMenu?: (collapsed: boolean) => ReactNode;
  overflowOnlyWhenCollapsed?: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const actionGroupRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  useLayoutEffect(() => {
    if (!usageStatus) { setCollapsed(false); return; }
    const row = rowRef.current;
    const group = actionGroupRef.current;
    const pill = pillRef.current;
    if (!row || !group || !pill) return;
    const measure = () => {
      if (!row.clientWidth) return collapsed;
      const rowGap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const groupGap = parseFloat(getComputedStyle(group).columnGap) || 0;
      const collapsedOnlyWidth = collapsed && overflowOnlyWhenCollapsed && group.children.length > 2
        ? (group.lastElementChild?.getBoundingClientRect().width ?? 0) + groupGap : 0;
      const expandedWidth = group.getBoundingClientRect().width
        + (collapsed ? pill.getBoundingClientRect().width + groupGap : 0) - collapsedOnlyWidth;
      return row.clientWidth < 220 + rowGap + expandedWidth;
    };
    setCollapsed(measure());
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const next = measure();
      if (next !== collapsed) flushSync(() => setCollapsed(next));
    });
    observer.observe(row);
    observer.observe(group);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [Boolean(usageStatus), collapsed, overflowOnlyWhenCollapsed]);
  return (
    <div className={PROVIDER_PANE_HEADER_CLASS}>
      <div ref={rowRef} className="flex flex-wrap items-center gap-3 gap-y-2">
        <div
          data-testid="provider-detail-identity"
          className="flex min-w-0 flex-auto basis-[220px] items-center gap-3"
        >
          {leading}
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
            style={{
              backgroundColor: 'var(--settings-integration-avatar-bg)',
              border: '1px solid var(--settings-integration-avatar-border)',
              color: 'var(--settings-integration-avatar-icon)',
            }}
          >
            {icon}
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div
              data-testid="provider-detail-metadata"
              className="flex min-w-0 flex-wrap items-center gap-2"
            >
              <Title
                className="min-w-0 truncate text-14 font-medium leading-tight"
                style={{ color: titleMuted ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {title}
              </Title>
              {badges}
            </div>
            <span
              className="flex min-w-0 items-center gap-1 text-13 leading-tight"
              style={{ color: 'var(--settings-integration-subtitle)' }}
            >
              {typeof subtitle === 'string' ? <span className="min-w-0 truncate">{subtitle}</span> : subtitle}
            </span>
            {status ? (
              <span className="flex min-w-0" style={{ color: 'var(--settings-integration-subtitle)' }}>
                {status}
              </span>
            ) : null}
          </div>
        </div>

        <div ref={actionGroupRef} className={`relative flex items-center gap-2.5 ${wrapActions ? 'min-w-0 max-w-full' : 'shrink-0'}`}>
          {usageStatus && <div ref={pillRef} inert={collapsed || undefined} aria-hidden={collapsed || undefined} className={`flex items-center [&>[data-provider-tasks-pill]]:flex [&>[data-provider-tasks-pill]]:items-center ${collapsed ? 'invisible absolute w-max pointer-events-none' : 'shrink-0'}`}>{usageStatus}</div>}
          <div data-testid="provider-detail-actions" className={`flex items-center gap-2.5 ${wrapActions ? 'min-w-0 flex-wrap' : 'shrink-0'}`}>
            {actions}
          </div>
          {overflowMenu ? overflowMenu(Boolean(usageStatus) && collapsed) : menu}
        </div>
      </div>
    </div>
  );
}

export function ConnectedPill() {
  const { t } = useTranslation();
  return (
    <span
      className="flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2.5 text-11 font-medium"
      style={{
        backgroundColor: 'var(--settings-btn-secondary-bg)',
        color: 'var(--settings-section-desc)',
      }}
    >
      <Check size={12} strokeWidth={2.5} />
      {t('settings.providers.pill.connected')}
    </span>
  );
}
