import { useState } from 'react';
import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { BotDmThreadPanel } from '../../../src/renderer/features/bots/BotDmThreadViews';
import { BotGroupPlanCard } from '../../../src/renderer/features/bots/BotGroupPlan';
import { ChatThreadPanel } from '../../../src/renderer/features/bots/ChatThreadPanel';
import { BotGroupComposer } from '../../../src/renderer/features/bots/BotGroupComposer';
import { useWallpaperBackground } from '../../../src/renderer/hooks/useWallpaperBackground';
import wallpaper from '../../../src/renderer/assets/wallpapers/cindy-window.webp';
import type { BotGroupDetail } from '../../../src/shared/botGroupChat';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import fixturePhoto from '../../../src/renderer/assets/bot-presets/cindy.png';

const sends: unknown[] = [];
const imageCacheControl: { finish?: () => void } = {};
const photoUrl = fixturePhoto;
if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const text = '原消息开头 · Original message\n\n' + Array.from({ length: 6 }, (_,i) =>
  `### ${i + 1}. 完整阅读 · Full text\n\n原消息和回复一起滚动，不应被固定高度遮挡。The entire original message remains readable.\n\n- 第一项 First item\n- 第二项 Second item`).join('\n\n') + '\n\n原消息末尾 · End of original';
const bot = { id: 'fixture-bot', name: 'Aster', avatar: '🧪' };
const root = { id: 'root', sequence: 1, kind: 'message' as const, authorKind: 'bot' as const,
  authorBotId: bot.id, authorName: bot.name, content: text, mentions: { all: false, botIds: [] },
  noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1792990000000 };

const actionRoot = { ...root, authorKind: 'user' as const, isSelf: true,
  content: '请核对这条消息。', readByOthers: true };
const actionReplies = [
  { ...root, id: 'reply-bot', sequence: 2, content: '已核对，说明完整。' },
  { ...actionRoot, id: 'reply-self', sequence: 3, content: '好的。' },
  { ...actionRoot, id: 'reply-self-continued', sequence: 4, content: '补充一条跟进说明。', readByOthers: false },
  ...[false, true].map((withReactions, index) => ({ ...actionRoot,
    id: withReactions ? 'reply-mask-reactions' : 'reply-mask', sequence: 5 + index,
    content: '这是一条由伙伴代答的长消息，需要保留归属头像、已读标记和可点击的外侧操作栏。'.repeat(3),
    maskAttribution: { self: { id: 'me', name: 'You', avatarUrl: null },
      companion: { id: bot.id, name: bot.name, avatarUrl: null }, sourceMessageId: 'root' },
    reactions: withReactions ? [{ emoji: '👍', count: 1, me: false }] : [],
  })),
];
const mentionMembers = [
  { actorId: 'me', botId: 'me', actorKind: 'human' as const, isSelf: true, name: 'You', role: 'owner' as const, status: 'active' as const, avatar: '', avatarColor: '' },
  { actorId: 'peer-1', botId: 'peer-1', actorKind: 'human' as const, isSelf: false, name: '林安', role: 'admin' as const, department: '产品设计', status: 'active' as const, avatar: '', avatarColor: '' },
  { actorId: bot.id, botId: bot.id, actorKind: 'bot' as const, isOwned: true, name: bot.name, status: 'active' as const, avatar: bot.avatar, avatarColor: '' },
];
const mentionRoot = { ...root, authorKind: 'user' as const, isSelf: false, authorBotId: 'peer-1', authorName: '林安', content: '大家看下这个方案有没有遗漏？' };
const mentionReplies = [
  { ...root, id: 'reply-bot', sequence: 2, content: '我这边确认没问题，随时可以开始。' },
];
const quoteReplies = [
  { ...root, id: 'first', sequence: 2, threadRootId: root.id, content: '桌面版今天可以试用。' },
  { ...root, id: 'second', sequence: 3, threadRootId: root.id, content: '手机版也已准备好，周五开放试用。' },
];
const report = '| 日期 | 站点 | 访问量 | 下载点击 | 访客 |\n| --- | --- | --- | --- | --- |\n| `2026-10-28` | `shop-cindy` | 4388 | 1048 | 759 |\n| `2026-10-29` | `shop-cindy` | 3621 | 639 | 466 |';
const reportName = '2026-10-29-Cindy双站逐日来源明细-完整报表.csv';
const reportRoot = { ...root, content: report + '\n\n交付物：逐日、分来源明细，可用 Excel 打开。', attachments: [
  { id: 'csv', name: reportName, path: '/fixture/report.csv', url: null, category: 'text' as const, mimeType: 'text/csv', size: 100 },
  { id: 'pending', name: reportName, path: null, url: null, category: 'text' as const, mimeType: 'text/csv', size: 100, state: 'loading' as const },
] };
const narrowSelfReply = { ...actionRoot, id: 'narrow-self', sequence: 2, authorBotId: null,
  authorName: 'Alexandria Morgan-Sutherland · International Technical Documentation',
  content: 'https://example.com/report?run=alpha' };
