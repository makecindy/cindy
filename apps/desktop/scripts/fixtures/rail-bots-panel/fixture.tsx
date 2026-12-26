import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Bot, CirclePlus } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { AppFrame, ctx, mountPage } from '../../ui-page/harness';
import { MainViewHistoryProvider } from '../../../src/renderer/contexts/MainViewHistoryContext';
import { CountBadge } from '../../../src/renderer/components/ui/badge';
import { SidebarIconButton } from '../../../src/renderer/components/sidebar/SidebarIconButton';
import { RailBotsPanel } from '../../../src/renderer/features/cc-agent/sidebar/RailBotsPanel';
import { RailNav } from '../../../src/renderer/features/cc-agent/sidebar/RailNav';
import { railPanelStore } from '../../../src/renderer/features/cc-agent/sidebar/railPanelStore';
import { cn } from '../../../src/renderer/lib/utils';

const noop = () => {};

function NarrowRailPreview() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const panelState = useSyncExternalStore(railPanelStore.subscribe, railPanelStore.getSnapshot);
  const isBotsPanelOpen = panelState.openSection === 'bots';
  const onBotsRoute = location.pathname === '/bots' || location.pathname.startsWith('/bots/');
  const unreadTotal = Number(ctx.data.teammateUnread ?? 0);

  const openBotsAt = (el: HTMLElement, viaKeyboard = false) => {
    const rect = el.getBoundingClientRect();
    railPanelStore.openSection('bots', { right: rect.right, top: rect.top }, el, viaKeyboard);
  };

  return (
    <Tooltip.Provider skipDelayDuration={1500}>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-0.5 px-2 pt-3 pb-2">
        <SidebarIconButton
          icon={CirclePlus}
          label={t('ccAgent.layout.new')}
          onClick={noop}
        />
        <SidebarIconButton
          icon={Bot}
          label={t('sidebar.tabs.bots')}
          active={onBotsRoute || isBotsPanelOpen}
          tooltipOpen={isBotsPanelOpen ? false : undefined}
          data-rail-panel-trigger="bots"
          aria-haspopup="menu"
          aria-expanded={isBotsPanelOpen}
          badge={
            unreadTotal > 0 ? (
              <CountBadge
                count={unreadTotal}
                label={t('sidebar.teammateUnreadCount', { count: unreadTotal })}
              />
            ) : undefined
          }
          onMouseEnter={(e) => {
            if (!isBotsPanelOpen) openBotsAt(e.currentTarget);
            else railPanelStore.cancelClose();
          }}
          onMouseLeave={() => railPanelStore.scheduleClose()}
          onClick={(e) => openBotsAt(e.currentTarget, e.detail === 0)}
        />
        <div className="my-1.5 h-px w-[22px] shrink-0 bg-sidebar-border" aria-hidden />
        <RailNav
          navigate={navigate}
          sessions={[]}
          activeSessionId={undefined}
          manualPinnedOrder={[]}
          pinnedSortBy="manual"
          runningSessionIds={new Set()}
          notifications={new Set()}
          attentionKinds={new Map()}
          urgentSessionIds={new Set()}
          attachedSessionIds={new Set()}
          onReorderPinned={noop}
        />
      </div>
      {panelState.openSection === 'bots' && panelState.anchor
        ? createPortal(
            <div
              role="menu"
              data-rail-panel="true"
              data-rail-panel-level={1}
              onMouseEnter={() => railPanelStore.cancelClose()}
              onMouseLeave={() => railPanelStore.scheduleClose()}
              className={cn(
                'fixed z-[48] w-[264px] rounded-xl border border-sidebar-border bg-[var(--surface-elevated)] p-1.5',
                'shadow-[shadow:var(--shadow-menu)]',
              )}
              style={{
                left: panelState.anchor.right + 12,
                top: Math.max(8, panelState.anchor.top - 6),
              }}
            >
              <RailBotsPanel onClose={() => railPanelStore.closeAll()} />
            </div>,
            document.body,
          )
        : null}
    </Tooltip.Provider>
  );
}

mountPage({
  route: (ctx.data.route as string) || '/bots/mate-2/session/chat-2',
  render: () => (
    <MainViewHistoryProvider>
      <AppFrame
        header={false}
        sidebarWidth={64}
        sidebar={<NarrowRailPreview />}
        children={
          <div className="flex h-full items-center justify-center text-13 text-[var(--text-tertiary)]">
            {String(ctx.data.canvasLabel ?? '')}
          </div>
        }
      />
    </MainViewHistoryProvider>
  ),
});
