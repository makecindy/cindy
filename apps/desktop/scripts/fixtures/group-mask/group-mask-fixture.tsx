import { useEffect, useRef, useState } from 'react';
import { Routes, Route } from 'react-router-dom';
import { AppFrame, ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import { FadeSwitcher } from '../../../src/renderer/components/layout/FadeSwitcher';
import { BotGroupChatView } from '../../../src/renderer/features/bots/BotGroupChatView';
import { GroupMaskProvider } from '../../../src/renderer/features/bots/GroupMaskProvider';
import { BotGroupSettingsDrawer } from '../../../src/renderer/features/bots/BotGroupSettingsDrawer';
import { refreshBotGroups } from '../../../src/renderer/features/bots/botGroupStore';
import { GroupMaskContext, useGroupMentionHistory, type GroupMaskSettings, type GroupMaskStatus, type GroupMaskPresentation, type GroupMaskMention } from '../../../src/renderer/features/bots/groupMaskPresentation';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';

const groupId = 'mask-preview-group';
const mentionVisibility = ctx.case === 'mention-visibility';
const hasMentionHistory = mentionVisibility || ['mention-history', 'header-icons'].includes(ctx.case);
const self = { id: 'self', name: 'Alex', avatar: '', avatarUrl: ctx.data.selfAvatar ? 'https://avatar.example.test/self.jpg' : undefined, avatarColor: 'gray' };
const companions = [{ id: 'personal-cindy', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'gray' },
  { id: 'personal-vela', name: 'Vela', avatar: '🦉', avatarColor: 'gray' }];
const baseTime = new Date(2026, 9, 28, 14, 30).getTime();
const person = (id: string, name: string, isSelf = false) => ({ botId: id, actorId: id, actorKind: 'human', name,
  avatar: '', avatarColor: 'gray', isSelf, isOwned: isSelf, role: isSelf ? 'member' : id === 'nana' ? 'owner' : 'member', status: 'active',
  ...(isSelf ? { avatarUrl: self.avatarUrl } : {}) });
const message = (id: string, author: 'self' | 'nana', content: string, sequence: number, extra: Record<string, unknown> = {}) => ({
  id, sequence, kind: 'message', authorKind: 'user', authorBotId: author, authorActorId: author,
  authorName: author === 'self' ? 'Alex' : 'Nana', isSelf: author === 'self', content,
  mentions: { all: false, botIds: author === 'nana' ? ['self'] : [] }, noticeCode: null, planId: null, attachments: [],
  createdAt: baseTime - (6 - sequence) * 60_000, ...extra,
});
const threadReplies = [message('reply-1', 'self', '我先把问题记下，等确认时间后再回复。', 4, { threadRootId: 'question' }),
  message('reply-2', 'nana', '@Alex 好，今天确定下来就可以。', 5, { threadRootId: 'question' })];
const root = message('question', 'nana', '@Alex 社区开始迁移的时间定了吗？', 2, {
  replyCount: 2, threadPreview: { replies: threadReplies.map(m => ({ ...m, text: m.content })) },
});
let group = {
  id: groupId, name: 'Cindy 讨论', topic: '', description: '', revision: 1, serverBacked: true, supportsPersonalMentionHistory: hasMentionHistory, singleSpeaker: true,
  replyMode: 'mentioned', speakingMode: 'auto', members: [person('self', 'Alex', true), person('nana', 'Nana'), person('lin', 'Lin'),
    { botId: 'shared', actorId: 'shared', actorKind: 'bot', name: '公共助手', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'gray', isOwned: false, role: 'member', status: 'active' }],
  organizerBotId: 'shared', projectDir: null, autoContinue: false, createdAt: baseTime, updatedAt: baseTime,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, plans: [],
  messages: [message('opening', 'nana', '这周把社区迁移的安排定下来，邀请说明也一起过一下。', 1), root,
    message('answer', 'self', '目前计划周五开始邀请。具体开放时间还需要确认，我先记下这件事。', 3, {
      quote: { messageId: root.id, authorName: 'Nana', authorKind: 'user', excerpt: root.content, attachmentCount: 0, attachmentName: null, sequence: 2 },
    })],
  hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false },
};
if (ctx.data.single) {
  group.messages = [message('single-nana', 'nana', '@Alex 这条是群里的第一条与唯一一条消息。', 1)];
}
if (ctx.case === 'mention-tiers') {
  const name = '林知远 · 星河团队';
  group.members[0] = person('self', name, true);
  const mentions = { all: true, allBots: true, botIds: ['self', 'lin', 'shared'] };
  group.messages.push(
    message('mention-mixed', 'nana', `@所有人 请看 @Lin 的安排，@${name} 和 @所有伙伴 再核对一遍。`, 6, { mentions }),
    message('mention-own', 'self', `备忘 @${name} 下午验证远程唤醒。`, 7, { mentions: { all: false, botIds: ['self'] } }),
  );
}
if (ctx.case === 'human-direct') {
  group.name = 'Nana';
  group.members = group.members.filter(member => ['self', 'nana'].includes(member.botId));
}
const otherReply = message('new-reply', 'nana', '@Alex 新的单独提醒', 50, { threadRootId: 'other-root' });
const otherRoot = message('other-root', 'self', '另一个独立话题', 6, { replyCount: 1, threadPreview: { replies: [{ ...otherReply, text: otherReply.content }] } });
if (mentionVisibility) group.messages.push(message(otherRoot.id, 'self', otherRoot.content, otherRoot.sequence));
if (mentionVisibility || ctx.case === 'mention-read-error') {
  group.messages.push(...Array.from({ length: 16 }, (_, i) => message(`main-filler-${i}`, 'self', `主群中的普通消息 ${i + 1}。`.repeat(4), i + 10)));
  if (mentionVisibility) threadReplies.push(...Array.from({ length: 16 }, (_, i) => message(`thread-filler-${i}`, 'self', `话题中的普通消息 ${i + 1}。`.repeat(4), i + 30, { threadRootId: root.id })));
}
const listeners = new Set<(event: { groupId: string; change: string }) => void>();
function changed() { for (const notify of listeners) notify({ groupId, change: 'message' }); void refreshBotGroups(); }
let sendPresence: (() => void) | undefined;
let counter = 10;
if ((mentionVisibility || ctx.case === 'mention-read-error') && !crypto.randomUUID) {
  let mockId = 0;
  Object.defineProperty(crypto, 'randomUUID', { value: () => `00000000-0000-4000-8000-${String(++mockId).padStart(12, '0')}` });
}
let failMentionRead = true;
let fixtureMentions: Array<GroupMaskMention & { sequence: string }> = [{ messageId: root.id, sequence: '2', authorName: root.authorName, text: root.content }];
if (mentionVisibility) {
  fixtureMentions[0] = { ...fixtureMentions[0]!, reply: { companion: companions[0], text: group.messages.find(m => m.id === 'answer')!.content } };
  fixtureMentions.push({ messageId: 'reply-2', sequence: '5', threadRootId: root.id, authorName: 'Nana', text: threadReplies[1].content });
}
let fixtureMentionHistory = [...fixtureMentions];
const fixtureReadBatches: string[][] = [];