const surfacePolishPlan = {
  id: 'plan-surface',
  status: 'running' as const,
  organizerBotId: bot.id,
  organizerName: bot.name,
  steps: [
    { position: 0, botId: bot.id, botName: bot.name, task: '核对群聊话题中的卡片层次与边框对比度', status: 'done' as const },
    { position: 1, botId: bot.id, botName: bot.name, task: '补充浅深色与壁纸模式下的视觉验收截图', status: 'running' as const },
  ],
  currentStep: 1,
  workDir: null,
  branch: null,
  createdAt: 1792990000000,
  updatedAt: 1792990060000,
};
const surfacePolishRoot = {
  ...actionRoot,
  content: '请核对话题里的转发引用卡与行内失败诊断弹层。',
};
const surfacePolishReplies = [
  {
    ...root,
    id: 'reply-share-quote',
    sequence: 2,
    content: '',
    threadShare: {
      status: 'available' as const,
      threadRootId: 'root',
      messageId: 'reply-origin',
      authorKind: 'bot' as const,
      authorBotId: bot.id,
      authorName: bot.name,
      sharedByAuthor: false,
      content: '这是贴回话题的引用内容：在无气泡面板和壁纸模式下也应拥有清晰的卡片底色与边框。',
      attachments: [],
      createdAt: 1792990000000,
      edited: false,
    },
  },
];
const surfacePolishFailures = [
  {
    executionId: 'exec-fail-1',
    epoch: 1,
    sourceMessageId: 'root',
    botId: bot.id,
    botName: bot.name,
    code: 'RUNTIME_ERROR' as const,
    planId: null,
    updatedAt: 1792990020000,
    localDiagnostic: {
      stage: 'runtime' as const,
      httpStatus: 502,
      errorCode: 'bad_gateway',
      summary: 'upstream bad gateway while relaying group reply',
      recordedAt: 1792990020000,
    },
  },
  {
    executionId: 'exec-fail-2',
    epoch: 1,
    sourceMessageId: 'root',
    botId: bot.id,
    botName: bot.name,
    code: 'RUNTIME_TIMEOUT' as const,
    planId: null,
    updatedAt: 1792990040000,
  },
];

function AttachmentComposer() {
  const [files, setFiles] = useState([{ id: 'csv', name: reportName, path: '/fixture/report.csv', ext: '.csv', category: 'text' as const, mimeType: 'text/csv', size: 100 }]);
  const noop = () => undefined;
  return <div className="flex h-screen flex-col justify-end" data-ui-page-subject><BotGroupComposer
    groupId="fixture-group" draftKey="fixture-composer" members={[]} running={false}
    attachments={{ attachments: files, rejections: [], addFiles: async () => undefined, addClipboardImage: async () => undefined,
      dismissRejection: noop, removeFile: id => setFiles(files => files.filter(file => file.id !== id)), updateFile: noop, restoreFiles: noop, clearFiles: noop }}
    onSent={noop} /></div>;
}

