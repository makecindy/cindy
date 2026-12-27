import { useEffect } from 'react';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { AppFrame, ctx, mountPage, registerHost, subscription } from '../../ui-page/harness';
import type { BotGroupDetail } from '../../../src/shared/botGroupChat';
import { BotGroupChatView } from '../../../src/renderer/features/bots/BotGroupChatView';
import { BotGroupSidebarRow } from '../../../src/renderer/features/bots/BotGroupSidebarRow';
import { BotsFeatureLayout } from '../../../src/renderer/features/bots/BotsFeatureLayout';
import { refreshBotGroups, useBotGroupList, useBotGroupSummary } from '../../../src/renderer/features/bots/botGroupStore';

const roster = ['Robin', 'Aster', 'Nova', 'Pax', 'Lin'].map((name, index) => ({
  botId: name, actorId: name, name, actorKind: 'human' as const, isSelf: index === 0,
  role: index === 1 ? 'owner' as const : 'member' as const, avatar: '', avatarColor: 'gray', status: 'active' as const,
}));
const room: BotGroupDetail = {
  id: 'fixture-group', name: 'Project Atlas', serverBacked: true, selfActorId: 'Robin', revision: 5, members: roster,
  supportsNotificationSettings: true, notificationMode: 'all',
  replyMode: 'all', speakingMode: 'auto', organizerBotId: null, projectDir: null, createdAt: 1, updatedAt: 1,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null,
  messages: [], plans: [], round: { status: 'idle', speakers: [], canContinue: false }, hasMoreBefore: false,
};

function GroupEntry() {
  const navigate = useNavigate();
  const { groups } = useBotGroupList();
  const listed = useBotGroupSummary(room.id);
  useEffect(() => { if (ctx.data.warm) refreshBotGroups(); }, []);
  return <>
    {(!ctx.data.warm || listed) && <BotGroupSidebarRow group={listed ?? room} bots={[]} islandActivity={new Map()}
      now={1} selected={false} onOpenGroup={() => {
        refreshBotGroups();
        navigate('/bots/groups/fixture-group');
      }} />}
    <output hidden data-testid="list-delivered">{String(groups.some(group => group.id === 'other'))}</output>
  </>;
}

function renderGroupSettingsHistory() {
  let reads = 0;
  const listResponse = new Promise(resolve => window.addEventListener('fixture-list-response', resolve, { once: true }));
  const detailResponse = new Promise(resolve => window.addEventListener('fixture-detail-response', resolve, { once: true }));
  const detail = { ...room, revision: 6, archived: true, dissolvedAt: ctx.data.dissolved ? '2026-10-10T00:00:00Z' : null,
    members: roster.slice(0, 3) };
  registerHost({ maker: {
    listBotGroups: async () => {
      reads += 1;
      if (ctx.data.warm && reads === 1) return { ok: true, groups: [{ ...room, notificationMode: 'mentions' }] };
      await listResponse;
      return { ok: true, groups: [ctx.data.listFirst ? detail : room, { ...room, id: 'other' }] };
    },
    getBotGroup: async (_id: string, options?: { cacheOnly?: boolean }) => {
      if (options?.cacheOnly) return ctx.data.warm && !ctx.data.listFirst ? { ok: true, group: room } : { ok: false, errorCode: 'GROUP_NOT_FOUND' };
      if (ctx.data.warm) await detailResponse;
      return { ok: true, group: detail };
    },
  } });
  return <AppFrame sidebar={<GroupEntry />}>
    <Routes><Route path="/bots" element={<BotsFeatureLayout />}>
      <Route path="list" element={<div />} />
      <Route path="groups/:groupId" element={<BotGroupChatView />} />
    </Route></Routes>
  </AppFrame>;
}

void mountPage({
  route: '/bots/list',
  host: { onSelectionContextMenuAddToChat: subscription('selection-context-menu'), maker: { onBotGroupChanged: subscription('groups'), onCompanionCloudChanged: subscription('companions'),
    getPendingInteractions: async () => [], getCompanionCloudState: async () => ({ enabled: false, actors: [], demotedBotIds: [] }),
    chatServer: { ownedBots: async () => ({ ok: true, bots: [] }) } } },
  render: renderGroupSettingsHistory,
});