void mountPage({
  route: `/bots/groups/${groupId}${ctx.case === 'human-direct' ? '?conversationKind=direct' : ''}`,
  host: () => ({
    onWindowHiddenChange: subscription('mention-window-hidden'),
    onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('win32'), fastActivationEnabled: false }, history: [] }),
      onDataChanged: subscription('voiceDataChanged'),
      onEvent: subscription('voiceEvent'),
      onGlobalShortcutTrigger: subscription('voiceShortcut'),
      setGlobalShortcut: async () => ({ ok: true }),
      prewarm: async () => ({ ok: true }),
      start: forbid('voiceInput.start'),
    },
    maker: {
      resolveCompanionAvatar: async () => ctx.data.selfAvatar ?? null,
      listBotGroups: async () => ({ ok: true, groups: [group] }),
      getBotGroup: async () => ({ ok: true, group: { ...group, messages: [...group.messages] } }),
      onBotGroupChanged: (listener: (event: { groupId: string; change: string }) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      sendBotGroupMessage: async (input: { text: string; quote?: { messageId: string } }) => {
        sendPresence?.();
        const quoted = group.messages.find(m => m.id === input.quote?.messageId);
        const row = message(`sent-${++counter}`, 'self', input.text, counter, quoted ? {
          quote: { messageId: quoted.id, authorName: quoted.authorName, authorKind: 'user', excerpt: quoted.content, attachmentCount: 0, attachmentName: null, sequence: quoted.sequence },
        } : {});
        group.messages = [...group.messages, row]; changed(); return { ok: true, messageId: row.id };
      },
      stopBotGroupRound: forbid('stopBotGroupRound'),
      updateBotGroup: async (input: { organizerBotId?: string; projectDir?: string | null; autoContinue?: boolean }) => {
        group = { ...group, ...input }; changed(); return { ok: true };
      },
      chatServer: {
        ...(hasMentionHistory ? {
          mentions: async ({ history, originalId }: { history?: boolean; originalId?: string }) => ({
            ok: true, hasMore: false,
            mentions: history ? [
              { messageId: root.id, sequence: '900', text: root.content, authorName: root.authorName },
              { messageId: 'older-mention', sequence: '1', text: '@Alex 旧群聊记录', authorName: 'Nana' },
            ] : [],
            ...(originalId === 'older-mention' ? { original: { messageId: originalId, authorName: 'Nana',
              text: '@Alex 旧群聊记录\n发布安排已确认，周五开始邀请。', deleted: false } } : {}),
          }),
        } : {}),
        ...(!mentionVisibility && ctx.case !== 'mention-read-error' ? {} : {
          mask: forbid('chatServer.mask'),
          mentions: async ({ readIds, history }: { readIds?: string[]; history?: boolean }) => {
            if (readIds && ctx.case === 'mention-read-error' && failMentionRead) {
              failMentionRead = false;
              for (const marker of document.querySelectorAll('[data-testid=mention-read-attempt]')) marker.textContent = 'failed';
              return { ok: false, errorCode: 'SERVER_ERROR' };
            }
            if (readIds) {
              fixtureReadBatches.push([...readIds]);
              fixtureMentions = fixtureMentions.filter(entry => !readIds.includes(entry.messageId));
            }
            return { ok: true, mentions: history ? fixtureMentionHistory : fixtureMentions, hasMore: false };
          },
        }),
        ownedBots: async () => ({ ok: true, bots: [] }),
        manage: async ({ action }: { action: { type: string; name?: string; nickname?: string } }) => {
          const me = group.members.find(m => m.botId === 'self')!;
          if (action.type !== 'nickname' && me.role !== 'owner') return { ok: false, errorCode: 'FORBIDDEN' };
          if (action.type === 'nickname') group = { ...group, members: group.members.map(m => m.botId === 'self' ? { ...m, name: action.nickname || 'Alex' } : m) };
          else if (action.type === 'update') group = { ...group, name: action.name || group.name, revision: group.revision + 1 };
          changed(); return { ok: true };
        },
        thread: async ({ rootId }: { rootId: string }) => ({ ok: true, root: rootId === otherRoot.id ? otherRoot : root, replies: rootId === otherRoot.id ? [otherReply] : [...threadReplies], following: false, hasMore: false }),
        followThread: async (input: { following: boolean }) => ({ ok: true, following: input.following }),
        reply: async (input: { text: string }) => { sendPresence?.(); const row = message(`reply-${++counter}`, 'self', input.text, counter); threadReplies.push(row); return { ok: true, messageId: row.id }; },
        react: forbid('chatServer.react'),
      },
    },
    deviceLink: { getState: async () => ({ controlledBy: [] }), onControlledState: subscription('controlledState') },
  }),
  render: () => mentionVisibility ? <MentionVisibilityFixture /> : ctx.case === 'mention-read-error'
    ? <GroupMaskProvider groupId={groupId}><span data-testid="mention-read-attempt" data-ui-page-control hidden>pending</span><AppFrame><FadeSwitcher><Routes>
        <Route path="/bots/groups/:groupId" element={<BotGroupChatView />} />
      </Routes></FadeSwitcher></AppFrame></GroupMaskProvider>
    : <Fixture />,
});

