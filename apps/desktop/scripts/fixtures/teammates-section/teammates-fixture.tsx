import { AppFrame, ctx, mountPage } from '../../ui-page/harness';
import { useState } from 'react';
import { TeammatesSection } from '../../../src/renderer/features/bots/TeammatesSection';
import { railPanelStore } from '../../../src/renderer/features/cc-agent/sidebar/railPanelStore';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { sortPinnedSidebarEntries } from '../../../src/renderer/features/cc-agent/lib/pinnedSidebarOrder';
import { loadPinnedSortBy, persistPinnedSortBy, type PinnedSortBy } from '../../../src/renderer/features/cc-agent/hooks/helpers/sidebarFilterCore';

import { PinnedSection } from '../../../src/renderer/features/cc-agent/sidebar/sections/PinnedSection';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
const pinned = ['版本发布', '周报整理', '方案确认'].map((title, i) => ({
  id: `pinned-${i}`, title, preview: ['发布已完成', '本周工作汇总已生成', '等待你确认下一步'][i],
  status: 'active', workspaceKind: 'dialogue', pinnedAt: 1, createdAt: Date.now(), updatedAt: Date.now(),
  lastActivityAt: new Date(Date.now() - (3 - i) * 60000).toISOString(),
  agentType: 'claude',
} as Session));
import { addSessionAttention } from '../../../src/renderer/lib/sessionAttentionStore';
if (ctx.data.showPinned) addSessionAttention('pinned-2', 'awaiting');
const noop = () => {};
setDataOwnerGeneration('ui-fixture', 1);
function Sections() {
  const [sortBy, setSortBy] = useState(loadPinnedSortBy);
  const [manualPins, setManualPins] = useState(pinned);
  const [reorderCount, setReorderCount] = useState(0);
  const changeSort = (next: PinnedSortBy) => { setSortBy(next); persistPinnedSortBy(next); };
  if (ctx.data.rail === true) return <>
    <button type="button" onKeyDown={event => {
      if (event.key !== 'ArrowRight') return;
      const trigger = event.currentTarget;
      const { right, top } = trigger.getBoundingClientRect();
      railPanelStore.openSection('teammates', { right, top }, trigger, true);
    }}>Open teammate rail</button>
    <div className="opacity-0"><TeammatesSection railCollapsed /></div>
  </>;
  return <><TeammatesSection />{ctx.data.showPinned === true && <div data-pinned-reorder-count={reorderCount}><PinnedSection
    sortBy={sortBy} onSortByChange={changeSort}
    entries={sortPinnedSidebarEntries(manualPins.map(session => ({ kind: 'session', id: session.id, session })), sortBy)}
    allKnownProjects={[]} renderProject={() => null} runningSessionIds={new Set()}
    attachedSessionIds={new Set()} notifications={new Set(['pinned-1', 'pinned-2'])}
    onSessionClick={noop} onAction={noop} onRename={noop} onTogglePin={noop}
    onReorder={order => {
      setReorderCount(count => count + 1);
      setManualPins(previous => order.map(id => previous.find(session => session.id === id)!));
    }}
  /></div>}</>;
}
mountPage({
  route: ctx.data.route as string,
  host: () => ({
    sidebarSettings: {
      claimLegacyRendererOwner: () => ({
        dataOwnerId: 'ui-fixture', ownerGeneration: 1, claimed: true, canInitialize: true, pinnedLegacyConsumed: true,
      }),
    },
    localDb: {
      sessions: {
        list: async (_limit: unknown, status: string) =>
          status === 'archived' ? [] : ((ctx.data.sessions as Session[] | undefined) ?? []),
        get: async (id: string) =>
          ((ctx.data.sessions as Session[] | undefined) ?? []).find(session => session.id === id)
          ?? pinned.find(session => session.id === id),
      },
      messages: { list: async () => [] },
    },
  }),
  render: () => <AppFrame header={false} sidebarWidth={Number(ctx.data.sidebarWidth) || 260} sidebar={<Sections />} />,
});
