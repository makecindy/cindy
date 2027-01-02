import { useMemo } from 'react';
import { TaskShortcutButton } from '../../../src/renderer/cindy-brain/TaskShortcutButton';
import { useLocalTaskShortcuts } from '../../../src/renderer/cindy-brain/useLocalTaskShortcuts';
import { useRemoteTaskShortcuts } from '../../../src/renderer/cindy-brain/useRemoteTaskShortcuts';
import { ContentHeaderSlot } from '../../../src/renderer/components/layout/ContentHeader';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { FeatureSidebarSlotProvider, useRegisterContentHeader } from '../../../src/renderer/features/feature-context';
import { TaskRemoteDesktopButton } from '../../../src/renderer/features/remote-desktop/TaskRemoteDesktopButton';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const names = ctx.case === 'crowded'
  ? Array.from({ length: 16 }, (_, i) => `Orbit ${i + 1}`)
  : ctx.case === 'multiple' ? ['Orbit', 'Rally'] : ['Orbit'];
const local = ctx.case === 'local';
const play = ctx.locale === 'zh-CN' ? '试玩' : 'Play';

function TaskTitle() {
  useRegisterContentHeader(useMemo(() => (
    <span className="truncate px-2 text-13 font-medium text-[var(--text-primary)]">Orbit · Playtest</span>
  ), []));
  return null;
}

function Task() {
  const remoteShortcuts = useRemoteTaskShortcuts(local ? null : 'host', 'demo');
  const localShortcuts = useLocalTaskShortcuts(local ? 'demo' : null);
  const shortcuts = remoteShortcuts ?? localShortcuts;
  return (
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <main className="flex min-h-screen flex-col bg-content-area">
        <ContentHeaderSlot sidebarVisible showCollapsedActions={false} isSidebarRail={false}
          rightSidebarAvailable={false} trailing={<>
            {shortcuts && <TaskShortcutButton shortcuts={shortcuts} className={local ? 'mr-2' : 'mr-1'} />}
            {!local && <TaskRemoteDesktopButton deviceId="host" className="mr-2" />}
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
    ghosts: {
      listSync: () => ({ ghosts: [{ manifest: { id: 'studio', name: 'Studio', card: {} }, enabled: true, approval: { state: 'approved' }, dir: '/studio' }] }),
      onChanged: subscription('plugins'),
      onCardUpdated: subscription('card'),
      onCardPending: subscription('pending'),
      getCardPendingSnapshot: async () => ({}),
      listCardsBySession: async () => ({ cards: names.map(title => ({
        callId: title, ghostId: 'studio', height: 100, v: 2,
        html: `<button data-ghost-action="play" data-ghost-task-shortcut="gamepad" data-ghost-task-shortcut-title="${title}">${play}</button>`,
      })) }),
    },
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
              id: 'play', label: play, disabled: false,
              taskShortcut: { icon: 'gamepad', title },
            }] },
          })),
        };
      },
    },
  },
  render: () => <Task />,
});