function MentionVisibilityFixture() {
  const [showGroup, setShowGroup] = useState(true);
  const [sent, setSent] = useState(false);
  const newMention = () => {
    setSent(true);
    const entry = { messageId: otherReply.id, threadRootId: otherRoot.id, sequence: String(otherReply.sequence), authorName: otherReply.authorName, text: otherReply.content };
    fixtureMentions = [...fixtureMentions, entry];
    fixtureMentionHistory = [...fixtureMentionHistory, entry];
    group.messages = group.messages.map(row => row.id === otherRoot.id ? otherRoot : row);
    changed();
  };
  return <div className="flex h-screen min-h-0 flex-col">
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--border-default)] px-4 py-2 text-12 text-[var(--text-secondary)]" data-ui-page-control>
      <span>测试版 · 示例群，不发送真实消息</span>
      <button type="button" data-testid="mention-group-toggle" onClick={() => setShowGroup(value => !value)}>{showGroup ? '离开群聊' : '重新进入群聊'}</button>
      <button type="button" data-testid="mention-new" disabled={sent} onClick={newMention}>模拟其他话题新 @</button>
    </div>
    {showGroup ? <GroupMaskProvider groupId={groupId}>
      <MentionUnreadProbe />
      <div className="min-h-0 flex-1 [&_[data-ui-frame=window]]:h-full"><AppFrame><FadeSwitcher><Routes><Route path="/bots/groups/:groupId" element={<BotGroupChatView />} /></Routes></FadeSwitcher></AppFrame></div>
    </GroupMaskProvider> : <div>已离开示例群聊</div>}
  </div>;
}

