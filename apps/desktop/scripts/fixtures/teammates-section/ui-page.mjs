import assert from 'node:assert/strict';
import sharp from 'sharp';

const data = 'window.__uiPage.ctx.data';
const profiles = ['Cindy', 'Writer', 'Researcher', 'Designer', 'Translator', 'Reviewer'].map((name, index) => ({
  id: `mate-${index + 1}`, name, avatar: '', avatarColor: 'violet', channel: 'local',
  status: 'active', enabled: true, skills: [], capabilities: {}, createdAt: 0,
  lastMessageAt: 600 - index, lastMessagePreview: 'Ready',
  sessions: [{ id: `chat-${index}`, kind: 'chat', role: 'canonical' }],
}));

export default {
  name: 'teammates-section',
  entry: './teammates-fixture.tsx',
  viewport: { width: 800, height: 600 },
  real: 'TeammatesSection rows, PinnedSection display sorting and menu, single/multi-column SortableJS drag controls, current-chat preview, show-all/show-less controls, avatar strip, theme and translations',
  notCovered: 'Real database readiness and roster reads, cloud/device connections, create/delete menus, message delivery, pinned drag persistence and collapsed RailNav',
  stubs: {
    'src/renderer/features/cc-agent/sidebar/sessionWorktreeInfo': { partial: 'export const useTaskInfoWorktree=()=>null;' },
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth=()=>({dataOwnerId:"ui-fixture"});' },
    'src/renderer/features/bots/botStore': { partial: `export const useBotProfiles=()=>${data}.profiles; export const useBotUnreadCounts=()=>(${data}.unread||{}); export const useBotProfilesLoadState=()=>${data}.loadState||'ready'; export const hasLoadedBotProfiles=()=>!${data}.loadState||${data}.loadState==='ready';` },
    'src/renderer/features/bots/useRemoteBots': { partial: `export const useRemoteBots=()=>${data}.remoteBots;` },
    'src/renderer/features/bots/companionCloudStore': { partial: 'const snapshot={enabled:false,actors:[],demotedBotIds:[]}; export const useCompanionCloud=()=>snapshot;' },
    'src/renderer/features/bots/botGroupStore': { partial: `export const useBotGroupList=()=>({groups:${data}.groups||[],loaded:true});` },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': { partial: 'export const useDeviceLinkDeviceList=()=>[]; export const useDeviceLinkDeviceListRequestState=()=>({status:"ready",error:null});' },
    'src/renderer/state/agentIslandActivity': { partial: `export const useAgentIslandActivityMap=()=>new Map(${data}.activities||[]); const picked=new Map(); export const useAgentIslandActivitiesFor=(ids)=>{const all=new Map(${data}.activities||[]); const next=new Map(ids.filter((id)=>all.has(id)).map((id)=>[id,all.get(id)])); const key=ids.join('|'); const prev=picked.get(key); if(prev&&prev.size===next.size&&[...next].every(([id,activity])=>prev.get(id)===activity)) return prev; picked.set(key,next); return next;};` },
    'src/renderer/features/bots/BotCreateMenu': 'export const BotCreateMenu=()=>null;',
    'src/renderer/features/bots/BotDeleteDialog': 'export const BotDeleteDialog=()=>null;',
  },
  cases: {
    'rail-keyboard-pin': {
      about: 'Keyboard pinning keeps focus in the visible teammate rail',
      data: { rail: true, profiles: [], remoteBots: [], route: '/bots', groups: [{
        id: 'review', name: '设计评审', replyMode: 'all', speakingMode: 'auto', members: [],
        speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
      }] },
    },
    ...Object.fromEntries(['pin', 'unpin'].map(action => [`group-keyboard-${action}`, {
      about: 'A keyboard pin action restores focus to the group row after moving it',
      storage: action === 'unpin' ? { 'sidebar.pinnedBotGroups.v1.owner.ui-fixture': JSON.stringify({ review: 100 }) } : {},
      data: { profiles: [], remoteBots: [], route: '/bots', groups: [{
        id: 'review', name: '设计评审', replyMode: 'all', speakingMode: 'auto', members: [],
        speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
      }] },
    }])),
    'startup-read-pending': {
      about: '#9706: initial read is pending; show loading instead of implying no buddies',
      data: { profiles: [], remoteBots: [], route: '/bots', loadState: 'pending' },
    },
    ...Object.fromEntries(['text', 'list', 'card', 'card-columns'].map(mode => [`pinned-sort-drag-${mode}`, {
      about: 'Recent-activity pins cannot be reordered; switching back restores the manual order and enables dragging',
      storage: { 'sidebar.cardMode': mode === 'card-columns' ? 'card' : mode },
      data: { showPinned: true, profiles: [], remoteBots: [], route: '/bots', sidebarWidth: mode === 'card-columns' ? 440 : mode === 'card' ? 240 : 260 },
    }])),
    'startup-read-error': {
      about: 'A failed roster read offers explicit recovery instead of an empty-roster create invitation; presentation fixture only',
      data: { profiles: [], remoteBots: [], route: '/bots', loadState: 'error' },
    },
    'pinned-sort': {
      about: 'Pinned display sorting changes task order and restores the manual order without changing view style',
      data: { showPinned: true, profiles: [], remoteBots: [], route: '/bots' },
    },
    'pinned-collapsed-avatars': {
      about: 'Collapsed avatars keep pinned entries first and offer the pin menu',
      storage: {
        'sidebar.teammatesSection.v1.owner.ui-fixture': 'collapsed',
        'sidebar.teammatesCollapsedAvatars.v1.owner.ui-fixture': 'true',
        'sidebar.pinnedBotGroups.v1.owner.ui-fixture': JSON.stringify({ 'group-trip': 200 }),
      },
      data: {
        showPinned: true,
        sidebarWidth: 260,
        route: '/bots/mate-1',
        profiles: [
          { ...profiles[0], name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', pinnedAt: 300, lastMessageAt: Date.now() - 180000 },
          { ...profiles[1], name: '写作伙伴', avatar: 'cindy://avatar/preset/dash', pinnedAt: 100, lastMessageAt: Date.now() - 120000 },
          { ...profiles[2], name: '研究伙伴', avatar: 'cindy://avatar/preset/lizi', lastMessageAt: Date.now() - 60000 },
          { ...profiles[3], name: '设计伙伴', avatar: 'cindy://avatar/preset/dash', lastMessageAt: Date.now() - 50000 },
          { ...profiles[4], name: '翻译伙伴', avatar: 'cindy://avatar/preset/lizi', lastMessageAt: Date.now() - 40000 },
          { ...profiles[5], name: '评审伙伴', avatar: 'cindy://avatar/preset/cindy', lastMessageAt: Date.now() - 30000 },
        ],
        unread: { 'mate-3': 1, 'mate-6': 1 },
        activities: [['chat-1', { sessionId: 'chat-1', phase: 'needs-interaction' }]],
        remoteBots: [],
        groups: [{
          id: 'group-trip', name: '周末出游', replyMode: 'all', speakingMode: 'auto',
          members: ['dash', 'lizi'].map((preset, index) => ({
            botId: `pin-member-${index}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active',
          })),
          speakingBotIds: [], organizerBotId: 'pin-member-0', projectDir: null,
          lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '@你 周末集合时间确认', createdAt: Date.now() - 90000 },
          planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 90000,
          serverUnread: { count: 2, mentioned: true },
        }],
      },
    },
    'compact-list': {
      about: 'Compact local, remote, multi-device and group rows keep two lines, timestamps and status across UI font sizes',
      data: {
        sidebarWidth: 280, route: '/bots', unread: { 'mate-2': 1 },
        profiles: [
          { ...profiles[0], id: 'cindy-default', avatar: 'cindy://avatar/preset/cindy', lastMessageAt: Date.now(), lastMessagePreview: '日程已更新' },
          { ...profiles[1], avatar: 'cindy://avatar/live/blackcat', lastMessageAt: Date.now() - 60000, lastMessagePreview: '草稿已完成' },
        ],
        remoteBots: ['cindy-default', 'editor'].map((id, index) => ({
          id, name: index ? 'Editor' : 'Cindy', deviceId: 'studio', deviceName: 'Studio', online: true,
          avatar: 'cindy://avatar/preset/lizi', avatarColor: 'violet', activityAt: Date.now() - 120000, preview: '已校对',
        })),
        groups: [{
          id: 'review', name: '周报', replyMode: 'all', speakingMode: 'auto',
          members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
          organizerBotId: 'dash', projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null,
          lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '周五发布', createdAt: Date.now() - 180000 },
          serverUnread: { count: 2, mentioned: false }, createdAt: 1, updatedAt: Date.now() - 180000,
        }],
        sessions: [{
          id: 'draft', title: 'Draft', userId: 'ui-fixture', status: 'active', workspaceKind: 'dialogue', agentKind: 'pi',
          createdBySession: { kind: 'session', sessionId: 'chat-1', botId: 'mate-2', botName: 'Writer' },
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), _count: { messages: 1 },
        }],
      },
    },
    'collapse-attention': {
      about: 'Independent icon/list choice; collapsed avatars opt-in preserves the default attention-only behavior',
      data: { showPinned: true, profiles: [
        { ...profiles[0], lastMessageAt: Date.now() - 180000, name: '日程助手', avatar: 'cindy://avatar/preset/cindy', lastMessagePreview: '今天的安排已同步' },
        { ...profiles[1], lastMessageAt: Date.now() - 120000, name: '写作伙伴', avatar: 'cindy://avatar/preset/dash', lastMessageRole: 'assistant', lastMessagePreview: '周报已整理好，请查看' },
        { ...profiles[2], lastMessageAt: Date.now() - 60000, name: '研究伙伴', avatar: 'cindy://avatar/preset/lizi', lastMessagePreview: '请选择接下来要研究的方向' },
      ], unread: { 'mate-2': 1 }, activities: [['chat-2', { sessionId: 'chat-2', phase: 'needs-interaction' }]], remoteBots: [], route: '/bots' },
    },
    'group-avatar-hover': {
      about: 'Two-to-five-member artwork retains transparent gaps through hover, selection and compact mode',
      data: { profiles: [], remoteBots: [], route: '/bots', groups: [2, 3, 4, 5].map(count => ({
        id: `cutout-${count}`, name: count === 4 ? 'Agent群聊' : `Group ${count}`, replyMode: 'all', speakingMode: 'auto',
        members: ['cindy', 'dash', 'lizi', '', 'dash'].slice(0, count).map((preset, index) => ({
          botId: `member-${index}`, name: preset || '用户', avatar: preset ? `cindy://avatar/preset/${preset}` : '', avatarColor: 'violet', status: 'active',
        })),
        speakingBotIds: [], organizerBotId: 'member-0', projectDir: null,
        lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '看看这份设计的效果', createdAt: Date.now() - 60_000 },
        planningBotId: null, openPlan: null, createdAt: count, updatedAt: count,
      })) },
    },
    'remote-running-snapshot': {
      about: 'Standalone remote running snapshot keeps the processing subtitle without an expanded orange dot',
      data: { profiles: [], route: '/bots/remote/studio/writer', remoteBots: [{
        id: 'writer', name: 'Writer', deviceId: 'studio', deviceName: 'Studio',
        avatar: 'cindy://avatar/preset/dash', avatarColor: 'violet', online: true,
        preview: 'Previous reply', activityAt: 1, sessionId: 'remote-session',
        teammateActivity: { phase: 'running' },
      }] },
    },
    'selected-remote-running-snapshot': {
      about: 'Selected remote Cindy retains its processing subtitle when only the running snapshot remains',
      data: { profiles: [], route: '/bots/remote/studio/cindy-default', remoteBots: [{
        id: 'cindy-default', name: 'Cindy', deviceId: 'studio', deviceName: 'Studio',
        avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', online: true,
        preview: 'Previous reply', activityAt: 1, sessionId: 'remote-session',
        teammateActivity: { phase: 'running' },
      }] },
    },
    'running-preview-parity': {
      about: 'Local, remote and merged Cindy progress match the group breathing icon and orange text',
      data: {
        profiles: [{ ...profiles[0], id: 'cindy-default', templateId: 'cindy', avatar: 'cindy://avatar/preset/cindy', sessions: [{ id: 'cindy-chat', kind: 'chat', role: 'canonical' }] }, { ...profiles[1], avatar: 'cindy://avatar/preset/dash' }],
        activities: [['cindy-chat', { phase: 'running', sessionId: 'cindy-chat' }], ['chat-1', { phase: 'running', sessionId: 'chat-1' }]],
        remoteBots: [{ id: 'remote-writer', name: 'Remote Writer', deviceId: 'studio', deviceName: 'Studio', avatar: 'cindy://avatar/preset/lizi', avatarColor: 'violet', online: true, activityAt: 1, teammateActivity: { phase: 'running' } }],
        route: '/bots/cindy-default',
        groups: [{ id: 'running-group', name: '正在协作的群', replyMode: 'all', speakingMode: 'auto', members: [{ botId: 'dash', name: 'Dash', avatar: 'cindy://avatar/preset/dash', avatarColor: 'violet', status: 'active' }], organizerBotId: 'dash', projectDir: null, speakingBotIds: ['dash'], planningBotId: null, openPlan: null, teammateActivity: { phase: 'running' }, createdAt: 1, updatedAt: 1 }],
      },
    },
    'completed-group-unread': {
      about: 'Group bot replies stay ordinary unread; list shows neutral counts and icons show compact minimal-ink numeric badges including 99+',
      data: { profiles: [], remoteBots: [], route: '/bots', groups: ['伙伴回复未读', '普通未读', '超多未读'].map((name, index) => ({
        id: `completed-${index}`, name, replyMode: 'all', speakingMode: 'auto',
        members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
        organizerBotId: 'dash', projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null,
        teammateActivity: { phase: index === 0 ? 'completed' : 'idle' },
        lastMessage: { authorKind: index === 0 ? 'bot' : 'user', isSelf: false, authorName: index === 0 ? 'Dash' : 'Alex', preview: index === 0 ? '报告已整理好，等你查看' : '今天的讨论有新消息', createdAt: Date.now() - (index + 1) * 60000 },
        serverUnread: { count: [3, 12, 128][index], mentioned: false }, createdAt: 1, updatedAt: Date.now() - (index + 1) * 60000,
      })) },
    },
    'topic-reply-unread': {
      about: 'Topic-reply preview truncates before the unread count instead of running under it',
      data: { profiles: [], remoteBots: [], route: '/bots', groups: [{
        id: 'topic-unread', name: 'Cindy Plugin For VSCode', replyMode: 'all', speakingMode: 'auto',
        members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
        organizerBotId: 'dash', projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null,
        lastMessage: { authorKind: 'user', isSelf: false, authorName: 'liugaowei', preview: '评价一下这个插件的安装步骤和权限说明，顺便看看更新记录', createdAt: Date.now() - 3600000, messageId: '40000000-0000-4000-8000-000000000002', threadRootId: '40000000-0000-4000-8000-000000000001' },
        serverUnread: { count: 1, mentioned: false }, createdAt: 1, updatedAt: Date.now() - 3600000,
      }] },
    },
    'message-kinds': {
      about: '1-on-1 bot green, ordinary group neutral list count & header aggregate without avatar dot, @me group blue even while running or awaiting',
      data: {
        profiles: [{ ...profiles[0], name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', lastMessageAt: Date.now(), lastMessageRole: 'assistant', lastMessagePreview: '报告已整理好，等你查看' }],
        unread: { 'mate-1': 1 }, remoteBots: [], route: '/bots/groups/attention-1',
        groups: ['普通群消息', '有人提到我', '群里正在处理', '群里等待确认'].map((name, index) => ({
          id: `attention-${index}`, name, replyMode: 'all', speakingMode: 'auto',
          members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
          speakingBotIds: index === 2 ? ['dash'] : [], organizerBotId: 'dash', projectDir: null,
          lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: ['今天的讨论有新消息', '请你看一下这份方案', '正在整理讨论内容', '这一步需要你确认'][index], createdAt: Date.now() - (index + 1) * 60000 },
          planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - (index + 1) * 60000,
          ...(index === 3 ? { teammateActivity: { phase: 'needs-interaction' } } : {}),
          serverUnread: { count: index === 0 ? 12 : 2, mentioned: index !== 0 },
        })),
      },
    },
    'group-notification-modes': {
      about: 'Group notification modes: all shows neutral count & header aggregate, mentions hides plain count and surfaces @me blue, none stays muted even on @me',
      data: {
        profiles: [], remoteBots: [], route: '/bots',
        groups: [
          {
            id: 'mode-all', name: '关注群普通未读', replyMode: 'all', speakingMode: 'auto', notificationMode: 'all',
            members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
            speakingBotIds: [], organizerBotId: 'dash', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '今天的同步纪要发群里了', createdAt: Date.now() - 60000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 60000,
            serverUnread: { count: 8, mentioned: false },
          },
          {
            id: 'mode-mentions-hit', name: '仅@我群被提及', replyMode: 'all', speakingMode: 'auto', notificationMode: 'mentions',
            members: ['cindy', 'dash'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
            speakingBotIds: [], organizerBotId: 'cindy', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '@你 看一下这个改动', createdAt: Date.now() - 120000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 120000,
            serverUnread: { count: 2, mentioned: true },
          },
          {
            id: 'mode-mentions-plain', name: '仅@我群无提及', replyMode: 'all', speakingMode: 'auto', notificationMode: 'mentions',
            members: ['cindy', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
            speakingBotIds: [], organizerBotId: 'cindy', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '大家中午吃什么', createdAt: Date.now() - 180000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 180000,
            serverUnread: { count: 19, mentioned: false },
          },
          {
            id: 'mode-none', name: '静音公告群', replyMode: 'all', speakingMode: 'auto', notificationMode: 'none',
            members: ['dash', 'lizi'].map(preset => ({ botId: preset, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active' })),
            speakingBotIds: [], organizerBotId: 'dash', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '@你 周末系统维护通知', createdAt: Date.now() - 240000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 240000,
            serverUnread: { count: 5, mentioned: true },
          },
        ],
      },
    },
    ...Object.fromEntries(['other-computer-running', 'other-computer-running-mirror', 'local-working-remote-selected'].map(name => {
      const localWorking = name === 'local-working-remote-selected';
      return [name, {
        about: 'Merged Cindy keeps background-computer work visible without a duplicate running dot or route change',
        data: {
          profiles: [{ ...profiles[0], id: 'cindy-default', templateId: 'cindy', avatar: 'cindy://avatar/preset/cindy', lastMessagePreview: '本机上一条消息' }],
          remoteBots: [{ id: 'cindy-default', name: 'Cindy', deviceId: 'studio', deviceName: 'Studio',
            avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', online: true, sessionId: 'studio-chat', activityAt: 1,
            preview: '远程上一条消息', ...(localWorking ? {} : name.endsWith('-mirror')
              ? { teammateActivity: { phase: 'running' } }
              : { generation: { phase: 'processing', startedAt: null } }),
          }],
          route: localWorking ? '/bots/remote/studio/cindy-default' : '/bots/cindy-default',
          activities: localWorking ? [['chat-0', { sessionId: 'chat-0', phase: 'running', workingPhase: 'processing', startedAtMs: null }]] : [],
        },
      }];
    })),
    'group-types': {
      about: 'Group and private rows retain their original avatars without type markers; running/unread status semantics remain',
      data: {
        profiles: profiles.slice(0, 2).map((bot, index) => ({ ...bot, lastMessageAt: Date.now() - (index + 5) * 60000, lastMessagePreview: ['设计稿已更新', '收到，继续整理'][index], avatar: `cindy://avatar/preset/${['cindy', 'dash'][index]}` })),
        remoteBots: [], route: '/bots/groups/type-1',
        groups: [1, 2].map((count, index) => ({
          id: `type-${count}`, name: ['单伙伴群', '周末出游'][index],
          replyMode: 'all', speakingMode: 'auto',
          members: ['cindy', 'dash', 'lizi'].slice(0, count).map((preset, memberIndex) => ({
            botId: `member-${memberIndex}`, name: ['Cindy', 'Writer', 'Researcher'][memberIndex],
            avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active',
          })),
          speakingBotIds: index === 0 ? ['member-0'] : [], organizerBotId: 'member-0', projectDir: null,
          lastMessage: { authorKind: 'user', authorName: 'Alice', preview: ['看看这个设计', '周六一起出发', '分享一本好书'][index], createdAt: Date.now() - index },
          planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - index,
          serverUnread: { count: 2, mentioned: index < 2 },
        })),
      },
    },
    'group-avatars': {
      about: 'Collapsed one-to-five-member groups keep their composition and corner-dot space',
      data: { profiles: [], remoteBots: [], route: '/bots/groups/group-2', groups: [1, 2, 3, 4, 5].map(count => ({
        id: `group-${count}`, name: `Group ${count}`, replyMode: 'all', speakingMode: 'auto',
        members: profiles.slice(0, count).map(bot => ({ botId: bot.id, name: bot.name, avatar: '', avatarColor: bot.avatarColor, status: 'active' })),
        speakingBotIds: ['mate-1'], organizerBotId: 'mate-1', projectDir: null, lastMessage: null,
        planningBotId: null, openPlan: null, createdAt: count, updatedAt: count,
      })) },
    },
    states: {
      about: 'Shared solid-dot states in expanded rows and collapsed overflow',
      data: { profiles: profiles.slice(0, 5).map((bot, index) => ({ ...bot, needsAttention: index === 1,
        lastMessageAt: Date.now() - index * 60_000,
        avatar: 'cindy://avatar/preset/cindy', lastMessagePreview: ['Working', 'Waiting', 'Finished', 'New message', 'Error'][index] })),
        remoteBots: [], route: '/bots/mate-2', unread: { 'mate-3': 1, 'mate-4': 1 },
        activities: ['running', 'needs-interaction', 'completed', 'idle', 'error'].map((phase, index) =>
          [`chat-${index}`, { sessionId: `chat-${index}`, phase, attention: true, workingPhase: 'processing', startedAtMs: null }]),
      },
    },
    ...Object.fromEntries([
    ['default', '/bots/mate-6'],
    ['session', '/bots/mate-6/session/session-6'],
    ['history', '/bots/mate-6/history/session-6'],
    ['direct', '/bots/mate-6/direct/thread-6'],
    ['remote', '/bots/remote/remote-device/mate-6'],
    ['merged-cindy', '/bots/remote/remote-device/cindy-default'],
  ].map(([name, route]) => {
    const merged = name === 'merged-cindy';
    const localProfiles = merged
      ? profiles.map((bot, index) => index === 5 ? { ...bot, id: 'cindy-default', name: 'Cindy', templateId: 'cindy' } : bot)
      : name === 'remote' ? profiles.slice(0, 5) : profiles;
    const remoteBots = name === 'remote' || merged ? [{
      id: merged ? 'cindy-default' : 'mate-6', name: merged ? 'Cindy' : 'Reviewer',
      deviceId: 'remote-device', deviceName: 'Studio', online: true, avatar: '', avatarColor: 'violet',
      preview: 'Ready', activityAt: 595, sessionId: 'remote-session',
      ...(merged ? { lastReplyAt: Date.now(), readAt: 0 } : {}),
    }] : [];
    return [name, {
      about: `Shell-mounted sidebar on ${name} route; selected sixth row and reversible collapse`,
      data: { profiles: localProfiles, remoteBots, route },
    }];
  })),
    ...Object.fromEntries([11, 999].map(count => [`long-speakers-${count}`, {
      about: 'Long speaking member names ellipsize before the unread count in a narrow sidebar',
      data: { profiles: [], remoteBots: [], route: count === 11 ? '/bots' : '/bots/groups/long-speakers', groups: [{
        id: 'long-speakers', name: 'Cindy开发', replyMode: 'all', speakingMode: 'auto',
        members: ['Cindy (dash)', 'orik (kiro)', '另一个名字很长的伙伴'].map((name, index) => ({
          botId: `speaker-${index}`, name, avatar: '', avatarColor: 'violet', status: 'active',
        })),
        speakingBotIds: ['speaker-0', 'speaker-1', 'speaker-2'],
        organizerBotId: 'speaker-0', projectDir: null, lastMessage: null,
        planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
        serverUnread: { count, mentioned: count > 99 },
      }] },
    }])),
    ...Object.fromEntries([true, false].map(withMentions => [withMentions ? 'collapsed-mention' : 'collapsed-plain', {
      about: withMentions
        ? 'Collapsed strip: group mentions stay blue while ordinary watched group unread aggregates in the section header without gray dots'
        : 'Collapsed strip: ordinary watched group unread aggregates in the section header without avatar dots and selection uses an outline',
      data: { profiles: profiles.slice(0, 2).map((bot, index) => ({ ...bot, avatar: `cindy://avatar/preset/${['dash', 'lizi'][index]}` })),
        remoteBots: [], route: '/bots/groups/group-0', groups: ['周末出游', '设计评审', '读书会'].map((name, index) => ({
        id: `group-${index}`, name, replyMode: 'all', speakingMode: 'auto',
        members: (index === 1 ? ['cindy', 'dash', 'lizi'] : ['cindy', 'lizi']).map((preset, memberIndex) => ({
          botId: `member-${memberIndex}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active',
        })),
        speakingBotIds: index === 0 ? ['member-0'] : [], organizerBotId: 'member-0', projectDir: null,
        lastMessage: { authorKind: 'user', authorName: 'Alice', preview: '@me', createdAt: Date.now() - index },
        planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - index,
        serverUnread: { count: 2, mentioned: withMentions && index < 2 },
      })) },
    }])),
    'device-names': {
      about: 'Duplicate and missing computer names never expose device fingerprints in teammate rows',
      data: { profiles: [], route: '/bots', remoteBots: [
        { id: 'writer', name: 'Writer', deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', deviceName: 'Mac Studio', online: true, preview: 'Ready', activityAt: 0 },
        { id: 'researcher', name: 'Researcher', deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', deviceName: 'Mac Studio', online: true, preview: 'Ready', activityAt: 0 },
        { id: 'designer', name: 'Designer', deviceId: 'cccccccccccccccccccccccccccccccc', deviceName: '', online: false, preview: 'Ready', activityAt: 0 },
      ] },
    },
    'remote-hide-recover': {
      about: '#13461: Hide a remote companion via context menu, inspect it with its device label in the shared hidden section, and restore it',
      data: {
        profiles: [
          { ...profiles[0], name: '写作伙伴', avatar: 'cindy://avatar/preset/dash', lastMessagePreview: '今天的草稿已整理好' },
          { ...profiles[1], name: '本地隐藏伙伴', avatar: 'cindy://avatar/preset/lizi', hiddenAt: 10 },
        ],
        remoteBots: [
          { id: 'studio-ops', name: '发布助手', deviceId: 'mac-studio', deviceName: 'Mac Studio', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'blue', online: true, connectionKnown: true, preview: 'CI 流水线已就绪', activityAt: 500 },
          { id: 'office-review', name: '代码评审', deviceId: 'office-mac', deviceName: 'Office Mac', avatar: 'cindy://avatar/preset/dash', avatarColor: 'amber', online: false, connectionKnown: true, preview: '昨天完成 3 条建议', activityAt: 400 },
        ],
        route: '/bots/mate-1',
      },
    },
    'group-pin-unpin': {
      about: 'Pin and unpin a group from the sidebar context menu; pinned group moves above earlier-pinned bots and renders the pin icon',
      data: {
        profiles: [
          { ...profiles[0], name: '写作伙伴', avatar: 'cindy://avatar/preset/dash', lastMessageAt: 500, lastMessagePreview: '今天的草稿已整理好' },
          { ...profiles[1], name: '研究伙伴', avatar: 'cindy://avatar/preset/lizi', pinnedAt: 100, lastMessageAt: 10, lastMessagePreview: '资料已归档' },
        ],
        remoteBots: [],
        groups: [
          {
            id: 'group-trip', name: '周末出游', replyMode: 'all', speakingMode: 'auto',
            members: ['cindy', 'dash'].map((preset, index) => ({
              botId: `member-${index}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active',
            })),
            speakingBotIds: [], organizerBotId: 'member-0', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'Alex', preview: '周六早上九点集合', createdAt: 20 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 20,
          },
          {
            id: 'group-design', name: '设计评审', replyMode: 'all', speakingMode: 'auto',
            members: ['dash', 'lizi'].map((preset, index) => ({
              botId: `member-d-${index}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'blue', status: 'active',
            })),
            speakingBotIds: [], organizerBotId: 'member-d-0', projectDir: null,
            lastMessage: { authorKind: 'bot', isSelf: false, authorName: 'Dash', preview: '新版本草图已上传', createdAt: 300 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 300,
          },
        ],
        route: '/bots/mate-1',
      },
    },
    'nested-collapsed-spacing': {
      about: 'Collapsed nested task disclosures on Cindy and groups keep uniform 2px row gaps matching rows without nested tasks',
      data: {
        sidebarWidth: 300,
        profiles: [
          {
            ...profiles[0], id: 'cindy-default', templateId: 'cindy', name: 'Cindy',
            avatar: 'cindy://avatar/preset/cindy', pinnedAt: 300, lastMessageAt: Date.now() - 60000,
            lastMessagePreview: 'Ready', sessions: [{ id: 'cindy-chat', kind: 'chat', role: 'canonical' }],
          },
          {
            ...profiles[1], id: 'mate-assistant', name: '小助理',
            avatar: 'cindy://avatar/preset/dash', pinnedAt: 100, lastMessageAt: Date.now() - 120000,
            lastMessagePreview: '已在 Gmail 确认回信发给了 William Liu',
            sessions: [{ id: 'assistant-chat', kind: 'chat', role: 'canonical' }],
          },
          {
            ...profiles[2], id: 'mate-analyst', name: '数据师',
            avatar: 'cindy://avatar/preset/lizi', lastMessageAt: Date.now() - 180000,
            lastMessagePreview: 'Cindy 双站 GA4 日报',
            sessions: [{ id: 'analyst-chat', kind: 'chat', role: 'canonical' }],
          },
        ],
        remoteBots: [],
        groups: [
          {
            id: 'group-feedback', name: 'Cindy反馈交流', external: true, notificationMode: 'none',
            replyMode: 'all', speakingMode: 'auto',
            members: ['cindy', 'dash', 'lizi'].map((preset, index) => ({
              botId: `fb-${index}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', status: 'active',
            })),
            speakingBotIds: [], organizerBotId: 'fb-0', projectDir: null,
            assistantSessionIds: ['group-nested-1'],
            lastMessage: { authorKind: 'user', isSelf: false, authorName: 'mingzaily', preview: '左边列表筛选项 放出来之后间距更清楚', createdAt: Date.now() - 90000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 90000,
          },
          {
            id: 'group-plugin', name: 'Cindy Plugin For XD', notificationMode: 'none',
            replyMode: 'all', speakingMode: 'auto',
            members: ['dash', 'lizi'].map((preset, index) => ({
              botId: `pl-${index}`, name: preset, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'blue', status: 'active',
            })),
            speakingBotIds: [], organizerBotId: 'pl-0', projectDir: null,
            lastMessage: { authorKind: 'user', isSelf: false, authorName: '章弘毅', preview: '我在使用 Cindy 进行 Windows 桌面端验收', createdAt: Date.now() - 240000 },
            planningBotId: null, openPlan: null, createdAt: 1, updatedAt: Date.now() - 240000,
          },
        ],
        sessions: [
          {
            id: 'cindy-nested-1', title: 'Investigate sidebar spacing', userId: 'ui-fixture', status: 'active',
            workspaceKind: 'dialogue', agentKind: 'pi', source: 'desktop', workingDir: '/example', projectDir: null,
            createdBySession: { kind: 'session', sessionId: 'cindy-chat', botId: 'cindy-default', botName: 'Cindy' },
            userSendAt: new Date(Date.now() - 60000).toISOString(),
            lastActivityAt: new Date(Date.now() - 60000).toISOString(),
            createdAt: new Date(Date.now() - 60000).toISOString(),
            updatedAt: new Date(Date.now() - 60000).toISOString(),
            _count: { messages: 1 },
          },
          {
            id: 'group-nested-1', title: 'Group feedback triage', userId: 'ui-fixture', status: 'active',
            workspaceKind: 'dialogue', agentKind: 'pi', source: 'desktop', workingDir: '/example', projectDir: null,
            createdBySession: { kind: 'session', sessionId: 'group-feedback-origin', groupId: 'group-feedback' },
            userSendAt: new Date(Date.now() - 90000).toISOString(),
            lastActivityAt: new Date(Date.now() - 90000).toISOString(),
            createdAt: new Date(Date.now() - 90000).toISOString(),
            updatedAt: new Date(Date.now() - 90000).toISOString(),
            _count: { messages: 1 },
          },
        ],
        activities: [
          ['cindy-chat', { sessionId: 'cindy-chat', phase: 'running', workingPhase: 'thinking', startedAtMs: null }],
          ['cindy-nested-1', { sessionId: 'cindy-nested-1', phase: 'needs-interaction' }],
          ['group-nested-1', { sessionId: 'group-nested-1', phase: 'needs-interaction' }],
        ],
        route: '/bots',
      },
    },
  },
  async check(page, ui) {
    if (ui.case === 'rail-keyboard-pin') {
      await page.getByRole('button', { name: 'Open teammate rail' }).press('ArrowRight');
      const row = page.locator('[data-rail-panel]').getByRole('button', { name: '设计评审', exact: true });
      await row.press('Shift+F10');
      await page.getByRole('menuitem', { name: await ui.t('bots.list.pin'), exact: true }).press('Enter');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '设计评审'
        && !!document.activeElement.closest('[data-rail-panel]'));
      assert.ok(await row.evaluate(button => button.matches(':focus-visible')));
      await ui.capture('rail-focus-restored');
      return;
    }
    if (ui.case === 'group-keyboard-pin' || ui.case === 'group-keyboard-unpin') {
      const pin = ui.case === 'group-keyboard-pin';
      const roster = page.locator('[data-sidebar-section=teammates]');
      const row = roster.getByRole('button', { name: '设计评审', exact: true });
      const pinned = roster.getByRole('region', { name: await ui.t('bots.folders.pinned'), exact: true });
      assert.equal(await pinned.count(), pin ? 0 : 1);
      const original = await row.elementHandle();
      await row.press('Shift+F10');
      await page.getByRole('menuitem', { name: await ui.t(pin ? 'bots.list.pin' : 'bots.list.unpin'), exact: true }).press('Enter');
      assert.equal(await pinned.count(), pin ? 1 : 0);
      assert.equal(await original.evaluate(button => button.isConnected), false);
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '设计评审', null, { timeout: 2000 });
      assert.ok(await row.evaluate(button => button.matches(':focus-visible')));
      await ui.capture('focus-restored');
      return;
    }
    if (ui.case === 'compact-list') {
      const section = page.locator('[data-sidebar-section="teammates"]');
      await section.getByTestId('bot-nested-toggle').waitFor();
      const rows = section.locator('[data-testid="cindy-device-row"], [data-bot-group-id], button:has([data-teammate-timestamp])');
      assert.equal(await rows.count(), 4);
      for (const row of await rows.all()) assert.equal(Math.round((await row.boundingBox()).height), 59);
      await section.getByRole('button', { name: await ui.t('bots.title'), exact: true }).hover();
      await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
      const compact = page.getByRole('menuitem', { name: await ui.t('bots.list.viewCompact'), exact: true });
      assert.equal(await compact.count(), 1);
      await ui.capture('menu');
      await compact.click();
      for (const size of [14, 18, 24, 12]) {
        if (size !== 14) await section.evaluate((root, uiSize) => {
          for (const [token, base] of Object.entries({ xs: 12, 11: 11, 12: 12, 14: 14 })) {
            root.style.setProperty(`--text-${token}`, `${Math.round(base * uiSize / 14)}px`);
          }
        }, size);
        await ui.capture(`compact-${size}`, { locator: section });
        const picker = section.getByRole('combobox');
        assert.equal(await picker.count(), 1);
        const [content, height] = await picker.evaluate(node => [node.scrollHeight, node.clientHeight]);
        assert.ok(content <= height, `device picker content ${content}px exceeds ${height}px at ${size}px`);
        const unreadRow = rows.filter({ hasText: '草稿已完成' });
        assert.equal((await unreadRow.locator('[data-teammate-unread-count]').innerText()).trim(), '1');
        for (const preview of ['日程已更新', '草稿已完成', '已校对', '周五发布']) assert.ok((await section.innerText()).includes(preview));
        for (const row of await rows.all()) {
          const box = await row.boundingBox();
          if (size === 14) assert.ok(Math.abs(box.height - 48) <= 1, `row height ${box.height}`);
          if (size > 14) assert.ok(box.height > 49, `row height ${box.height}`);
          const avatar = await row.locator('.w-9.h-9').first().boundingBox();
          assert.equal(avatar.width, 36);
          assert.equal(avatar.height, 36);
          const time = row.locator('[data-teammate-timestamp]');
          assert.ok(await time.innerText());
          const stamp = await time.boundingBox();
          const toggle = row.locator('..').getByTestId('bot-nested-toggle');
          if (await toggle.count()) {
            const button = await toggle.boundingBox();
            assert.ok(stamp.y + stamp.height <= button.y && button.y + button.height <= box.y + box.height, `toggle overlaps timestamp or row edge at ${size}px`);
          }
        }
      }
      return;
    }
    if (ui.case === 'nested-collapsed-spacing') {
      const section = page.locator('[data-sidebar-section="teammates"]');
      await section.getByTestId('bot-nested-toggle').nth(1).waitFor();
      await ui.capture('buddies-list', { locator: section });
      const gaps = await section.evaluate((root) => {
        const rects = [...root.querySelectorAll('[data-testid="cindy-device-row"], [data-bot-group-id], .group.relative.flex.w-full.min-w-0.items-center.rounded-lg')]
          .map((el) => el.getBoundingClientRect())
          .sort((a, b) => a.top - b.top);
        return rects.slice(1).map((rect, index) => Math.round(rect.top - rects[index].bottom));
      });
      assert.equal(gaps.length, 4, `expected 4 gaps between 5 rows, got ${JSON.stringify(gaps)}`);
      for (const gap of gaps) {
        assert.equal(gap, 2, `expected every collapsed row gap to be 2px, got ${JSON.stringify(gaps)}`);
      }
      return;
    }
    if (ui.case === 'startup-read-pending') {
      assert.equal(await page.getByRole('status').innerText(), await ui.t('ccAgent.common.loading'));
      assert.equal(await page.getByRole('status').isVisible(), true);
      assert.equal(await page.getByRole('alert').count(), 0);
      return;
    }
    if (ui.case.startsWith('pinned-sort-drag-')) {
      const subject = page.locator('[data-pinned-reorder-count]');
      if (ui.case === 'pinned-sort-drag-card') assert.equal(await subject.locator('[data-card-id]').count(), 0, 'single-column cards use SortableList');
      if (ui.case === 'pinned-sort-drag-card-columns') assert.equal(await subject.locator('[data-col]').count(), 3, 'wide cards use three sortable columns');
      const row = id => subject.locator(`[data-sortable-id="${id}"], [data-card-id="${id}"]`);
      const order = () => subject.locator('[data-sortable-id], [data-card-id]').evaluateAll(rows => rows
        .map((row, index) => ({ id: row.getAttribute('data-sortable-id') ?? row.getAttribute('data-card-id'), rank: Number(row.getAttribute('data-sidebar-row-order') ?? index) }))
        .sort((a, b) => a.rank - b.rank).map(row => row.id));
      const chooseSort = async key => {
        await subject.getByRole('button', { name: await ui.t('ccAgent.sidebar.pinned'), exact: true }).hover();
        await subject.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
        await page.getByRole('menuitem', { name: await ui.t(key), exact: true }).click();
      };
      await chooseSort('ccAgent.sidebar.filterSortBy.activity');
      await row('pinned-2').dragTo(row('pinned-0'));
      assert.deepEqual(await order(), ['pinned-2', 'pinned-1', 'pinned-0']);
      assert.equal(await subject.getAttribute('data-pinned-reorder-count'), '0');
      await ui.capture('recent-drag-ignored');
      await chooseSort('ccAgent.sidebar.filterSortBy.manual');
      assert.deepEqual(await order(), ['pinned-0', 'pinned-1', 'pinned-2']);
      await row('pinned-0').dragTo(row('pinned-2'));
      assert.notEqual(await subject.getAttribute('data-pinned-reorder-count'), '0', 'manual mode still permits dragging');
      assert.notDeepEqual(await order(), ['pinned-0', 'pinned-1', 'pinned-2']);
      await ui.capture('manual-drag-enabled');
      return;
    }
    if (ui.case === 'startup-read-error') {
      const alert = page.getByRole('alert');
      await alert.getByText(await ui.t('bots.rosterLoadFailed'), { exact: true }).waitFor();
      const retry = alert.getByRole('button', { name: await ui.t('bots.rosterReload'), exact: true });
      await retry.waitFor({ state: 'visible' });
      const section = page.locator('[data-sidebar-section="teammates"]');
      const header = section.getByRole('button', { name: await ui.t('bots.title'), exact: true });
      const changeView = async (key) => {
        await header.hover();
        await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
        await page.getByRole('menuitem', { name: await ui.t(key), exact: true }).click();
      };
      await changeView('bots.list.viewIcons');
      await retry.waitFor({ state: 'visible' });
      await ui.capture('icons-error');
      await header.click();
      await retry.waitFor({ state: 'visible' });
      await changeView('ccAgent.sidebar.viewStyleListWide');
      await retry.waitFor({ state: 'visible' });
      return;
    }
    if (ui.case === 'pinned-sort') {
      const pinned = page.getByRole('button', { name: await ui.t('ccAgent.sidebar.pinned'), exact: true });
      const section = pinned.locator('xpath=../../..');
      const openMenu = async () => {
        await pinned.hover();
        await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
      };
      const titles = () => page.locator('[data-sortable-id]')
        .evaluateAll(rows => rows.map(row => row.getAttribute('data-sortable-id')));
      assert.deepEqual(await titles(), ['pinned-0', 'pinned-1', 'pinned-2']);
      await openMenu();
      await ui.capture('sorting-menu');
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.filterSortBy.activity'), exact: true }).click();
      assert.deepEqual(await titles(), ['pinned-2', 'pinned-1', 'pinned-0']);
      assert.equal(await page.evaluate(() => localStorage.getItem('cc-agent.sidebar.pinnedSortBy')), 'recency');
      await ui.capture('recent-first');
      await openMenu();
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.filterSortBy.manual'), exact: true }).click();
      assert.deepEqual(await titles(), ['pinned-0', 'pinned-1', 'pinned-2']);
      await ui.capture('manual-restored');
      await openMenu();
      return;
    }
    if (ui.case === 'topic-reply-unread') {
      const row = page.locator('[data-bot-group-id="topic-unread"]');
      await row.getByText('Cindy Plugin For VSCode', { exact: true }).waitFor();
      assert.equal((await row.locator('[data-teammate-unread-count]').innerText()).trim(), '1');
      const [previewRight, badgeLeft] = await row.evaluate(el => {
        const badge = el.querySelector('[data-teammate-unread-count]').getBoundingClientRect();
        const preview = el.querySelector('button[title]').getBoundingClientRect();
        return [preview.right, badge.left];
      });
      assert.ok(previewRight <= badgeLeft, `preview ends at ${previewRight}, badge starts at ${badgeLeft}`);
      await ui.capture('topic-reply-unread');
      return;
    }
    const showIcons = async () => {
      const section = page.locator('[data-sidebar-section="teammates"]');
      await section.getByRole('button', { name: await ui.t('bots.title'), exact: true }).hover();
      await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('bots.list.viewIcons') }).click();
    };
    if (ui.case === 'pinned-collapsed-avatars') {
      const section = page.locator('[data-sidebar-section="teammates"]');
      const overflowButton = section.getByRole('button', { name: /\+\d+/ });
      await overflowButton.waitFor({ state: 'visible' });
      const avatars = section.locator('button[data-teammate-organization-key]');
      assert.deepEqual(await avatars.evaluateAll(buttons => buttons.slice(0, 3).map(button => button.dataset.teammateOrganizationKey)), [
        JSON.stringify([null, 'mate-1']), JSON.stringify(['chat-group', 'group-trip']), JSON.stringify([null, 'mate-2']),
      ]);
      assert.equal(await avatars.locator('svg.lucide-pin').count(), 0);
      const fit = await overflowButton.evaluate((button) => {
        const strip = button.parentElement;
        if (!strip) return null;
        const stripRect = strip.getBoundingClientRect();
        const items = [...strip.querySelectorAll('button')].map((button) => {
          const rect = button.getBoundingClientRect();
          return { label: button.getAttribute('aria-label'), left: rect.left, right: rect.right };
        });
        return { stripLeft: stripRect.left, stripRight: stripRect.right, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, items };
      });
      assert.ok(fit && fit.items.length >= 4);
      assert.ok(fit.scrollWidth <= fit.clientWidth + 1, `strip overflowed: scrollWidth=${fit.scrollWidth} clientWidth=${fit.clientWidth}`);
      for (const item of fit.items) {
        assert.ok(item.right <= fit.stripRight + 1, `avatar button clipped on right: ${JSON.stringify(item)} vs ${fit.stripRight}`);
      }
      await ui.capture('pinned-collapsed-strip', { locator: section });
      await ui.capture('pinned-collapsed-sidebar');
      const localAvatar = avatars.first();
      await localAvatar.click({ button: 'right' });
      const unpinItem = page.getByRole('menuitem', { name: await ui.t('bots.list.unpin'), exact: true });
      await unpinItem.waitFor({ state: 'visible' });
      await ui.capture('pinned-local-avatar-menu');
      await page.keyboard.press('Escape');
      return;
    }
    if (ui.case === 'collapse-attention') {
      const header = page.getByRole('button', { name: await ui.t('bots.title'), exact: true });
      await ui.capture('expanded-list');
      await header.click();
      await page.getByRole('button', { name: await ui.t('ccAgent.sidebar.pinned'), exact: true }).click();
      assert.equal(await page.getByText('版本发布', { exact: true }).count(), 0);
      assert.ok(await page.getByText('周报整理', { exact: true }).count() > 0);
      assert.equal(await page.getByText('日程助手', { exact: true }).count(), 0);
      assert.equal(await page.getByText('写作伙伴', { exact: true }).count(), 1);
      assert.equal(await page.getByText('研究伙伴', { exact: true }).count(), 1);
      await ui.capture('collapsed-list');
      const openDisplayMenu = async () => {
        await header.hover();
        await page.locator('[data-sidebar-section="teammates"]').getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
      };
      await openDisplayMenu();
      const avatarsOption = page.getByRole('menuitemcheckbox', { name: await ui.t('bots.list.showCollapsedTeammateAvatars'), exact: true });
      assert.equal(await avatarsOption.getAttribute('aria-checked'), 'false');
      await ui.capture('collapsed-avatars-menu-off');
      await avatarsOption.click();
      assert.equal(await header.getAttribute('aria-expanded'), 'false');
      assert.equal(await page.getByRole('button', { name: '日程助手', exact: true }).count(), 1);
      await page.getByText('写作伙伴', { exact: true }).waitFor({ state: 'hidden' });
      await ui.capture('collapsed-all-avatars');
      await openDisplayMenu();
      assert.equal(await avatarsOption.getAttribute('aria-checked'), 'true');
      await ui.capture('collapsed-avatars-menu-on');
      await avatarsOption.click();
      assert.equal(await page.getByRole('button', { name: '日程助手', exact: true }).count(), 0);
      await page.getByText('写作伙伴', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await page.getByText('写作伙伴', { exact: true }).count(), 1);
      await showIcons();
      assert.equal(await header.getAttribute('aria-expanded'), 'false');
      await ui.capture('collapsed-icons');
      await openDisplayMenu();
      assert.equal(await avatarsOption.count(), 0);
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.viewStyleListWide'), exact: true }).click();
      await header.click();
      await showIcons();
      await ui.capture('expanded-icons');
      await openDisplayMenu();
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.viewStyleListWide'), exact: true }).click();
      await header.click();
      await openDisplayMenu();
      await avatarsOption.click();
      await openDisplayMenu();
      return;
    }
    if (ui.case === 'group-avatar-hover') {
      await page.locator('[data-bot-group-id] img').first().waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-bot-group-id] img')].every(image => image.complete && image.naturalWidth > 0));
      const assertGap = async (row, backdrop = row) => {
        const front = row.locator(':scope > span').first().locator(':scope > span > span').last();
        const [bounds, rim] = await Promise.all([backdrop.boundingBox(), front.boundingBox()]);
        assert.ok(bounds && rim);
        const { data, info } = await sharp(await page.screenshot({ scale: 'css' })).raw().toBuffer({ resolveWithObject: true });
        const pixel = (x, y) => {
          const offset = (Math.floor(y) * info.width + Math.floor(x)) * info.channels;
          return Array.from(data.subarray(offset, offset + 3));
        };
        const gap = pixel(rim.x + 1, rim.y + rim.height / 2);
        const background = pixel(bounds.x + 4, rim.y + rim.height / 2);
        assert.ok(gap.every((value, channel) => Math.abs(value - background[channel]) <= 2), `transparent gap must expose row backdrop: ${gap} vs ${background}`);
      };
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      for (const count of [4, 2, 3, 5]) {
        const row = page.locator(`[data-bot-group-id="cutout-${count}"]`);
        await page.mouse.move(700, 500);
        const geometry = await row.locator('img').evaluateAll(nodes => nodes.map(node => {
          const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height };
        }));
        if (count === 4) await ui.capture('four-idle', { locator: row });
        if (count === 4) await row.evaluate(node => {
          node.addEventListener('transitionrun', () => {
            for (const animation of node.getAnimations()) {
              animation.pause();
              animation.currentTime = Number(animation.effect.getComputedTiming().duration) / 2;
            }
          }, { once: true });
        });
        await row.hover();
        if (count === 4) {
          await page.waitForFunction(() => document.querySelector('[data-bot-group-id="cutout-4"]')?.getAnimations().some(animation => animation.playState === 'paused'), null, { timeout: 2000 });
          await ui.capture('four-hover-midway', { locator: row });
          await assertGap(row);
          await row.evaluate(node => node.getAnimations().forEach(animation => animation.finish()));
        }
        await ui.capture(`hover-${count}`, { locator: row });
        await assertGap(row);
        await row.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
        await assertGap(row);
        assert.deepEqual(await row.locator('img').evaluateAll(nodes => nodes.map(node => {
          const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height };
        })), geometry, 'hover must keep every portrait in place');
        await row.click();
        await row.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
        await assertGap(row);
        if (count === 4) await ui.capture('four-selected', { locator: row });
      }
      await showIcons();
      await page.locator('[data-bot-group-id]').first().waitFor({ state: 'hidden' });
      const section = page.locator('[data-sidebar-section="teammates"]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-sidebar-section="teammates"] img')].every(image => image.complete && image.naturalWidth > 0));
      for (const [count, diameter] of [[2, 26], [3, 17.6], [4, 15.8], [5, 14]]) {
        const name = count === 4 ? 'Agent群聊' : `Group ${count}`;
        const button = section.getByRole('button', { name, exact: true });
        const frame = button.locator(':scope > span > span').first();
        const portraits = frame.locator(':scope > span > span[aria-hidden]');
        const geometry = () => portraits.evaluateAll(nodes => nodes.map(node => {
          const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height };
        }));
        await page.mouse.move(700, 500);
        const bounds = await frame.boundingBox();
        assert.ok(bounds && bounds.width === 36 && bounds.height === 36, 'compact composition stays in its 36px frame');
        const idle = await geometry();
        assert.equal(idle.length, count, 'compact composition retains every member');
        for (const portrait of idle) {
          assert.ok(Math.abs(portrait.width - diameter) < 0.05 && Math.abs(portrait.height - diameter) < 0.05, `compact ${count}-member portraits retain their approved size`);
          assert.ok(portrait.x >= bounds.x && portrait.y >= bounds.y && portrait.x + portrait.width <= bounds.x + bounds.width && portrait.y + portrait.height <= bounds.y + bounds.height, 'compact portraits fit inside their frame');
        }
        await assertGap(button, section);
        await button.hover();
        await assertGap(button, section);
        assert.deepEqual(await geometry(), idle, 'compact hover must keep every portrait in place');
        await button.click();
        await button.locator('[data-teammate-selected]').waitFor();
        assert.equal(await button.getAttribute('aria-current'), 'page');
        await assertGap(button, section);
        assert.deepEqual(await geometry(), idle, 'compact selection must keep every portrait in place');
      }
      await ui.capture('compact');
      return;
    }
    for (const time of await page.locator('[data-teammate-timestamp]:visible').all()) {
      assert.equal(await time.evaluate(node => getComputedStyle(node).visibility), 'visible');
      const row = time.locator('xpath=ancestor::*[@data-testid="cindy-device-row" or self::button][1]');
      const status = row.locator('[data-teammate-row-status]');
      if (await status.count()) {
        const t = await time.boundingBox();
        const s = await status.boundingBox();
        assert.ok(t && s && t.y + t.height <= s.y, 'timestamp stays above the status mark');
      }
    }
    if (['remote-running-snapshot', 'selected-remote-running-snapshot'].includes(ui.case)) {
      const row = page.locator('[data-sidebar-section="teammates"] button[aria-current="page"]');
      assert.equal(await row.getByText(await ui.t('ccAgent.agentStatus.processing'), { exact: true }).count(), 1);
      assert.equal(await row.getByText('Previous reply', { exact: true }).count(), 0);
      assert.equal(await row.locator('[data-teammate-status="running"]').count(), 0);
      await ui.capture('expanded-remote-running-snapshot');
      await showIcons();
      assert.equal(await page.locator('[data-teammate-status="running"]:visible').count(), 1);
      await ui.capture('collapsed-remote-running-snapshot');
      return;
    }
    if (ui.case === 'running-preview-parity') {
      const expand = page.getByRole('button', { name: /Show all|显示全部|查看全部/ });
      if (await expand.count()) await expand.click();
      const chatSources = page.locator('[data-sidebar-section="teammates"] button[draggable=true]');
      assert.equal(await chatSources.count(), 4);
      for (const source of await chatSources.all()) {
        assert.equal(await source.evaluate(node => getComputedStyle(node).webkitUserDrag), 'element');
      }
      const previews = page.locator('[data-teammate-running-preview]');
      assert.equal(await previews.count(), 3);
      for (const preview of await previews.all()) {
        assert.equal(await preview.locator('.session-status-breathing').evaluate(node => getComputedStyle(node).animationName), 'none');
      }
      await page.emulateMedia({ colorScheme: ui.theme, reducedMotion: 'no-preference' });
      assert.equal(await page.locator('[data-testid="bot-group-running"]').count(), 0, 'executing group keeps showing latest message');
      const firstAnimation = await previews.first().locator('.session-status-breathing').evaluate(node => getComputedStyle(node).animationName);
      assert.notEqual(firstAnimation, 'none');
      const firstColor = await previews.first().evaluate(node => getComputedStyle(node).color);
      for (const preview of await previews.all()) {
        assert.equal(await preview.evaluate(node => getComputedStyle(node).color), firstColor);
        const icon = preview.locator('.session-status-breathing');
        assert.equal(await icon.evaluate(node => getComputedStyle(node).animationName), firstAnimation);
        assert.equal(await icon.locator('svg').getAttribute('width'), '11');
      }
      assert.equal(await page.locator('[data-teammate-row-status] [data-teammate-status="running"]').count(), 0);
      const icon = previews.first().locator('.session-status-breathing');
      const before = await icon.evaluate(node => getComputedStyle(node).opacity);
      await page.waitForTimeout(250);
      assert.notEqual(await icon.evaluate(node => getComputedStyle(node).opacity), before, 'the running icon must actually breathe');
      await page.emulateMedia({ colorScheme: ui.theme, reducedMotion: 'reduce' });
      await ui.capture('expanded-running-parity');
      return;
    }
    const statusAlignment = await page.locator('[data-teammate-row-status]').evaluateAll(nodes => nodes.map(node => {
      let container = node.parentElement;
      while (container && !container.querySelector('.text-12.leading-4')) container = container.parentElement;
      const subtitle = container?.querySelector('.text-12.leading-4');
      if (!subtitle) return null;
      const mark = node.getBoundingClientRect(); const text = subtitle.getBoundingClientRect();
      return { offset: mark.y + mark.height / 2 - text.y - text.height / 2, rowHeight: node.parentElement.getBoundingClientRect().height };
    }).filter(Boolean));
    assert.ok(statusAlignment.every(item => Math.abs(item.offset) <= 0.5), `Status alignment: ${JSON.stringify(statusAlignment)}`);
    if (ui.case === 'completed-group-unread') {
      const botReply = page.locator('[data-bot-group-id="completed-0"]');
      assert.equal(await botReply.locator('[data-teammate-unread-count]').innerText(), '3');
      assert.equal(await botReply.locator('[data-teammate-status]').count(), 0);
      const plain = page.locator('[data-bot-group-id="completed-1"]');
      assert.equal(await plain.locator('[data-teammate-unread-count]').innerText(), '12');
      assert.equal(await plain.locator('[data-teammate-status]').count(), 0);
      const capped = page.locator('[data-bot-group-id="completed-2"]');
      assert.equal(await capped.locator('[data-teammate-unread-count]').innerText(), '99+');
      await ui.capture('expanded-completed-and-ordinary');
      await showIcons();
      const firstAvatar = page.getByRole('button', { name: /^伙伴回复未读 ·/ });
      const secondAvatar = page.getByRole('button', { name: /^普通未读 ·/ });
      const thirdAvatar = page.getByRole('button', { name: /^超多未读 ·/ });
      assert.equal((await firstAvatar.locator('[data-teammate-unread-count]').innerText()).trim(), '3');
      assert.equal((await secondAvatar.locator('[data-teammate-unread-count]').innerText()).trim(), '12');
      assert.equal((await thirdAvatar.locator('[data-teammate-unread-count]').innerText()).trim(), '99+');
      const thirdBox = await thirdAvatar.boundingBox();
      const thirdBadgeBox = await thirdAvatar.locator('[data-teammate-unread-count]').boundingBox();
      assert.ok(thirdBox && thirdBadgeBox && thirdBadgeBox.x + thirdBadgeBox.width <= thirdBox.x + thirdBox.width + 1);
      assert.equal(await page.locator('[data-teammate-header-unread]').count(), 0);
      await ui.capture('collapsed-completed-and-ordinary');
      return;
    }
    if (ui.case === 'message-kinds') {
      const expand = page.getByRole('button', { name: /Show all|显示全部|查看全部/ });
      if (await expand.count()) await expand.click();
      const plain = page.locator('[data-bot-group-id="attention-0"]');
      assert.equal(await plain.locator('[data-teammate-unread-count]').innerText(), '12');
      const resolveColor = (node, expr) => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = expr;
        node.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      };
      const mention = page.locator('[data-bot-group-id="attention-1"] [data-teammate-unread-count] > span');
      assert.equal(await mention.innerText(), '2');
      assert.equal(await mention.evaluate(node => getComputedStyle(node).backgroundColor), await mention.evaluate(resolveColor, 'var(--bot-unread-bg)'));
      assert.equal(await page.locator('[data-bot-group-id="attention-1"] [data-teammate-status]').count(), 0);
      assert.equal(await page.locator('[data-bot-group-id="attention-2"] [data-teammate-status]').count(), 0);
      const runningMention = page.locator('[data-bot-group-id="attention-2"] [data-teammate-unread-count] > span');
      assert.equal(await runningMention.innerText(), '2');
      assert.equal(await runningMention.evaluate(node => getComputedStyle(node).backgroundColor), await runningMention.evaluate(resolveColor, 'var(--bot-unread-bg)'));
      assert.equal(await page.locator('[data-bot-group-id="attention-3"] [data-teammate-status="awaiting"]').count(), 0);
      const awaitingMention = page.locator('[data-bot-group-id="attention-3"] [data-teammate-unread-count] > span');
      assert.equal(await awaitingMention.innerText(), '2');
      assert.equal(await awaitingMention.evaluate(node => getComputedStyle(node).backgroundColor), await awaitingMention.evaluate(resolveColor, 'var(--bot-unread-bg)'));
      await ui.capture('expanded-message-kinds');
      await showIcons();
      const ordinary = page.getByRole('button', { name: /^普通群消息 ·/ });
      assert.equal((await ordinary.locator('[data-teammate-unread-count]').innerText()).trim(), '12');
      assert.equal(await ordinary.locator('[data-teammate-unread-count]').evaluate(node => getComputedStyle(node).backgroundColor), await ordinary.locator('[data-teammate-unread-count]').evaluate(resolveColor, 'var(--bot-avatar-unread-pill-bg)'));
      const mentionedIcon = page.getByRole('button', { name: /^有人提到我 ·/ });
      assert.equal((await mentionedIcon.locator('[data-teammate-mention]').innerText()).trim(), '2');
      assert.equal(await mentionedIcon.locator('[data-teammate-mention]').evaluate(node => getComputedStyle(node).backgroundColor), await mentionedIcon.locator('[data-teammate-mention]').evaluate(resolveColor, 'var(--bot-unread-bg)'));
      const awaitingIcon = page.getByRole('button', { name: /^群里等待确认 ·/ });
      assert.equal(await awaitingIcon.locator('[data-teammate-status="awaiting"]').count(), 0);
      assert.equal((await awaitingIcon.locator('[data-teammate-mention]').innerText()).trim(), '2');
      assert.equal(await awaitingIcon.locator('[data-teammate-mention]').evaluate(node => getComputedStyle(node).backgroundColor), await awaitingIcon.locator('[data-teammate-mention]').evaluate(resolveColor, 'var(--bot-unread-bg)'));
      assert.equal(await page.locator('[data-teammate-header-unread]').count(), 0);
      assert.equal(await page.locator('[data-teammate-mention]:visible').count(), 3);
      await ui.capture('collapsed-message-kinds');
      return;
    }
    if (ui.case === 'group-notification-modes') {
      assert.equal(await page.locator('[data-bot-group-id="mode-all"] [data-teammate-unread-count]').innerText(), '8');
      assert.equal(await page.locator('[data-bot-group-id="mode-mentions-hit"] [data-teammate-unread-count]').innerText(), '2');
      assert.equal(await page.locator('[data-bot-group-id="mode-mentions-plain"] [data-teammate-muted="mentions"]').count(), 1);
      assert.equal(await page.locator('[data-bot-group-id="mode-mentions-plain"] [data-teammate-unread-count]').count(), 0);
      assert.equal(await page.locator('[data-bot-group-id="mode-none"] [data-teammate-muted="none"]').count(), 1);
      assert.equal(await page.locator('[data-bot-group-id="mode-none"] [data-teammate-unread-count]').count(), 0);
      await ui.capture('expanded-group-notification-modes');
      await showIcons();
      assert.equal(await page.locator('[data-teammate-header-unread]').count(), 0);
      assert.equal((await page.locator('[data-bot-group-id="mode-all"] [data-teammate-unread-count]').innerText()).trim(), '8');
      assert.equal((await page.locator('[data-bot-group-id="mode-mentions-hit"] [data-teammate-mention]').innerText()).trim(), '2');
      assert.equal(await page.locator('[data-bot-group-id="mode-mentions-plain"] [data-teammate-muted-unread]').count(), 1);
      assert.equal(await page.locator('[data-bot-group-id="mode-mentions-plain"] [data-teammate-unread-count]').count(), 0);
      assert.equal(await page.getByRole('button', { name: '静音公告群' }).locator('[data-teammate-status]').count(), 0);
      await ui.capture('collapsed-group-notification-modes');
      return;
    }
    if (['other-computer-running', 'other-computer-running-mirror', 'local-working-remote-selected'].includes(ui.case)) {
      const localWorking = ui.case === 'local-working-remote-selected';
      const row = page.getByTestId('cindy-device-row');
      const workingDevice = localWorking ? await ui.t('bots.devicePicker.local') : 'Studio';
      assert.ok((await row.innerText()).includes(`${workingDevice} · `));
      assert.equal(await row.getByText(await ui.t('ccAgent.agentStatus.processing'), { exact: true }).count(), 1);
      assert.equal(await row.locator('[data-teammate-status="running"]').count(), 0);
      const selectedDevice = localWorking ? 'Studio' : await ui.t('bots.devicePicker.local');
      assert.equal(await row.getByRole('button', { name: `Cindy · ${selectedDevice}`, exact: true }).getAttribute('aria-current'), 'page');
      await ui.capture('other-computer-working');
      await showIcons();
      await row.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-teammate-status="running"]:visible').count(), 1);
      await ui.capture('collapsed-working');
      return;
    }
    if (ui.case === 'group-types') {
      const section = page.locator('[data-sidebar-section="teammates"]');
      assert.equal(await section.locator('[data-bot-group-id]').count(), 2);
      assert.equal(await section.getByText('Cindy', { exact: true }).count(), 1);
      assert.equal(await section.getByText('Writer', { exact: true }).count(), 1);
      assert.equal(await section.getByText('单伙伴群', { exact: true }).count(), 1);
      const expandedTypeMarks = await section.locator('[data-bot-group-id] svg.lucide-users').count();
      await ui.capture('expanded-group-private');
      await showIcons();
      await section.locator('div[data-bot-group-id]').first().waitFor({ state: 'hidden' });
      assert.equal(await section.locator('div[data-bot-group-id]:visible').count(), 0);
      assert.equal(await section.locator('[data-teammate-mention]:visible').count(), 2);
      await ui.capture('collapsed-group-private');
      assert.equal(expandedTypeMarks, 0, 'expanded groups keep main without extra type icons');
      assert.equal(await section.locator('button:has(svg.lucide-users):visible').count(), 0, 'collapsed avatars have no extra type badge');
      return;
    }
    if (ui.case === 'group-avatars') {
      await ui.capture('expanded-groups');
      await showIcons();
      await ui.capture('collapsed-groups');
      for (const count of [1, 2, 3, 4, 5]) {
        const button = page.getByRole('button', { name: new RegExp(`^Group ${count}(?: ·|$)`) });
        await button.click();
        await button.locator('[data-teammate-selected]').waitFor();
        assert.equal(await button.getAttribute('aria-current'), 'page');
        assert.equal(await page.locator('[data-teammate-selected]').count(), 1);
        const ring = button.locator('[data-teammate-selected]');
        const geometry = await ring.evaluate(node => ({ width: node.getBoundingClientRect().width, offset: getComputedStyle(node).getPropertyValue('--tw-ring-offset-width').trim() }));
        assert.equal(geometry.width, 36);
        assert.equal(geometry.offset, '2px');
        await ui.capture(`selected-${count}`);
      }
      return;
    }
    const selectedRow = page.locator('[data-sidebar-section="teammates"] [aria-current="page"]').first();
    if (await selectedRow.count()) {
      const colors = await selectedRow.evaluate(node => {
        const surface = node.closest('.bg-sidebar-item-active');
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'hsl(var(--sidebar-item-active))';
        probe.style.color = 'var(--sidebar-item-active-foreground)';
        node.append(probe);
        const expected = getComputedStyle(probe);
        const actual = getComputedStyle(surface);
        const result = { background: actual.backgroundColor, foreground: actual.color, shadow: actual.boxShadow,
          expectedBackground: expected.backgroundColor, expectedForeground: expected.color };
        probe.remove(); return result;
      });
      assert.equal(colors.background, colors.expectedBackground, 'selection uses the task row fill');
      assert.equal(colors.foreground, colors.expectedForeground, 'selection uses the task row text color');
      assert.match(colors.shadow, /inset/, 'selection draws the task row inset outline');
    }
    if (ui.case === 'states') {
      const expandedAvatar = await selectedRow.locator('[aria-hidden="true"]').first().boundingBox();
      assert.equal(await page.locator('[data-teammate-status="running"]').count(), 0, 'expanded running uses the subtitle only');
      for (const name of ['Researcher', 'Designer']) {
        const row = page.locator('[data-sidebar-section="teammates"] button').filter({ has: page.getByTitle(name, { exact: true }) });
        assert.equal((await row.locator('[data-teammate-unread-count]').innerText()).trim(), '1');
        assert.equal(await row.locator('[data-teammate-status]').count(), 0, 'the unread count replaces the finished point');
      }
      for (const state of ['awaiting', 'error']) {
        const dot = page.locator(`[data-teammate-status="${state}"]`);
        assert.equal(await dot.count(), 1);
        const size = await dot.evaluate(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }));
        assert.equal(size.width, 16); assert.equal(size.height, 16);
        assert.equal((await dot.locator('span').boundingBox()).width, 8, 'expanded core matches Session');
      }
      await ui.capture('expanded-states');
      await showIcons();
      await page.locator('[data-teammate-status="running"]').first().waitFor();
      const selected = page.locator('[data-sidebar-section="teammates"]').first().locator('button[aria-current="page"]').first();
      const dot = selected.locator('[data-teammate-status="awaiting"]');
      assert.equal(await dot.count(), 1, 'selection preserves the pending point');
      const portrait = await selected.locator('[aria-hidden="true"]:not([data-teammate-selected])').first().boundingBox();
      const target = await selected.boundingBox();
      const dotBox = await dot.boundingBox();
      assert.ok(portrait && expandedAvatar && portrait.width === 36 && expandedAvatar.width === 44, 'collapsed and expanded portrait geometry');
      assert.ok(target.width === 40 && target.height === 40, 'collapsed strip uses the approved compact target');
      assert.ok(dotBox.x + dotBox.width <= target.x + target.width && dotBox.y + dotBox.height <= target.y + target.height, 'corner dot fits within the reserved target space');
      assert.equal(dotBox.width, 14, 'collapsed dot retains its 2px rim');
      assert.equal((await dot.locator('span').boundingBox()).width, 10, 'collapsed core remains 10px');
      await ui.capture('collapsed-states');
      return;
    }
    if (ui.case === 'collapsed-plain') {
      await showIcons();
      const plate = page.locator('button[aria-current="page"] > [data-teammate-selected]');
      await plate.waitFor();
      const box = await plate.boundingBox();
      assert.ok(box && box.width === 36 && box.height === 36, 'selection ring follows the 36px portrait');
      assert.equal(await page.locator('[data-teammate-mention]:visible').count(), 0);
      await ui.capture('collapsed-plain');
      return;
    }
    if (ui.case === 'collapsed-mention') {
      await showIcons();
      const badge = page.locator('[data-teammate-mention]:visible');
      await badge.first().waitFor();
      assert.equal(await badge.count(), 2, 'only the groups that mention the user are marked');
      const box = await badge.first().boundingBox();
      assert.ok(box && box.height >= 10 && box.height <= 13, `mention badge height: ${box?.height}`);
      const texts = await badge.evaluateAll(nodes => nodes.map(node => node.textContent?.trim()));
      assert.deepEqual(texts, ['2', '2']);
      assert.equal(await page.locator('button:visible:has([data-teammate-mention]) [data-teammate-status]:visible').count(), 2, 'one indicator per marked avatar');
      await ui.capture('collapsed-mention');
      return;
    }
    if (ui.case.startsWith('long-speakers-')) {
      assert.equal(await page.getByTestId('bot-group-running').count(), 0, 'executing group keeps showing latest message');
      assert.equal(await page.locator('[data-teammate-status="running"]').count(), 0, 'executing group has no running point');
      return;
    }
    if (ui.case === 'device-names') {
      const text = await page.locator('body').innerText();
      assert.match(text, /Mac Studio \(1\)/);
      assert.match(text, /Mac Studio \(2\)/);
      assert.ok(text.includes(await ui.t('bots.cloud.unknownDevice')));
      assert.doesNotMatch(text, /[abc]{32}/);
      return;
    }
    if (ui.case === 'remote-hide-recover') {
      const remoteRow = page.getByRole('button', { name: /发布助手/ });
      await remoteRow.click({ button: 'right' });
      const hideItem = page.getByRole('menuitem', { name: await ui.t('bots.list.hide'), exact: true });
      await hideItem.waitFor();
      assert.equal(await page.getByRole('menuitem', { name: await ui.t('bots.lifecycle.delete'), exact: true }).count(), 0);
      await ui.capture('remote-context-menu');
      await hideItem.click();
      await page.getByText('CI 流水线已就绪').waitFor({ state: 'detached' });
      const hiddenToggle = page.getByRole('button', { name: await ui.t('bots.list.hidden', { count: 2 }), exact: true });
      await hiddenToggle.click();
      const unhideButton = page.getByRole('button', { name: await ui.t('bots.list.unhideNamed', { name: '发布助手' }), exact: true });
      await unhideButton.waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.lifecycle.deleteTitle'), exact: true }).count(), 1);
      await ui.capture('hidden-section-expanded');
      await unhideButton.click();
      await page.getByText('CI 流水线已就绪').waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.list.hidden', { count: 1 }), exact: true }).count(), 1);
      return;
    }
    if (ui.case === 'group-pin-unpin') {
      const tripRow = page.locator('[data-bot-group-id="group-trip"]');
      const tripButton = tripRow.getByRole('button', { name: '周末出游', exact: true });
      const rowOrder = () => page.locator('[data-sidebar-section="teammates"] span[title]')
        .evaluateAll(nodes => nodes.map(node => node.title)
          .filter(title => ['研究伙伴', '写作伙伴', '设计评审', '周末出游'].includes(title)));
      const storedPins = () => page.evaluate(() =>
        JSON.parse(localStorage.getItem('sidebar.pinnedBotGroups.v1.owner.ui-fixture') ?? '{}'));
      assert.deepEqual(await rowOrder(), ['研究伙伴', '写作伙伴', '设计评审', '周末出游']);
      await tripButton.click({ button: 'right' });
      const pinItem = page.getByRole('menuitem', { name: await ui.t('bots.list.pin'), exact: true });
      await pinItem.waitFor();
      await ui.capture('group-context-menu');
      await pinItem.click();
      assert.deepEqual(await rowOrder(), ['周末出游', '研究伙伴', '写作伙伴', '设计评审']);
      const pinBadge = tripRow.locator(`[aria-label="${await ui.t('bots.list.pinned')}"]`);
      assert.equal(await pinBadge.count(), 1);
      assert.ok((await storedPins())['group-trip'] > 0);
      await ui.capture('group-pinned');
      await tripButton.click({ button: 'right' });
      const unpinItem = page.getByRole('menuitem', { name: await ui.t('bots.list.unpin'), exact: true });
      await unpinItem.waitFor();
      await ui.capture('group-unpin-menu');
      await unpinItem.click();
      assert.deepEqual(await rowOrder(), ['研究伙伴', '写作伙伴', '设计评审', '周末出游']);
      assert.equal(await pinBadge.count(), 0);
      assert.deepEqual(await storedPins(), {});
      return;
    }
    const rows = page.getByText('Ready', { exact: true });
    assert.equal(await rows.count(), 5);
    assert.equal(await page.getByText('Translator', { exact: true }).count(), 0);
    await page.locator('[aria-current="page"]').waitFor();
    const showAllLabel = await ui.t('ccAgent.sidebar.showAllSessions', { count: 6 });
    const showAll = () => page.getByRole('button', { name: showAllLabel, exact: true });
    await showAll().click();
    assert.equal(await rows.count(), 6);
    await ui.capture('all');
    await page.getByRole('button', { name: await ui.t('bots.list.showLess'), exact: true }).click();
    assert.equal(await rows.count(), 5);
    await ui.capture('preview');
    await showAll().click();
    const header = page.getByRole('button', { name: await ui.t('bots.title'), exact: true });
    await header.click();
    if (ui.case === 'merged-cindy') {
      assert.equal(await rows.count(), 1, 'unread merged Cindy remains visible while collapsed');
    } else {
      await rows.first().waitFor({ state: 'detached' });
    }
    await ui.capture('collapsed');
    await header.click();
    assert.equal(await rows.count(), 5, 'reopening the section restores its compact preview');
  },
};
