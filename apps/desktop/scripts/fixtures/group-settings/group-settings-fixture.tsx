import { useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import { BotGroupSettingsDrawer } from '../../../src/renderer/features/bots/BotGroupSettingsDrawer';
import { BOT_GROUP_SETTINGS_PARAM } from '../../../src/renderer/features/bots/botGroupPresentation';
import { refreshBotGroups } from '../../../src/renderer/features/bots/botGroupStore';
import groupPicture from '../../../src/renderer/assets/agent-island-blackcat.png';

interface Data {
  role: 'owner' | 'admin' | 'member';
  alone?: boolean;
  archived?: boolean;
  activeRemoval?: boolean;
  dissolved?: boolean;
  noAbout?: boolean;
  spare?: number;
  assistant?: 'on' | 'off';
  computers?: boolean;
  unregisteredFolder?: boolean;
  picture?: boolean;
  memberInvites?: boolean;
  topicMode?: boolean;
  slowmode?: boolean;
  botReplyPosition?: boolean;
}

const data = ctx.data as unknown as Data;
const groupId = 'group-settings-fixture';
const GROUP_PICTURE_URL = 'https://cdn.example.com/group-settings-fixture.png';
const T0 = new Date(2026, 9, 28, 14, 30).getTime();
const person = (actorId: string, name: string, role: 'owner' | 'admin' | 'member', isSelf = false) => ({
  actorId, botId: actorId, actorKind: 'human', name, displayName: name, role, isSelf, isOwned: isSelf,
  avatar: '', avatarColor: 'gray', status: 'active', groupAvatar: null, avatarUrl: null,
});
const teammate = (actorId: string, name: string, owned: boolean, extra: Record<string, unknown> = {}) => ({
  actorId, botId: actorId, actorKind: 'bot', name, role: 'member', isOwned: owned, ownerName: owned ? 'Nana' : 'Alex',
  avatar: owned ? 'cindy://avatar/preset/cindy' : '🦉', avatarColor: 'gray', status: 'active', guestAccess: 'chat', ...extra,
});
const me = person('me', 'Nana', data.role, true);
const members = data.alone ? [me] : [
  me,
  person('alex', 'Alex', data.role === 'owner' ? 'admin' : 'owner'),
  person('mia', 'Mia', data.role === 'admin' ? 'member' : 'admin'),
  person('lin', 'Lin', 'member'),
  teammate('aster', 'Aster', true, { guestAccess: 'tools' }),
  teammate('pico', 'Pico', true, { status: 'paused' }),
  teammate('nova', 'Nova', false),
  ...(data.assistant ? [{ actorId: 'group-cindy', botId: 'group-cindy', actorKind: 'bot', assistant: true, name: 'Cindy', displayName: 'Cindy',
    role: 'member', isOwned: false, avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', status: 'active', avatarUrl: null }] : []),
];
const group = {
  id: groupId, name: 'Cindy 发布小组', serverBacked: true, revision: 3, selfActorId: 'me',
  topic: data.noAbout ? '' : '周四发版前收口 Android 更新卡与伙伴群聊',
  description: data.noAbout ? '' : '这里讨论每周发版：确认要合并的 PR、跑完回归、整理更新说明。\n\n需要谁处理就直接 @ 他；不确定的事情先发在群里，别私下拍板。\n发版当天由负责人统一确认，其他人只补充事实。\n周五回顾这一周的问题。',
  replyMode: data.assistant || data.topicMode ? 'all' : 'mentioned', speakingMode: 'auto', singleSpeaker: !!data.assistant, members,
  ...(data.botReplyPosition ? { supportsBotReplyInThread: true, botReplyInThread: false } : {}),
  ...(data.topicMode ? { supportsTopicMode: true, supportsMessageDelete: true, chatMode: 'standard' as const, topicPostPermission: 'all' as const } : {}),
  ...(data.slowmode ? { supportsSlowmode: true, slowmodeSeconds: 0, topicPostSlowmodeSeconds: 0 } : {}),
  ...(data.assistant ? { supportsGroupAssistant: true, assistantEnabled: data.assistant === 'on', supportsGroupProject: true,
    project: { kind: 'github', repo: 'makecindy/cindy' } } : {}),
  ...(data.computers ? { assistantDeviceId: null, assistantComputers: [{ id: 'mac', name: 'QA-Mac.local' }, { id: 'windows', name: 'Windows' }, { id: 'a'.repeat(64), name: 'a'.repeat(64) }] } : {}),
  organizerBotId: data.alone ? null : 'aster', projectDir: data.unregisteredFolder || data.role === 'member' ? null : '/Users/nana/Projects/cindy', autoContinue: false,
  supportsMentionAudiences: true, allowMentionAllBots: true,
  supportsMemberMentionAll: true, allowMemberMentionAll: false,
  supportsMemberInvites: true, allowMemberInvites: data.memberInvites === true,
  supportsDissolve: true, supportsGroupLeave: true, supportsListRemoval: true, supportsMemberAvatar: true,
  supportsGroupAvatar: true, ...(data.picture ? { avatarUrl: GROUP_PICTURE_URL } : {}),
  canInvite: data.role !== 'member', archived: !!data.archived, dissolvedAt: data.dissolved ? '2026-10-29T08:00:00Z' : null,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, plans: [], messages: [],
  hasMoreBefore: false, round: { status: data.activeRemoval ? 'running' : 'idle', speakers: data.activeRemoval ? [{ botId: 'aster', sessionId: 'group-lane', activity: 'reply' }] : [], canContinue: false }, createdAt: T0, updatedAt: T0,
};
const spare = Array.from({ length: data.spare ?? 2 }, (_, index) => ({ actorId: `spare-${index}`, botId: `spare-${index}`, name: `伙伴 ${index + 1}` }));

const currentGroup: Record<string, unknown> = { ...group };
const emitChanged = () => {
  const listeners = (window as unknown as { __uiPageSubscriptions?: Map<string, Set<(...args: unknown[]) => void>> }).__uiPageSubscriptions?.get('botGroupChanged');
  if (listeners) for (const fn of listeners) fn({ groupId });
};

void mountPage({
  route: `/bots/groups/${groupId}`,
  host: {
    maker: {
      listBotGroups: async () => ({ ok: true, groups: [currentGroup] }),
      getBotGroup: async () => ({ ok: true, group: currentGroup }),
      onBotGroupChanged: subscription('botGroupChanged'),
      resolveCompanionAvatar: async ({ avatar }: { avatar: string }) => avatar === GROUP_PICTURE_URL ? groupPicture : null,
      updateBotGroup: data.unregisteredFolder ? async () => ({ ok: false, errorCode: 'PROJECT_NOT_REGISTERED' }) : forbid('maker.updateBotGroup'),
      chatServer: {
        ownedBots: async () => ({ ok: true, bots: [{ actorId: 'aster', botId: 'aster', name: 'Aster' }, { actorId: 'pico', botId: 'pico', name: 'Pico' }, ...spare] }),
        manage: data.topicMode || data.slowmode || data.botReplyPosition
          ? async ({ action }: { action?: { type?: string; botReplyInThread?: boolean; chatMode?: string; topicPostPermission?: string; responseMode?: string; slowmodeSeconds?: number; topicPostSlowmodeSeconds?: number } }) => {
              if (action?.type === 'update') {
                if (typeof action.botReplyInThread === 'boolean') currentGroup.botReplyInThread = action.botReplyInThread;
                if (action.chatMode) currentGroup.chatMode = action.chatMode;
                if (action.topicPostPermission) currentGroup.topicPostPermission = action.topicPostPermission;
                if (action.responseMode) currentGroup.replyMode = action.responseMode;
                if (typeof action.slowmodeSeconds === 'number') currentGroup.slowmodeSeconds = action.slowmodeSeconds;
                if (typeof action.topicPostSlowmodeSeconds === 'number') currentGroup.topicPostSlowmodeSeconds = action.topicPostSlowmodeSeconds;
                currentGroup.revision = Number(currentGroup.revision ?? 1) + 1;
                refreshBotGroups();
                emitChanged();
              }
              return { ok: true };
            }
          : forbid('maker.chatServer.manage'),
        createInvite: forbid('maker.chatServer.createInvite'),
      },
    },
    dialog: { showOpenDirectory: data.unregisteredFolder ? async () => ({ success: true, path: '/work/site' }) : forbid('dialog.showOpenDirectory') },
    profileGetState: forbid('profileGetState'),
    profileUpdate: forbid('profileUpdate'),
  },
  render: () => <OpenSettings />,
});

function OpenSettings() {
  const location = useLocation();
  const [backgroundClicks, setBackgroundClicks] = useState(0);
  const [, setSearchParams] = useSearchParams();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    refreshBotGroups();
    setSearchParams({ [BOT_GROUP_SETTINGS_PARAM]: '1' }, { replace: true });
  }, [setSearchParams]);
  return <>
    <button type="button" data-testid="reopen-settings"
      onClick={() => setSearchParams({ [BOT_GROUP_SETTINGS_PARAM]: '1' }, { replace: true })}>群设置</button>
    <button type="button" data-testid="background-action" className="fixed left-8 top-80 h-12 w-40"
      onClick={() => setBackgroundClicks(value => value + 1)}>背景操作 {backgroundClicks}</button>
    <output data-testid="settings-route" hidden>{location.search}</output>
    <output data-testid="background-clicks" hidden>{backgroundClicks}</output>
    <BotGroupSettingsDrawer />
  </>;
}