function MentionUnreadProbe() {
  const history = useGroupMentionHistory(groupId);
  return <span data-ui-page-control data-testid="mention-unread-ids"
    data-server-unread={fixtureMentions.map(entry => entry.messageId).join(',')} data-read-batches={fixtureReadBatches.map(batch => batch.join(',')).join(';')} className="px-4 text-12 text-[var(--text-secondary)]">{history?.unreadMentions.map(entry => entry.messageId).join(',') ?? ''}</span>;
}

function Fixture() {
  const [settings, setSettings] = useState<GroupMaskSettings>({ companionId: ctx.case === 'unbound' ? null : companions[0].id,
    enabled: ctx.data.maskEnabled ?? ctx.case !== 'off', trigger: ctx.case === 'manual' ? 'manual' : ctx.case === 'scheduled' ? 'scheduled' : 'always',
    start: '15:00', end: '18:00', resumeMinutes: 15, collectTodos: true, digest: 'daily' });
  const [online, setOnline] = useState(ctx.case !== 'offline');
  const [manualRunning, setManual] = useState(false);
  const [lastParticipation, setPresence] = useState<number | null>(ctx.case === 'paused' ? baseTime : null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(baseTime);
  const [saving, setSaving] = useState(false), [error, setError] = useState(ctx.case === 'error');
  const [loading, setLoading] = useState(ctx.case === 'loading');
  const [owner, setOwner] = useState(false);
  const pending = useRef<Partial<GroupMaskSettings> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const generation = useRef(0), startedAt = useRef(Date.now());
  const [attributions, setAttributions] = useState<GroupMaskPresentation['attributions']>({ answer: { self, companion: companions[0] }, 'reply-1': { self, companion: companions[0] } });
  const [unreadMentions, setUnreadMentions] = useState<GroupMaskMention[]>(ctx.data.single ? [{ messageId: 'single-nana', authorName: 'Nana', text: group.messages[0]!.content }] : ctx.data.mentionOnly ? [] : [
    { messageId: 'question', authorName: 'Nana', text: root.content,
      reply: { companion: companions[0], text: group.messages.find(m => m.id === 'answer')!.content } },
    { messageId: 'reply-2', threadRootId: 'question', authorName: 'Nana', text: threadReplies[1].content },
    ...(ctx.case === 'mention-history' ? [{
      messageId: 'older-mention',
      threadRootId: 'question',
      authorName: 'Cindy',
      text: [
        '已完成「跨设备管理伙伴（Bot）客户端补全 + 跨设备一键复制/同步伙伴配置」（未新增独立总览页、未修改 `cindy-server`），并按 PR-first 流程提交 DCO 签名 commit、推送至分支 `feat/cross-device-bot-management-sync`、开启 PR：',
        '- **PR**: https://github.com/makecindy/cindy/pull/19355',
        '- **Commit**: `b34fc55af6`（`feat(bots): 补全跨设备伙伴管理并支持跨设备复制同步伙伴配置`，已带 `Signed-off-by`）',
        '---',
        '### 4 项实现摘要',
        '1. **远程伙伴私聊头部支持直接「建群 / 拉入群」** - [BotSessionContentHeader.tsx](file:///workspace/apps/desktop/src/renderer/features/bots/BotSessionContentHeader.tsx)、[BotAddToGroupMenu.tsx](file:///workspace/apps/desktop/src/renderer/features/bots/BotAddToGroupMenu.tsx)',
      ].join('\n'),
    }] : []),
  ]);
  const status = groupMaskStatus(settings, { online, lastParticipation, manualRunning, now });
  const liveStatus = useRef(status); liveStatus.current = status;
  useEffect(() => {
    void refreshBotGroups();
    const interval = setInterval(() => setNow(baseTime + Date.now() - startedAt.current + offset), 1000);
    return () => clearInterval(interval);
  }, [offset]);
  useEffect(() => () => { timers.current.forEach(clearTimeout); sendPresence = undefined; }, []);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setLoading(false), 1200); return () => clearTimeout(timer);
  }, [loading]);
  const participate = () => { generation.current++; liveStatus.current = 'paused'; setPresence(now); };
  sendPresence = participate;
  const save = (patch: Partial<GroupMaskSettings>, retry = false) => {
    if (saving) return;
    pending.current = patch;
    if (error && !retry) return;
    setSaving(true); setError(false);
    timers.current.push(setTimeout(() => {
      setSettings(current => ({ ...current, ...patch }));
      if (patch.trigger || patch.companionId !== undefined || patch.enabled !== undefined) {
        generation.current++; setPresence(null); setManual(false);
      }
      pending.current = null; setSaving(false);
    }, 250));
  };
  const advance = () => { const next = offset + settings.resumeMinutes * 60_000; setOffset(next); setNow(baseTime + Date.now() - startedAt.current + next); };
  const request = () => {
    const row = message(`incoming-${++counter}`, 'nana', '@Alex 这件事今天可以确定吗？', counter);
    group.messages = [...group.messages, row]; changed();
    setUnreadMentions(previous => [...previous, { messageId: row.id, authorName: row.authorName, text: row.content }]);
    if (status !== 'enabled') return;
    const ticket = generation.current;
    const companion = companions.find(c => c.id === settings.companionId)!;
    timers.current.push(setTimeout(() => {
      if (ticket !== generation.current || liveStatus.current !== 'enabled') return;
      const answer = message(`stand-in-${++counter}`, 'self', '我已记下这个问题。具体时间还需要本人确认，确认后再回复。', counter);
      setAttributions(previous => ({ ...previous, [answer.id]: { self, companion } }));
      group.messages = [...group.messages, answer]; changed();
      setUnreadMentions(previous => previous.map(entry => entry.messageId === row.id
        ? { ...entry, reply: { companion, text: answer.content } } : entry));
    }, 1200));
  };
  const value: GroupMaskPresentation = { groupId, self, companions, settings, status, saving, loading, error, update: save,
    retry: () => save(pending.current ?? {}, true), participate,
    resume: () => { generation.current++; setPresence(null); setManual(true); },
    stopManual: () => { generation.current++; setManual(false); setPresence(null); }, manualRunning, attributions, unreadMentions,
    markMentionsRead: ids => setUnreadMentions(previous => ids ? previous.filter(entry => !ids.includes(entry.messageId)) : []) };
  return <GroupMaskContext.Provider value={value}>
    <div className="flex h-screen min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--border-default)] px-4 py-2 text-12 text-[var(--text-secondary)]" data-testid="mask-preview-controls" data-ui-page-control>
        <span>测试版 · 示例群，不发送真实消息</span>

        <button type="button" onClick={request}>模拟 @ 我</button>
        <button type="button" onClick={advance}>模拟离开 {settings.resumeMinutes} 分钟</button>
        <button type="button" onClick={() => setOnline(v => !v)}>{online ? '模拟离线' : '恢复在线'}</button>
        <button type="button" onClick={() => { const next = !owner; setOwner(next); group = { ...group, members: group.members.map(m => m.botId === 'self' ? { ...m, role: next ? 'owner' : 'member' } : m) }; changed(); }}>{owner ? '群主视角' : '普通成员视角'}</button>
        <span className="ml-auto tabular-nums">{new Date(now).toLocaleTimeString(ctx.locale, { hour: '2-digit', minute: '2-digit' })}</span>
      </div>
      <div className="min-h-0 flex-1 [&_[data-ui-frame=window]]:h-full"><AppFrame><FadeSwitcher><Routes><Route path="/bots/groups/:groupId" element={<BotGroupChatView />} /></Routes></FadeSwitcher></AppFrame></div>
      <BotGroupSettingsDrawer />
    </div>
  </GroupMaskContext.Provider>;
}

function groupMaskStatus(settings: GroupMaskSettings, runtime: {
  online: boolean; lastParticipation: number | null; manualRunning: boolean; now: number;
}): GroupMaskStatus {
  if (!settings.companionId) return 'unbound';
  if (!settings.enabled) return 'off';
  if (!runtime.online) return 'offline';
  if (runtime.lastParticipation !== null && (settings.trigger !== 'always'
    || runtime.now - runtime.lastParticipation < settings.resumeMinutes * 60_000)) return 'paused';
  if (settings.trigger === 'manual') return runtime.manualRunning ? 'enabled' : 'waiting';
  if (settings.trigger === 'scheduled') {
    const minutes = (value: string) => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
    const start = minutes(settings.start), end = minutes(settings.end), date = new Date(runtime.now);
    const now = date.getHours() * 60 + date.getMinutes();
    return (start < end ? now >= start && now < end : start > end && (now >= start || now < end)) ? 'enabled' : 'waiting';
  }
  return 'enabled';
}
