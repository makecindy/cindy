import { useMemo } from 'react';
import { RemoteTaskShortcutButton } from '../../../src/renderer/cindy-brain/RemoteTaskShortcutButton';
import { useRemoteTaskShortcuts } from '../../../src/renderer/cindy-brain/useRemoteTaskShortcuts';
import { ContentHeaderSlot } from '../../../src/renderer/components/layout/ContentHeader';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { FeatureSidebarSlotProvider, useRegisterContentHeader } from '../../../src/renderer/features/feature-context';
import { TaskRemoteDesktopButton } from '../../../src/renderer/features/remote-desktop/TaskRemoteDesktopButton';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const names = ctx.case === 'crowded'
  ? Array.from({ length: 16 }, (_, i) => `Orbit ${i + 1}`)
  : ctx.case === 'multiple' ? ['Orbit', 'Rally'] : ['Orbit'];

function TaskTitle() {
  useRegisterContentHeader(useMemo(() => (
    <span className="truncate px-2 text-13 font-medium text-[var(--text-primary)]">Orbit · Playtest</span>
  ), []));
  return null;
}

function Task() {
  const shortcuts = useRemoteTaskShortcuts('host', 'demo');
  return (
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <main className="flex min-h-screen flex-col bg-content-area">
        <ContentHeaderSlot sidebarVisible showCollapsedActions={false} isSidebarRail={false}
          rightSidebarAvailable={false} trailing={<>
            {shortcuts && <RemoteTaskShortcutButton shortcuts={shortcuts} className="mr-1" />}
            <TaskRemoteDesktopButton deviceId="host" className="mr-2" />
          </>}>
          <TaskTitle />
        </ContentHeaderSlot>
      </main>
    </FeatureSidebarSlotProvider>
  );
}

setDataOwnerGeneration('fixture', 1);
void mountPage({
  host: {
    deviceLink: {
      onRemotePush: subscription('push'),
      onPeerLinkReopened: subscription('reopened'),
      invoke: async (_device: string, _channel: string, [request]: [{ query: string; ref: unknown }]) => {
        if (request.query !== 'task-shortcuts') throw new Error('Unexpected request');
        return {
          ref: request.ref,
          blocks: names.map(title => ({
            primitive: 'plugin-card-actions', id: title,
            data: { pluginId: 'studio', revision: title, items: [{
              id: 'play', label: ctx.locale === 'zh-CN' ? '试玩' : 'Play', disabled: false,
              taskShortcut: { icon: 'gamepad', title },
            }] },
          })),
        };
      },
    },
  },
  render: () => <Task />,
});