function Scenario({ kind }: { kind: string }) {
  const [closed, setClosed] = useState(false);
  const [wallpaperEnabled, setWallpaperEnabled] = useState(false);
  useWallpaperBackground({
    background: wallpaperEnabled ? `url("${wallpaper}")` : undefined,
    visibility: 0.65, blur: 0, reducedMotion: true,
  });
  return <div className="flex h-screen" data-ui-page-subject>
    <div className="app-wallpaper-surface min-w-0 flex-1 bg-[var(--surface)] p-4">
      <button type="button" aria-pressed={wallpaperEnabled} data-ui-page-control
        onClick={() => setWallpaperEnabled(enabled => !enabled)}>Wallpaper</button>
      {closed && (kind === 'group-cache-pending' || kind.startsWith('group-quote')) ?
        <button type="button" onClick={() => setClosed(false)} data-ui-page-control>Reopen thread</button> : null}
      {kind === 'group-surface-polish' ? (
        <div className="mt-4" data-testid="bare-plan-preview">
          <BotGroupPlanCard
            plan={surfacePolishPlan}
            members={mentionMembers}
            actionable={false}
            inset={false}
            pending={null}
            onStart={() => undefined}
            onDismiss={() => undefined}
            onEditStep={() => undefined}
          />
        </div>
      ) : null}
    </div>
    {closed ? <span data-closed="" /> : kind.startsWith('group') ? <ChatThreadPanel
      group={{ id: 'fixture-group', chatMode: kind === 'group-quote-topic' ? 'topic' : 'standard', members: kind === 'group-member-mention' || kind === 'group-surface-polish' || kind.startsWith('group-quote') ? mentionMembers : [], supportsMessageReaders: kind === 'group-narrow',
        messages: [kind === 'group-narrow' ? reportRoot : kind === 'group-actions' ? actionRoot : kind === 'group-surface-polish' ? surfacePolishRoot : kind === 'group-member-mention' || kind.startsWith('group-quote') ? mentionRoot : root] } as unknown as BotGroupDetail}
      rootId="root" onOpenBotChat={kind === 'group-member-mention' ? () => undefined : undefined} canOpenBotChat={member => member?.botId === bot.id} onClose={() => setClosed(true)} /> : <BotDmThreadPanel
      bot={bot} rootSessionId="fixture-main" rootClientId="root"
      state={kind === 'unavailable' ? { kind: 'unavailable' } : kind === 'failed' ? { kind: 'failed', message: '暂时无法打开话题 · Could not open topic' } : { kind: 'opening' }}
      mentions={[]} lastAssistantAt={null} onRetry={() => undefined} onClose={() => setClosed(true)} />}
  </div>;
}

void mountPage({
  route: '/bots/fixture-bot/session/fixture-main',
  host: ctx => {
    let following = false;
    return {
      voiceInput: {
        getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('win32'), fastActivationEnabled: false }, history: [] }),
        onDataChanged: subscription('voiceDataChanged'),
        onEvent: subscription('voiceEvent'),
        onGlobalShortcutTrigger: subscription('voiceShortcut'),
        setGlobalShortcut: async () => ({ ok: true }),
        prewarm: async () => ({ ok: true }),
        start: forbid('voiceInput.start'),
      },
      getFilePath: (file: File) => `/fixture/${file.name}`,
      cacheImageFromPath: async () => ctx.case === 'group-cache-pending'
        ? new Promise<{ url: string }>(resolve => { imageCacheControl.finish = () => resolve({ url: photoUrl }); })
        : { url: photoUrl },
      maker: { onBotGroupChanged: subscription('groupChanged'), chatServer: {
        reactors: async () => ({ ok: true, reactors: [] }),
        readers: async ({ messageId }: { messageId: string }) => ({ ok: true, readers: {
          messageId, listed: true, eligibleCount: 1, readCount: 1,
          readers: [{ actorId: 'fixture-reader', name: 'Fixture reader', readAt: null, formerMember: true }],
        } }),
        thread: async () => ({ ok: true,
          root: ctx.case === 'group-actions' ? actionRoot : ctx.case === 'group-surface-polish' ? surfacePolishRoot : ctx.case === 'group-narrow' ? reportRoot : ctx.case === 'group-member-mention' || ctx.case.startsWith('group-quote') ? mentionRoot : ['group-attachments', 'group-cache-pending'].includes(ctx.case) ? { ...root, content: '图片附件验收 · Attachment check' } : root,
          replies: ctx.case.startsWith('group-quote') ? quoteReplies : ctx.case === 'group-actions' ? actionReplies : ctx.case === 'group-surface-polish' ? surfacePolishReplies : ctx.case === 'group-member-mention' ? mentionReplies : ctx.case === 'group-narrow' ? [narrowSelfReply] : [],
          ...(ctx.case === 'group-surface-polish' ? { executionFailures: surfacePolishFailures } : {}),
          hasMore: false, following }),
        reply: async (input: unknown) => { sends.push(input); return { ok: true, messageId: 'fixture-image-reply' }; },
        followThread: async (input: { following: boolean }) => {
          following = input.following;
          return { ok: true, following };
        },
      } },
    };
  },
  render: ctx => {
    (window as unknown as { __threadRoot: unknown }).__threadRoot = {
      messages: [{ clientId: 'root', role: 'assistant', content: text, createdAt: new Date(root.createdAt).toISOString() }],
    };
    (window as unknown as { __threadSends: unknown[] }).__threadSends = sends;
    (window as unknown as { __threadImageCache: typeof imageCacheControl }).__threadImageCache = imageCacheControl;
    return ctx.case === 'composer-attachments' ? <AttachmentComposer /> : <Scenario kind={ctx.case} />;
  },
});
