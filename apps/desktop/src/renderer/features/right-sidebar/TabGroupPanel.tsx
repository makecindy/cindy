import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { tabGroupPanelKind, type TabGroupId } from '../../../shared/layoutTree';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { usePanelMaximize } from '@/layout/panelMaximize';
import { usePaneAtWindowLeft, usePaneAtWindowTop, usePaneFill } from '@/layout/panePlacement';
import { usePanelWidth } from '@/layout/paneWidths';
import type { PanelComponentProps } from '@/panels/registry';
import { RightSidebarShell } from './RightSidebarShell';
import { useTabGroupHost } from './tabGroupHost';
import { tabGroupLabelKey } from './tabGroups';

function TabGroupPanelBody({ groupId }: { groupId: TabGroupId }): ReactNode {
  const { t } = useTranslation();
  const host = useTabGroupHost();
  const fill = usePaneFill();
  const atWindowTop = usePaneAtWindowTop();
  const atWindowLeft = usePaneAtWindowLeft();
  const maximize = usePanelMaximize();
  const kind = tabGroupPanelKind(groupId);
  const engineWidth = usePanelWidth(kind);
  if (!host) return null;
  const isMaximized = maximize?.maximizedKind === kind;
  const style: CSSProperties | undefined =
    fill || isMaximized ? undefined : { width: engineWidth ?? undefined };
  return (
    <section
      aria-label={t(tabGroupLabelKey(groupId))}
      data-panel-drag-root={kind}
      data-tab-group={groupId}
      className={
        fill || isMaximized
          ? 'relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-content-area'
          : 'relative flex h-full min-h-0 min-w-0 shrink flex-col overflow-hidden bg-content-area'
      }
      style={style}
    >
      {!host.isMac && atWindowTop && (
        <div
          aria-hidden
          className="h-[46px] shrink-0 border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
          style={{ WebkitAppRegion: 'drag' } as CSSProperties}
        >
          {atWindowLeft && (host.sidebarCollapsed || host.hasRailChromeActions) && (
            <div
              className="h-full"
              style={
                {
                  width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                  marginLeft: CHROME_ACTIONS_GEOMETRY.defaultLeft,
                  WebkitAppRegion: 'no-drag',
                } as CSSProperties
              }
            />
          )}
        </div>
      )}
      <RightSidebarShell
        groupId={groupId}
        sessionId={host.sessionId}
        workdir={host.workdir}
        remoteHostId={host.remoteHostId}
        deviceLinkDeviceId={host.deviceLinkDeviceId}
        subagentsAvailable={host.subagentsAvailable}
        isMac={host.isMac}
        unifiedTopbar={host.isMac && atWindowTop}
        reserveLeftChromeActions={
          host.isMac && atWindowTop && atWindowLeft && host.sidebarCollapsed
        }
        railChromeActionsHitHole={
          host.isMac && atWindowTop && atWindowLeft && host.hasRailChromeActions
        }
        onMaximize={maximize ? () => maximize.toggle(kind) : undefined}
        isMaximized={isMaximized}
        onDetachTab={host.onDetachTab}
        chromeWindowDrag={false}
      />
    </section>
  );
}

const panels: Partial<Record<TabGroupId, (props: PanelComponentProps) => ReactNode>> = {};

export function tabGroupPanelComponent(
  groupId: Exclude<TabGroupId, 'right'>,
): (props: PanelComponentProps) => ReactNode {
  let component = panels[groupId];
  if (!component) {
    component = function TabGroupPanel(): ReactNode {
      return <TabGroupPanelBody groupId={groupId} />;
    };
    panels[groupId] = component;
  }
  return component;
}
