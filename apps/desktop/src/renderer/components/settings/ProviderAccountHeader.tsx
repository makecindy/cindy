import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { flushSync } from 'react-dom';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * 模型供应商页的右栏头部与左栏「智能路由」顶栏同高，两栏下方的分隔线落在同一条水平线上。
 * 单行身份（36px 头像，或带 22px 标签的两行标题）都在这个高度内居中，切换供应商时分隔线不跳；
 * 窄窗口换行或多出一行状态时照常长高。
 */
export const PROVIDER_PANE_HEADER_HEIGHT = 'min-h-[72px]';
export const PROVIDER_PANE_HEADER_CLASS = `flex ${PROVIDER_PANE_HEADER_HEIGHT} shrink-0 flex-col justify-center px-5 py-3`;

/** The same account header in local and cloud settings; no local data hooks. */
export function ProviderAccountHeader({
  icon,
  title,
  titleMuted,
  subtitle,
  status,
  badges,
  actions,
  menu,
  usageStatus,
  overflowMenu,
  overflowOnlyWhenCollapsed = false,
}: {
  icon: ReactNode;
  title: string;
  titleMuted?: boolean;
  /** Plain text truncates on one line; a node (e.g. the run-location subtitle) lays itself out. */
  subtitle: ReactNode;
  /** Optional line under the subtitle (the local page's own-computers status). */
  status?: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  menu?: ReactNode;
  /** Optional local usage status. The caller supplies both its pill and overflow outlet. */
  usageStatus?: ReactNode;
  overflowMenu?: (collapsed: boolean) => ReactNode;
  /** A detail without other menu actions only renders a trigger for the collapsed pill. */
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
      // The collapsed pill remains measurable but takes no layout space. This prevents
      // oscillation when the group becomes narrower after hiding it.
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
      // ResizeObserver runs before paint. Commit a threshold crossing in this
      // frame, so flex-wrap cannot paint an intermediate second header row.
      if (next !== collapsed) flushSync(() => setCollapsed(next));
    });
    observer.observe(row);
    observer.observe(group);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [Boolean(usageStatus), collapsed, overflowOnlyWhenCollapsed]);
  return (
    <div className={PROVIDER_PANE_HEADER_CLASS}>
      {/* 可折行:最小窗口(右栏 ~275px)放不下「状态 + 操作」时整组换行,
            不被卡片 overflow-hidden 裁掉(PR #1102 review 第三轮)。 */}
      <div ref={rowRef} className="flex flex-wrap items-center gap-3 gap-y-2">
        <div
          data-testid="provider-detail-identity"
          className="flex min-w-0 flex-auto basis-[220px] items-center gap-3"
        >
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
              <span
                className="min-w-0 truncate text-14 font-medium leading-tight"
                style={{ color: titleMuted ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {title}
              </span>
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

        <div ref={actionGroupRef} className="relative flex shrink-0 items-center gap-2.5">
          {usageStatus && <div ref={pillRef} inert={collapsed || undefined} aria-hidden={collapsed || undefined} className={`flex items-center [&>[data-provider-tasks-pill]]:flex [&>[data-provider-tasks-pill]]:items-center ${collapsed ? 'invisible absolute w-max pointer-events-none' : 'shrink-0'}`}>{usageStatus}</div>}
          <div data-testid="provider-detail-actions" className="flex shrink-0 items-center gap-2.5">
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
